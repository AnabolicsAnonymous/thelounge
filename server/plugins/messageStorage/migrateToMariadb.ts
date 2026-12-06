// Copies sqlite message history into the MariaDB store, for
// `thelounge storage migrate-mariadb`. Safe to stop and run again: it carries
// on where it stopped and never writes a message twice.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import mariadb, {type Connection, type Pool, type PoolConfig} from "mariadb";

import {migrations} from "./sqlite";
import {
	ADD_FULLTEXT,
	channelKey,
	checkConnection,
	ensureSchemaBesideServer,
	fitsChars,
	hasFullText,
	MSGID_MAX_CHARS,
	NICK_MAX_CHARS,
	USER_MAX_CHARS,
} from "./mariadbSchema";

export type MigrationJob = {user: string; sqlite: string};

export type MigrationOptions = {
	connection: PoolConfig;
	batch: number;
	force: boolean;
	say: (line: string) => void;
	// Polled between batches; true stops at the next batch boundary.
	stopRequested: () => boolean;
};

export class MigrationRefused extends Error {}

// Every sqlite schema version this code has seen: the original 4.0 layout plus
// each migration. Anything else came from a newer release and is not guessed at.
const KNOWN_SQLITE_VERSIONS = new Set([1520239200, ...migrations.map((m) => m.version)]);

type SourceRow = {
	id: number;
	network: string;
	channel: string;
	time: number;
	type: string;
	msg: string;
	msgid: string | null;
};

const cursorKey = (user: string) => `migrate_sqlite_src_id:${user}`;

function human(n: number) {
	return n.toLocaleString("en-US");
}

// "<id> <time> <network>" of the last copied row. Resuming checks that the
// source still holds that row, which tells a re-run of the same file from a run
// against a different one.
type Cursor = {id: number; time?: number; network?: string};

async function readCursor(conn: Connection, user: string): Promise<Cursor | null> {
	const rows = (await conn.query("SELECT value FROM options WHERE name = ?", [
		cursorKey(user),
	])) as {value: string}[];

	if (rows.length === 0) {
		return null;
	}

	const [id, time, network] = rows[0].value.split(" ");
	const cursor: Cursor = {id: Number(id)};

	if (!Number.isInteger(cursor.id) || cursor.id < 0) {
		throw new MigrationRefused(
			`the resume marker for '${user}' is damaged: '${rows[0].value}'`
		);
	}

	if (time !== undefined) {
		cursor.time = Number(time);
		cursor.network = network;
	}

	return cursor;
}

async function writeCursor(conn: Connection, user: string, row: SourceRow) {
	await conn.query(
		"INSERT INTO options (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
		[cursorKey(user), `${row.id} ${row.time} ${row.network}`]
	);
}

function inspectSource(db: DatabaseSync, file: string) {
	const columns = new Set(
		(db.prepare("PRAGMA table_info(messages)").all() as {name: string}[]).map((c) => c.name)
	);

	if (columns.size === 0) {
		throw new MigrationRefused(
			`${file} has no messages table; it is not a The Lounge message store`
		);
	}

	const version = (
		db.prepare("SELECT value FROM options WHERE name = 'schema_version'").get() as
			| {value: string}
			| undefined
	)?.value;

	if (version === undefined || !KNOWN_SQLITE_VERSIONS.has(Number(version))) {
		throw new MigrationRefused(
			`${file} has sqlite schema version ${String(version)}, which this version of ` +
				`The Lounge does not know. It was probably written by a newer release.`
		);
	}

	// Upstream added `id` in 1672236339873 and `msgid` in 1784073600000.
	if (!columns.has("id")) {
		throw new MigrationRefused(
			`${file} uses a sqlite schema older than The Lounge 4.4. Start The Lounge once ` +
				`(or run \`thelounge storage migrate\`) to upgrade it, then run this again.`
		);
	}

	const hasReactions = Boolean(
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reactions'").get()
	);

	return {hasMsgid: columns.has("msgid"), hasReactions};
}

// The highest id the file has handed out, read without walking to the last
// leaf, which is the part a truncated file is missing.
function highestId(db: DatabaseSync): number {
	for (const sql of [
		"SELECT seq AS m FROM sqlite_sequence WHERE name = 'messages'",
		"SELECT MAX(id) AS m FROM messages",
	]) {
		try {
			const row = db.prepare(sql).get() as {m: number | null} | undefined;

			if (row?.m) {
				return row.m;
			}
		} catch {
			// damaged; try the next way
		}
	}

	return 0;
}

class Reader {
	private batch;
	private single;
	skipped: [number, number][] = [];
	// Rows whose stored JSON does not parse; the server could not load them.
	badJson: number[] = [];

	constructor(db: DatabaseSync, private highest: number, hasMsgid: boolean) {
		const cols = `id, network, channel, time, type, msg, ${
			hasMsgid ? "msgid" : "NULL AS msgid"
		}`;
		this.batch = db.prepare(`SELECT ${cols} FROM messages WHERE id > ? ORDER BY id LIMIT ?`);
		this.single = db.prepare(`SELECT ${cols} FROM messages WHERE id = ?`);
	}

	// The next rows after `after`, in id order. A damaged region is stepped over
	// one id at a time and recorded, so everything readable still comes through.
	next(after: number, limit: number): SourceRow[] {
		try {
			return this.batch.all(after, limit) as SourceRow[];
		} catch {
			// fall through to the slow path
		}

		const rows: SourceRow[] = [];

		for (let id = after + 1; id <= this.highest && rows.length < limit; id++) {
			try {
				const row = this.single.get(id) as SourceRow | undefined;

				if (row) {
					rows.push(row);
				}
			} catch {
				const last = this.skipped.at(-1);

				if (last && last[1] === id - 1) {
					last[1] = id;
				} else {
					this.skipped.push([id, id]);
				}
			}
		}

		return rows;
	}
}

function textOf(msg: string): {ok: boolean; text: string | null} {
	try {
		const parsed = JSON.parse(msg) as {text?: unknown};
		return {ok: true, text: typeof parsed?.text === "string" ? parsed.text : null};
	} catch {
		return {ok: false, text: null};
	}
}

async function migrateUser(
	pool: Pool,
	job: MigrationJob,
	opts: MigrationOptions
): Promise<{skipped: boolean; stopped: boolean}> {
	const say = opts.say;
	say(`${job.user}: copying ${job.sqlite}`);

	if (!fitsChars(job.user, USER_MAX_CHARS)) {
		throw new MigrationRefused(
			`user name '${job.user}' is longer than ${USER_MAX_CHARS} characters`
		);
	}

	const opened = openSource(job.sqlite, say);
	const db = opened.db;
	const conn = await pool.getConnection();

	try {
		const source = inspectSource(db, job.sqlite);
		const highest = highestId(db);
		const reader = new Reader(db, highest, source.hasMsgid);

		const existing = Number(
			(
				(await conn.query("SELECT COUNT(*) AS c FROM messages WHERE user = ?", [
					job.user,
				])) as {c: number}[]
			)[0].c
		);
		let cursor = await readCursor(conn, job.user);

		if (cursor && cursor.time !== undefined) {
			let row: {time: number; network: string} | undefined;

			try {
				row = db
					.prepare("SELECT time, network FROM messages WHERE id = ?")
					.get(cursor.id) as typeof row;
			} catch {
				row = undefined;
			}

			if (!row || row.time !== cursor.time || row.network !== cursor.network) {
				if (!opts.force) {
					throw new MigrationRefused(
						`'${job.user}' was copied from a different sqlite file before (or this file ` +
							`lost the rows already copied). Re-run with --force to copy this file ` +
							`from the start anyway; messages present in both will then be doubled.`
					);
				}

				say(`${job.user}: --force, ignoring the resume marker from another file`);
				cursor = null;
			}
		}

		if (cursor && cursor.id > highest) {
			throw new MigrationRefused(
				`the resume marker for '${job.user}' is at source id ${human(cursor.id)}, ` +
					`beyond the end of ${job.sqlite} (${human(highest)}). Wrong file?`
			);
		}

		if (cursor && existing === 0 && cursor.id > 0) {
			throw new MigrationRefused(
				`the resume marker for '${job.user}' says rows were copied, but MariaDB holds ` +
					`none for this user. If they were deleted on purpose, clear the marker:\n` +
					`  DELETE FROM options WHERE name = '${cursorKey(job.user)}';`
			);
		}

		if (!cursor && existing > 0 && !opts.force) {
			throw new MigrationRefused(
				`MariaDB already holds ${human(existing)} messages for '${job.user}' that this ` +
					`command did not copy (live traffic or another import). Re-run with --force to ` +
					`add the sqlite history alongside them.`
			);
		}

		let lastId = cursor?.id ?? 0;
		let copied = 0;
		let droppedMsgids = 0;
		const started = Date.now();
		let lastReport = started;
		let stopped = false;

		if (lastId > 0) {
			say(`${job.user}: resuming after source id ${human(lastId)}`);
		}

		const insert =
			"INSERT INTO messages (user, network, channel, time, type, msg, msgid, text) " +
			"VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

		for (;;) {
			const rows = reader.next(lastId, opts.batch);

			if (rows.length === 0) {
				break;
			}

			const values: unknown[][] = [];

			for (const r of rows) {
				const {ok, text} = textOf(r.msg);

				if (!ok) {
					reader.badJson.push(r.id);
					continue;
				}

				let msgid = r.msgid;

				if (msgid !== null && !fitsChars(msgid, MSGID_MAX_CHARS)) {
					msgid = null;
					droppedMsgids++;
				}

				values.push([
					job.user,
					r.network,
					channelKey(r.channel ?? ""),
					r.time,
					r.type,
					r.msg,
					msgid,
					text,
				]);
			}

			const last = rows[rows.length - 1];

			// Rows and the cursor covering them commit together, so a crash at any
			// point leaves the two in agreement.
			await conn.beginTransaction();

			try {
				if (values.length > 0) {
					await conn.batch(insert, values);
				}

				await writeCursor(conn, job.user, last);
				await conn.commit();
			} catch (e) {
				await conn.rollback().catch(() => undefined);
				throw e;
			}

			lastId = last.id;
			copied += values.length;

			if (Date.now() - lastReport > 5000) {
				const rate = copied / ((Date.now() - started) / 1000);
				say(
					`${job.user}: ${human(copied)} copied, at source id ${human(lastId)} of ` +
						`${human(highest)}, ${human(Math.round(rate))} rows/s`
				);
				lastReport = Date.now();
			}

			if (opts.stopRequested()) {
				stopped = true;
				break;
			}
		}

		say(
			`${job.user}: ${stopped ? "INTERRUPTED after copying" : "copied"} ${human(
				copied
			)} messages in ${((Date.now() - started) / 1000).toFixed(0)}s`
		);

		if (droppedMsgids > 0) {
			say(
				`${job.user}: ${human(droppedMsgids)} msgids longer than ${MSGID_MAX_CHARS} ` +
					`characters were dropped (the messages are kept)`
			);
		}

		if (!stopped && source.hasReactions) {
			await copyReactions(conn, db, job.user, say);
		}

		if (!stopped) {
			await verify(conn, db, job.user, lastId, say);
		}

		for (const [a, b] of reader.skipped) {
			say(`${job.user}: SKIPPED unreadable source rows: id ${a === b ? a : `${a}..${b}`}`);
		}

		if (reader.badJson.length > 0) {
			say(
				`${job.user}: SKIPPED ${reader.badJson.length} rows whose stored message is not ` +
					`valid JSON: id ${reader.badJson.slice(0, 20).join(", ")}` +
					(reader.badJson.length > 20 ? ", ..." : "")
			);
		}

		return {skipped: reader.skipped.length > 0 || reader.badJson.length > 0, stopped};
	} finally {
		await conn.release();
		db.close();

		if (opened.copy) {
			fs.rmSync(opened.copy, {force: true});
		}
	}
}

// Read-only, so the file of a server still running on sqlite is never touched;
// its writes are waited for rather than failed on. A file cut short (a full
// disk, a partial copy) is unreadable as a whole because its header claims more
// pages than exist; a copy whose header no longer vouches for its size can be
// read up to the damage.
function openSource(file: string, say: (line: string) => void) {
	const open = (f: string) => {
		const db = new DatabaseSync(f, {readOnly: true});
		db.exec("PRAGMA busy_timeout = 10000");
		return db;
	};

	const db = open(file);

	try {
		db.prepare("PRAGMA table_info(messages)").all();
		return {db, copy: undefined};
	} catch (e) {
		db.close();

		if (!/malformed/i.test(String(e))) {
			throw e;
		}
	}

	say(`${file} is damaged; reading what is left of it from a temporary copy`);
	const copy = path.join(os.tmpdir(), `thelounge-salvage-${process.pid}-${path.basename(file)}`);
	const bytes = fs.readFileSync(file);
	// "version-valid-for": once it differs from the change counter, sqlite
	// sizes the database from the file instead of from the header.
	bytes.writeUInt32BE(0, 92);
	fs.writeFileSync(copy, bytes);
	return {db: open(copy), copy};
}

// Reactions only exist in sqlite files written by this fork. The key makes a
// re-run a no-op.
async function copyReactions(
	conn: Connection,
	db: DatabaseSync,
	user: string,
	say: (line: string) => void
) {
	const rows = db
		.prepare("SELECT network, channel, target, nick, reaction, time FROM reactions")
		.all() as {
		network: string;
		channel: string;
		target: string;
		nick: string;
		reaction: string;
		time: number;
	}[];
	const values = rows
		.filter((r) => fitsChars(r.nick, NICK_MAX_CHARS) && fitsChars(r.target, 128))
		.map((r) => [user, r.network, channelKey(r.channel), r.target, r.nick, r.reaction, r.time]);

	for (let i = 0; i < values.length; i += 5000) {
		await conn.batch(
			"INSERT INTO reactions (user, network, channel, target, nick, reaction, time) " +
				"VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE time = time",
			values.slice(i, i + 5000)
		);
	}

	say(`${user}: copied ${human(values.length)} reactions`);
}

// Per channel, MariaDB must hold at least what the source holds up to the
// cursor. It may hold more: other imports and live traffic share the table.
async function verify(
	conn: Connection,
	db: DatabaseSync,
	user: string,
	lastId: number,
	say: (line: string) => void
) {
	const source = new Map<string, number>();

	try {
		for (const row of db
			.prepare(
				"SELECT network, channel, COUNT(*) AS c FROM messages WHERE id <= ? GROUP BY network, channel"
			)
			.all(lastId) as {network: string; channel: string; c: number}[]) {
			const key = `${row.network} ${channelKey(row.channel ?? "")}`;
			source.set(key, (source.get(key) ?? 0) + row.c);
		}
	} catch {
		say(`${user}: the sqlite file is damaged, so the copy cannot be counted against it`);
		return;
	}

	const dest = new Map<string, number>();

	for (const row of (await conn.query(
		"SELECT network, channel, COUNT(*) AS c FROM messages WHERE user = ? GROUP BY network, channel",
		[user]
	)) as {network: string; channel: string; c: number}[]) {
		dest.set(`${row.network} ${row.channel}`, Number(row.c));
	}

	let short = 0;

	for (const [key, count] of source) {
		const have = dest.get(key) ?? 0;

		if (have < count) {
			short++;
			say(`${user}: MISSING in MariaDB: ${key} has ${human(have)} of ${human(count)}`);
		}
	}

	say(
		short === 0
			? `${user}: verified, all ${human(source.size)} channels present in full`
			: `${user}: ${short} channels incomplete`
	);
}

// A table this command created has no FULLTEXT index; building it once at the
// end is far cheaper than row by row. The build blocks writes to the table, so
// it is left to the operator if anyone else's history is in there.
async function buildFullText(pool: Pool, jobs: MigrationJob[], say: (l: string) => void) {
	const conn = await pool.getConnection();

	try {
		if (await hasFullText(conn)) {
			return;
		}

		const others = (await conn.query("SELECT 1 FROM messages WHERE user NOT IN (?) LIMIT 1", [
			jobs.map((j) => j.user),
		])) as unknown[];

		if (others.length > 0) {
			say(
				"The messages table has no full-text index, and other users' history is in it. " +
					`Building it blocks writes for a while; run this at a quiet moment: ${ADD_FULLTEXT};`
			);
			return;
		}

		say("building the search index (the slow part)...");
		const started = Date.now();
		await conn.query(ADD_FULLTEXT);
		say(`search index built in ${((Date.now() - started) / 1000).toFixed(0)}s`);
	} finally {
		await conn.release();
	}
}

// Returns "done", "skipped" (done, but unreadable rows were left behind) or
// "stopped".
export async function migrateSqliteToMariaDb(
	jobs: MigrationJob[],
	opts: MigrationOptions
): Promise<"done" | "skipped" | "stopped"> {
	await checkConnection(opts.connection);

	const pool = mariadb.createPool({
		...opts.connection,
		connectionLimit: 2,
		bigIntAsNumber: true,
		// Otherwise a driver error quotes every bound value, i.e. message text.
		logParam: false,
	});

	let result: "done" | "skipped" = "done";

	try {
		const conn = await pool.getConnection();

		try {
			await ensureSchemaBesideServer(conn, {fullText: false, log: opts.say});
		} finally {
			await conn.release();
		}

		for (const job of jobs) {
			const outcome = await migrateUser(pool, job, opts);

			if (outcome.skipped) {
				result = "skipped";
			}

			if (outcome.stopped) {
				return "stopped";
			}
		}

		await buildFullText(pool, jobs, opts.say);
	} finally {
		await pool.end();
	}

	return result;
}
