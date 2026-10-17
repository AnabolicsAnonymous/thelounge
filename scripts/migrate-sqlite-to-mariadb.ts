/**
 * Stream a sqlite message store into MariaDB.
 *
 *   MARIADB_PASSWORD=secret ts-node scripts/migrate-sqlite-to-mariadb.ts \
 *     --sqlite /path/to/User.sqlite3 --user User \
 *     --host 10.0.0.1 [--batch 5000] [--resume]
 *
 * The FULLTEXT index is dropped before the load and rebuilt after it: building
 * it incrementally over millions of rows costs far more than building it once
 * at the end. The index belongs to the whole `messages` table, not to one user,
 * so the rebuild has to happen on every exit path that took it away — see
 * main().
 */
import fs from "node:fs";
import {DatabaseSync} from "node:sqlite";
import mariadb from "mariadb";

type Args = Record<string, string | boolean>;

// Arguments that take a value, and arguments that are bare flags. Anything not
// listed here is rejected rather than ignored: a typo used to be silently
// dropped and the run would then do something other than what was asked.
const VALUE_ARGS = ["sqlite", "user", "host", "port", "dbuser", "password", "database", "batch"];
const FLAG_ARGS = ["resume"];

function usage() {
	console.error("usage: --sqlite <path> --user <name> [--host H] [--port P]");
	console.error("       [--dbuser U] [--database D] [--batch N] [--resume]");
	console.error("password: set MARIADB_PASSWORD in the environment (--password is deprecated)");
}

function parseArgs(argv: string[]): Args {
	const args: Args = {};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];

		if (!arg.startsWith("--")) {
			throw new Error(`unexpected argument '${arg}'`);
		}

		const body = arg.slice(2);
		const eq = body.indexOf("=");

		// `--key=value` used to be stored under the key "key=value" with the value
		// `true`, so the real option silently kept its default.
		if (eq >= 0) {
			const key = body.slice(0, eq);

			if (!VALUE_ARGS.includes(key)) {
				throw new Error(
					FLAG_ARGS.includes(key)
						? `--${key} is a flag and takes no value`
						: `unknown argument '--${key}'`
				);
			}

			args[key] = body.slice(eq + 1);
			continue;
		}

		const key = body;
		const next = argv[i + 1];

		if (FLAG_ARGS.includes(key)) {
			args[key] = true;
			continue;
		}

		if (!VALUE_ARGS.includes(key)) {
			throw new Error(`unknown argument '--${key}'`);
		}

		// A missing value must not become the boolean `true`: `--password
		// --database foo` used to authenticate with the literal string "true".
		if (next === undefined || next.startsWith("--")) {
			throw new Error(`--${key} requires a value`);
		}

		args[key] = next;
		i++;
	}

	return args;
}

let args: Args;

try {
	args = parseArgs(process.argv.slice(2));
} catch (e) {
	console.error(String(e instanceof Error ? e.message : e));
	usage();
	process.exit(1);
}

const sqlitePath = String(args.sqlite ?? "");
const userName = String(args.user ?? "");
const batchSize = Number(args.batch ?? 5000);
const resume = Boolean(args.resume);

if (!sqlitePath || !userName) {
	usage();
	process.exit(1);
}

// DatabaseSync opens read-write|create, so a mistyped path does not fail here:
// it creates an empty database, dies further down with "no such table:
// messages" and leaves a stray zero-table file behind. Failing before the open
// keeps the error about the typo and touches nothing. The connection stays
// writable on purpose — the WAL pragma in main() needs it, and WAL is the mode
// the sqlite message store runs the file in anyway.
if (!fs.existsSync(sqlitePath)) {
	console.error(`--sqlite: no such file '${sqlitePath}'`);
	process.exit(1);
}

if (!Number.isInteger(batchSize) || batchSize < 1) {
	console.error(`--batch must be a positive integer, got '${String(args.batch)}'`);
	process.exit(1);
}

// argv is world-readable through /proc/<pid>/cmdline for the hours this runs,
// so the password comes from the environment. --password stays as a fallback
// for existing invocations but is deprecated.
const passwordArg = typeof args.password === "string" ? args.password : undefined;

if (passwordArg !== undefined) {
	console.warn(
		"warning: --password is deprecated and visible to every process on the host; " +
			"use MARIADB_PASSWORD instead"
	);
}

const password = process.env.MARIADB_PASSWORD ?? passwordArg ?? "";

const pool = mariadb.createPool({
	host: String(args.host ?? "127.0.0.1"),
	port: Number(args.port ?? 3306),
	user: String(args.dbuser ?? "thelounge"),
	password: password,
	database: String(args.database ?? "thelounge"),
	connectionLimit: 4,
	bigIntAsNumber: true,
});

// Same shape as server/plugins/messageStorage/mariadb.ts, but without the
// FULLTEXT index — that is added once the rows are in.
const createTable = `CREATE TABLE IF NOT EXISTS messages (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
	user VARCHAR(191) NOT NULL,
	network CHAR(36) NOT NULL,
	channel VARCHAR(191) NOT NULL,
	time BIGINT NOT NULL,
	type VARCHAR(32) NOT NULL,
	msg LONGTEXT NOT NULL,
	msgid VARCHAR(191) NULL,
	text MEDIUMTEXT NULL,
	KEY user_network_channel_time (user, network, channel, time),
	KEY user_time (user, time),
	KEY user_type (user, type),
	KEY user_msgid (user, msgid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const createOptions = `CREATE TABLE IF NOT EXISTS options (
	name VARCHAR(191) NOT NULL PRIMARY KEY,
	value TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const ADD_FULLTEXT = "ALTER TABLE messages ADD FULLTEXT KEY text_ft (text)";

// The source of truth is `currentSchemaVersion` in
// server/plugins/messageStorage/mariadb.ts; this only mirrors it, so bump it
// whenever that is bumped or a migration will write the marker back down. It is
// mirrored rather than imported because scripts/tsconfig.json is a composite
// project covering only scripts/ and shared/: importing server code drags every
// transitive server file into it and TS6307s on all of them.
const schemaVersion = 1;

// The only durable record of how far this migration got. A row count over
// `messages` cannot serve as one: soju/halloy imports and live writes land in
// the same table under the same user, so the count is not a position in the
// source file.
const cursorKey = `migrate_sqlite_src_id:${userName}`;

// Counted in codepoints because that is what VARCHAR(191) counts: measuring
// bytes would refuse a 191-character name that stores perfectly well, since
// utf8mb4 costs up to 4 bytes per character.
if ([...cursorKey].length > 191) {
	console.error(`--user '${userName}' is too long to store a resume cursor for`);
	process.exit(1);
}

function human(n: number) {
	return n.toLocaleString("en-US");
}

async function hasFullText(conn: mariadb.Connection): Promise<boolean> {
	const rows = (await conn.query(
		"SELECT COUNT(*) c FROM information_schema.statistics " +
			"WHERE table_schema = DATABASE() AND table_name = 'messages' AND index_name = 'text_ft'"
	)) as {c: number}[];

	return rows[0].c > 0;
}

async function readCursor(conn: mariadb.Connection): Promise<number | null> {
	const rows = (await conn.query("SELECT value FROM options WHERE name = ?", [cursorKey])) as {
		value: string;
	}[];

	if (rows.length === 0) {
		return null;
	}

	const value = Number(rows[0].value);

	if (!Number.isInteger(value) || value < 0) {
		throw new Error(
			`resume cursor '${cursorKey}' holds '${rows[0].value}', which is not a source row id`
		);
	}

	return value;
}

async function writeCursor(conn: mariadb.Connection, srcId: number) {
	await conn.query(
		"INSERT INTO options (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
		[cursorKey, String(srcId)]
	);
}

// Set from SIGINT/SIGTERM. The load stops at a batch boundary rather than in the
// middle of one so the FULLTEXT rebuild still runs and the cursor still matches
// the rows that are in the table.
let interrupted = false;

function onSignal(signal: string) {
	if (interrupted) {
		console.error(
			`\n${signal} again — exiting immediately. The FULLTEXT index is NOT rebuilt; run:\n  ${ADD_FULLTEXT};`
		);
		process.exit(130);
	}

	interrupted = true;
	console.log(
		`\n${signal} received: finishing this batch, then rebuilding the FULLTEXT index...`
	);
}

process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));

type SourceRow = {
	id: number;
	network: string;
	channel: string;
	time: number;
	type: string;
	msg: string;
	msgid: string | null;
	text: string | null;
};

/**
 * Copy source rows with id > startId. Returns the number of rows written and the
 * last source id that made it in.
 *
 * The destination `id` is AUTO_INCREMENT and shared by every user, so the source
 * id is deliberately not copied into it — it is only ever a cursor.
 */
async function runLoad(
	conn: mariadb.Connection,
	db: DatabaseSync,
	startId: number,
	alreadyDone: number,
	total: number
) {
	const select = db.prepare(
		`SELECT id, network, channel, time, type, msg, msgid,
				json_extract(msg, '$.text') AS text
		 FROM messages
		 WHERE id > ?
		 ORDER BY id
		 LIMIT ?`
	);

	const insert =
		"INSERT INTO messages (user, network, channel, time, type, msg, msgid, text) " +
		"VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

	// unique_checks is an insert-speed hint only. Nothing rejects a duplicate row
	// here: user_msgid is a plain KEY and id is AUTO_INCREMENT, so there is no
	// unique key for this to relax and re-running a range simply doubles it. The
	// resume cursor is the only thing standing between a retry and duplicates.
	await conn.query("SET SESSION unique_checks = 0");
	await conn.query("SET SESSION foreign_key_checks = 0");

	let lastId = startId;
	let migrated = alreadyDone;
	const started = Date.now();
	let lastReport = started;
	// Whether this load actually stopped short, captured at the break. `interrupted`
	// is a process global that also flips during the hours-long FULLTEXT rebuild
	// that follows, so re-reading it later would call a finished migration a
	// failure.
	let stoppedEarly = false;

	for (;;) {
		const rows = select.all(lastId, batchSize) as SourceRow[];

		if (rows.length === 0) {
			break;
		}

		const values = rows.map((r) => [
			userName,
			r.network,
			r.channel,
			r.time,
			r.type,
			r.msg,
			r.msgid,
			r.text,
		]);

		const batchLastId = rows[rows.length - 1].id;

		// Cursor and rows commit together. Written outside a transaction the two
		// can disagree after a crash, and since nothing rejects duplicates a
		// lagging cursor means the next run re-inserts rows that are already there.
		await conn.beginTransaction();

		try {
			await conn.batch(insert, values);
			await writeCursor(conn, batchLastId);
			await conn.commit();
		} catch (e) {
			try {
				await conn.rollback();
			} catch {
				// Swallowed on purpose. The usual reason a batch fails is the same
				// thing that makes the rollback fail — the server killed the
				// connection, or the connector is in its "Cannot execute new
				// commands: connection closed" state — and the server rolls back a
				// dead connection's transaction anyway. Letting this one out would
				// mask the error that actually stopped the load.
			}

			throw e;
		}

		lastId = batchLastId;
		migrated += rows.length;

		if (Date.now() - lastReport > 5000) {
			const elapsed = (Date.now() - started) / 1000;
			const rate = (migrated - alreadyDone) / elapsed;
			const remaining = (total - migrated) / (rate || 1);
			console.log(
				`  ${human(migrated)}/${human(total)} ` +
					`(${((migrated / total) * 100).toFixed(1)}%)  ` +
					`${human(Math.round(rate))} rows/s  ` +
					`eta ${Math.round(remaining / 60)}m`
			);
			lastReport = Date.now();
		}

		if (interrupted) {
			console.log(`stopped at source id ${human(lastId)} on request`);
			stoppedEarly = true;
			break;
		}
	}

	await conn.query("SET SESSION unique_checks = 1");
	await conn.query("SET SESSION foreign_key_checks = 1");

	return {migrated, lastId, seconds: (Date.now() - started) / 1000, stoppedEarly};
}

async function verify(conn: mariadb.Connection, total: number, migrated: number) {
	console.log("\n=== verification ===");
	const finalCount = (await conn.query("SELECT COUNT(*) c FROM messages WHERE user = ?", [
		userName,
	])) as {c: number}[];
	console.log(`  source rows      : ${human(total)}`);
	console.log(`  migrated rows    : ${human(migrated)}`);
	console.log(`  destination rows : ${human(finalCount[0].c)}`);
	// The destination legitimately holds more than the source: soju/halloy imports
	// and live traffic write into the same table under the same user. Only a
	// shortfall is a defect.
	console.log(
		`  complete         : ${
			migrated >= total ? "YES" : `NO -- ${human(total - migrated)} source rows not migrated`
		}`
	);

	const byType = (await conn.query(
		"SELECT type, COUNT(*) c FROM messages WHERE user = ? GROUP BY type ORDER BY c DESC",
		[userName]
	)) as {type: string; c: number}[];
	console.log("  by type:");

	for (const row of byType) {
		console.log(`    ${row.type.padEnd(12)} ${human(row.c)}`);
	}

	const range = (await conn.query(
		"SELECT MIN(time) a, MAX(time) b FROM messages WHERE user = ?",
		[userName]
	)) as {a: number; b: number}[];
	console.log(
		`  time range: ${new Date(range[0].a).toISOString()} .. ${new Date(
			range[0].b
		).toISOString()}`
	);
}

async function main() {
	// Reported by runLoad rather than read from the `interrupted` global, which
	// keeps flipping long after the load is over.
	let stoppedEarly = false;
	const db = new DatabaseSync(sqlitePath);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA cache_size = -65536");
	db.exec("PRAGMA mmap_size = 268435456");

	const total = (db.prepare("SELECT COUNT(*) c FROM messages").get() as {c: number}).c;
	const maxSrcId =
		(db.prepare("SELECT MAX(id) m FROM messages").get() as {m: number | null}).m ?? 0;
	console.log(`source : ${sqlitePath}`);
	console.log(`rows   : ${human(total)}`);
	console.log(`user   : ${userName}`);

	const conn = await pool.getConnection();

	try {
		await conn.query(createOptions);
		await conn.query(createTable);

		// Every check that can refuse the run happens before the index is dropped.
		// Refusing after the drop would leave the shared FULLTEXT index missing for
		// every other user of this database.
		const existing = (await conn.query("SELECT COUNT(*) c FROM messages WHERE user = ?", [
			userName,
		])) as {c: number}[];
		const cursor = await readCursor(conn);

		let startId = 0;

		if (existing[0].c > 0) {
			if (!resume) {
				throw new Error(
					`REFUSING: ${human(
						existing[0].c
					)} rows already exist for user '${userName}'.\n` +
						`Pass --resume to continue from where it stopped, or clear them first with:\n` +
						`  DELETE FROM messages WHERE user = '${userName}';\n` +
						`  DELETE FROM options WHERE name = '${cursorKey}';`
				);
			}

			// No cursor means there is no way to tell which of those rows this
			// migration wrote. Guessing re-imports the whole file or skips an
			// arbitrary stretch of it, so this is fatal rather than a fall-through.
			if (cursor === null) {
				throw new Error(
					`REFUSING: --resume was given but no cursor '${cursorKey}' exists, so the\n` +
						`position in ${sqlitePath} is unknown. The ${human(
							existing[0].c
						)} rows present\n` +
						`may be from soju/halloy imports or live traffic rather than this script.\n` +
						`Either clear this user's messages and start over, or, if you know the last\n` +
						`source id that was migrated, record it and re-run:\n` +
						`  INSERT INTO options (name, value) VALUES ('${cursorKey}', '<id>')\n` +
						`    ON DUPLICATE KEY UPDATE value = VALUES(value);`
				);
			}

			if (cursor > maxSrcId) {
				throw new Error(
					`REFUSING: cursor '${cursorKey}' is at source id ${human(cursor)} but the ` +
						`highest id in ${sqlitePath} is ${human(
							maxSrcId
						)}. This is almost certainly ` +
						`the wrong sqlite file for user '${userName}'.`
				);
			}

			startId = cursor;
		} else if (cursor !== null && cursor > 0) {
			// A cursor with no rows behind it means the messages were deleted after
			// the last run. Honouring it would skip everything up to that id.
			throw new Error(
				`REFUSING: cursor '${cursorKey}' is at source id ${human(cursor)} but user ` +
					`'${userName}' has no rows. Clear the stale cursor to start over:\n` +
					`  DELETE FROM options WHERE name = '${cursorKey}';`
			);
		}

		// How much of the source is behind the cursor. Counted in the source rather
		// than taken from the destination row count, which other writers inflate.
		const alreadyDone =
			startId > 0
				? (
						db
							.prepare("SELECT COUNT(*) c FROM messages WHERE id <= ?")
							.get(startId) as {
							c: number;
						}
				  ).c
				: 0;

		if (startId > 0) {
			console.log(
				`resuming: last migrated source id ${human(startId)} ` +
					`(${human(alreadyDone)} of ${human(total)} source rows done)`
			);
		}

		// The FULLTEXT index makes bulk insert dramatically slower, so it goes
		// away for the duration of the load.
		const dropped = await hasFullText(conn);

		if (dropped) {
			console.log("dropping FULLTEXT index for the load...");
			await conn.query("ALTER TABLE messages DROP INDEX text_ft");
		}

		let rebuildFailed = false;
		let loadOk = false;

		try {
			const result = await runLoad(conn, db, startId, alreadyDone, total);
			stoppedEarly = result.stoppedEarly;

			console.log(
				`\nloaded ${human(result.migrated)} rows in ${result.seconds.toFixed(0)}s ` +
					`(source id ${human(result.lastId)})`
			);

			// Bound as a parameter and written from one named constant, the same way
			// the mariadb plugin writes currentSchemaVersion.
			await conn.query(
				"INSERT INTO options (name, value) VALUES ('schema_version', ?) " +
					"ON DUPLICATE KEY UPDATE value = VALUES(value)",
				[String(schemaVersion)]
			);

			await verify(conn, total, result.migrated);
			loadOk = true;
		} finally {
			// Runs whether the load finished or was interrupted: the index is shared
			// by every user and must not be left missing.
			//
			// But only when there is something to restore. On a fresh database
			// createTable deliberately omits text_ft, so `dropped` is false; if the
			// load then dies on its first batch, building the index here would start
			// a multi-hour LOCK=SHARED ALTER over a half-loaded table — blocking
			// every user's writes and hiding the real error until it finished — and
			// the next --resume run would find that index and drop and rebuild it
			// again. Three index operations for one transient failure.
			if (dropped || loadOk) {
				console.log("\nbuilding FULLTEXT index (this is the slow part)...");
				const ftStart = Date.now();

				try {
					if (await hasFullText(conn)) {
						console.log("FULLTEXT index already present, nothing to rebuild");
					} else {
						await conn.query(ADD_FULLTEXT);
						console.log(
							`FULLTEXT built in ${((Date.now() - ftStart) / 1000).toFixed(0)}s`
						);
					}
				} catch (e) {
					// Thrown from a finally it would replace whatever brought us here,
					// so it is reported and re-raised after the original error has
					// surfaced.
					rebuildFailed = true;
					console.error(`\nFAILED to rebuild the FULLTEXT index: ${String(e)}`);
					console.error(
						`Every user's search depends on it. Recover with:\n  ${ADD_FULLTEXT};`
					);
				}
			} else {
				console.log(
					"\nload did not complete and no FULLTEXT index was dropped for it — " +
						"leaving the index alone; a later --resume run builds it"
				);
			}
		}

		if (rebuildFailed) {
			throw new Error(
				dropped
					? "FULLTEXT index was dropped for the load and could not be rebuilt (see above)"
					: "FULLTEXT index could not be created (see above)"
			);
		}
	} finally {
		await conn.release();
		await pool.end();
		db.close();
	}

	if (stoppedEarly) {
		console.log("\nMIGRATION INTERRUPTED — re-run with --resume to continue");
		process.exitCode = 130;
		return;
	}

	console.log("\nMIGRATION DONE");
}

void main().catch((e) => {
	const message = e instanceof Error ? e.message : String(e);
	// A refusal is a message written for the operator; anything else is a bug or a
	// database fault and the stack is worth keeping.
	console.error("MIGRATION FAILED:", message.startsWith("REFUSING") ? message : e);
	process.exit(1);
});
