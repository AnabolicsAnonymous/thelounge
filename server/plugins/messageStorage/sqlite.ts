import {DatabaseSync, StatementSync} from "node:sqlite";

import log from "../../log";
import path from "path";
import {mkdirSync} from "fs";
import Config from "../../config";
import Msg, {Message} from "../../models/msg";
import Chan, {
	Channel,
	MAX_REACTIONS_PER_MESSAGE,
	MAX_REACTIONS_PER_NICK_PER_MESSAGE,
} from "../../models/chan";
import Helper from "../../helper";
import type {SearchableMessageStorage, DeletionRequest, MessageAnchor} from "./types";
import type {Reaction} from "../../../shared/types/reaction";
import Network from "../../models/network";
import {SearchQuery, SearchResponse} from "../../../shared/types/storage";

type Migration = {version: number; stmts: string[]};
type Rollback = {version: number; rollback_forbidden?: boolean; stmts: string[]};

export const currentSchemaVersion = 1785542400000; // use `new Date().getTime()`

// The full-text index stores a `loc` token alongside the message text so a
// search can be narrowed to a network or channel *inside* FTS5, rather than
// matching globally and letting the query planner filter afterwards.
//
// hex() is what makes it a single token: channel names contain '#', '-' and
// other characters that unicode61 would split on, and hex output never does.
const locExpr = "'l' || replace(network, '-', '') || 'c' || hex(channel)";

export function locToken(networkUuid: string, channelName: string): string {
	const network = networkUuid.replace(/-/g, "");
	const channel = Buffer.from(channelName.toLowerCase(), "utf8").toString("hex").toUpperCase();

	return `l${network}c${channel}`;
}

// Prefix covering every channel of one network, for network-scoped searches.
export function locNetworkPrefix(networkUuid: string): string {
	return `l${networkUuid.replace(/-/g, "")}c`;
}

// FTS5 treats bare punctuation as query syntax, so user input is passed as a
// quoted string. Embedded double quotes are the only thing that can break out.
function ftsPhrase(term: string): string {
	return `"${term.replace(/"/g, '""')}"`;
}

// contentless (content='') because the text already lives in `messages` and a
// second copy would roughly double the index. contentless_delete lets rows be
// removed without handing back the original text, which the delete trigger
// cannot do.
const ftsTable = `CREATE VIRTUAL TABLE messages_fts USING fts5(
	text,
	loc,
	content='',
	contentless_delete=1,
	tokenize='unicode61'
)`;

// The types the index covers. Joins, parts and modes are noise nobody searches
// for, but /me lines and notices are conversation. The triggers are the *only*
// thing that populates the index, so widening this set is not a matter of
// relaxing the search WHERE: rows of the newly covered types are simply absent
// and have to be backfilled by a migration (see 1785369600000).
const searchableTypes = "'message', 'action', 'notice'";

// Merged into the stored blob of a redacted message.
const REDACTED_PATCH = JSON.stringify({text: "", previews: [], redacted: true});

const ftsTriggers = [
	`CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages
		WHEN new.type IN (${searchableTypes}) AND json_extract(new.msg, '$.text') IS NOT NULL
	BEGIN
		INSERT INTO messages_fts(rowid, text, loc)
		VALUES (
			new.id,
			json_extract(new.msg, '$.text'),
			'l' || replace(new.network, '-', '') || 'c' || hex(new.channel)
		);
	END`,
	`CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages
		WHEN old.type IN (${searchableTypes})
	BEGIN
		DELETE FROM messages_fts WHERE rowid = old.id;
	END`,
];

// The trigger pair as it shipped, indexing type='message' alone. Frozen: it is
// what migration 1785196800000 created, and a migration that already ran on a
// user's database cannot be rewritten after the fact.
const ftsTriggersV1 = [
	`CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages
		WHEN new.type = 'message' AND json_extract(new.msg, '$.text') IS NOT NULL
	BEGIN
		INSERT INTO messages_fts(rowid, text, loc)
		VALUES (
			new.id,
			json_extract(new.msg, '$.text'),
			'l' || replace(new.network, '-', '') || 'c' || hex(new.channel)
		);
	END`,
	`CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages
		WHEN old.type = 'message'
	BEGIN
		DELETE FROM messages_fts WHERE rowid = old.id;
	END`,
];

const ftsSchemaV1 = [ftsTable, ...ftsTriggersV1];

// One row per (message, nick, reaction). The composite key is the whole row, so
// WITHOUT ROWID avoids carrying a second copy of it in an index. Reacting twice
// with the same emoji is a no-op rather than a duplicate.
//
// nick is NOCASE so that reacting as `bob` and then again after /nick BOB is one
// reaction, not two: the UI decides what is yours by comparing nicks, sends an
// add when it does not recognise itself, and a BINARY key would let that add
// succeed. NOCASE folds only ASCII, which is all RFC 1459 nicks can contain.
// The stored spelling is left alone so the reaction tooltip still shows the nick
// as it was typed.
const reactionsSchema = [
	`CREATE TABLE reactions (
		network TEXT NOT NULL,
		channel TEXT NOT NULL,
		target TEXT NOT NULL,
		nick TEXT NOT NULL COLLATE NOCASE,
		reaction TEXT NOT NULL,
		time INTEGER NOT NULL,
		PRIMARY KEY (network, channel, target, nick, reaction)
	) WITHOUT ROWID`,
];

// Frozen for the same reason as ftsTriggersV1: this is what 1785283200000 built.
const reactionsSchemaV1 = [
	`CREATE TABLE reactions (
		network TEXT NOT NULL,
		channel TEXT NOT NULL,
		target TEXT NOT NULL,
		nick TEXT NOT NULL,
		reaction TEXT NOT NULL,
		time INTEGER NOT NULL,
		PRIMARY KEY (network, channel, target, nick, reaction)
	) WITHOUT ROWID`,
];

// Partial on purpose. Every row that predates the msgid column has NULL here,
// and SQLite does store NULL keys, so an unfiltered index over an existing
// archive is millions of useless entries that still cost write time.
const msgidIndex = "CREATE INDEX msgid_idx ON messages (msgid) WHERE msgid IS NOT NULL";

// The index as it shipped, covering NULLs too. Frozen for the same reason as
// ftsTriggersV1: this is what 1784073600000 created, and rewriting a migration
// that already ran only makes a migrated database disagree with a fresh one —
// the statement is never replayed, so the partial form would never reach it.
// 1785542400000 is what actually converts existing databases.
const msgidIndexV1 = "CREATE INDEX msgid_idx ON messages (msgid)";

// Desired schema, adapt to the newest version and add migrations to the array below
const schema = [
	"CREATE TABLE options (name TEXT, value TEXT, CONSTRAINT name_unique UNIQUE (name))",
	"CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT, channel TEXT, time INTEGER, type TEXT, msg TEXT, msgid TEXT)",
	`CREATE TABLE migrations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		version INTEGER NOT NULL UNIQUE,
		rollback_forbidden INTEGER DEFAULT 0 NOT NULL
	)`,
	`CREATE TABLE rollback_steps (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		migration_id INTEGER NOT NULL REFERENCES migrations ON DELETE CASCADE,
		step INTEGER NOT NULL,
		statement TEXT NOT NULL
	)`,
	"CREATE INDEX time ON messages (time)",
	"CREATE INDEX msg_type_idx on messages (type)", // needed for efficient storageCleaner queries
	// needed for efficient getMessages queries
	"CREATE INDEX network_channel_time ON messages (network, channel, time)",
	msgidIndex,
	ftsTable,
	...ftsTriggers,
	...reactionsSchema,
];

// the migrations will be executed in an exclusive transaction as a whole
// add new migrations to the end, with the version being the new 'currentSchemaVersion'
// write a corresponding down migration into rollbacks
export const migrations: Migration[] = [
	{
		version: 1672236339873,
		stmts: [
			"CREATE TABLE messages_new (id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT, channel TEXT, time INTEGER, type TEXT, msg TEXT)",
			"INSERT INTO messages_new(network, channel, time, type, msg) select network, channel, time, type, msg from messages order by time asc",
			"DROP TABLE messages",
			"ALTER TABLE messages_new RENAME TO messages",
			"CREATE INDEX network_channel ON messages (network, channel)",
			"CREATE INDEX time ON messages (time)",
		],
	},
	{
		version: 1679743888000,
		stmts: [
			`CREATE TABLE IF NOT EXISTS migrations (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				version INTEGER NOT NULL UNIQUE,
				rollback_forbidden INTEGER DEFAULT 0 NOT NULL
			)`,
			`CREATE TABLE IF NOT EXISTS rollback_steps (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				migration_id INTEGER NOT NULL REFERENCES migrations ON DELETE CASCADE,
				step INTEGER NOT NULL,
				statement TEXT NOT NULL
			)`,
		],
	},
	{
		version: 1703322560448,
		stmts: ["CREATE INDEX msg_type_idx on messages (type)"],
	},
	{
		// replaces network_channel and also covers the sort in getMessages
		version: 1780272000000,
		stmts: [
			"CREATE INDEX IF NOT EXISTS network_channel_time ON messages (network, channel, time)",
			"DROP INDEX IF EXISTS network_channel",
		],
	},
	{
		version: 1784073600000,
		stmts: ["ALTER TABLE messages ADD COLUMN msgid TEXT", msgidIndexV1],
	},
	{
		// Full-text search. The backfill is the expensive part: roughly two
		// minutes and 600 MB per 10 million stored messages. Everything after
		// this is maintained incrementally by the triggers.
		version: 1785196800000,
		stmts: [
			...ftsSchemaV1,
			`INSERT INTO messages_fts(rowid, text, loc)
				SELECT id, json_extract(msg, '$.text'), ${locExpr}
				FROM messages
				WHERE type = 'message' AND json_extract(msg, '$.text') IS NOT NULL`,
		],
	},
	{
		version: 1785283200000,
		stmts: [...reactionsSchemaV1],
	},
	{
		// /me lines and notices were unfindable: the triggers only fired for
		// type='message', so those rows were never in the index at all. Only the
		// two newly covered types are backfilled — 'message' rows are already
		// there, and a contentless FTS table has no way to skip a duplicate rowid.
		// msg_type_idx keeps this a seek rather than a second full-table scan.
		version: 1785369600000,
		stmts: [
			"DROP TRIGGER IF EXISTS messages_fts_insert",
			"DROP TRIGGER IF EXISTS messages_fts_delete",
			...ftsTriggers,
			`INSERT INTO messages_fts(rowid, text, loc)
				SELECT id, json_extract(msg, '$.text'), ${locExpr}
				FROM messages
				WHERE type IN ('action', 'notice') AND json_extract(msg, '$.text') IS NOT NULL`,
		],
	},
	{
		// Case-fold the reaction nick key. See reactionsSchema for why.
		version: 1785456000000,
		stmts: [
			`CREATE TABLE reactions_new (
				network TEXT NOT NULL,
				channel TEXT NOT NULL,
				target TEXT NOT NULL,
				nick TEXT NOT NULL COLLATE NOCASE,
				reaction TEXT NOT NULL,
				time INTEGER NOT NULL,
				PRIMARY KEY (network, channel, target, nick, reaction)
			) WITHOUT ROWID`,
			// OR IGNORE because rows that differ only in the case of the nick are
			// exactly the duplicates this is here to collapse. Oldest first, so the
			// spelling that survives is the one the channel has been seeing.
			"INSERT OR IGNORE INTO reactions_new SELECT * FROM reactions ORDER BY time ASC",
			"DROP TABLE reactions",
			"ALTER TABLE reactions_new RENAME TO reactions",
		],
	},
	{
		// Narrow msgid_idx to the rows that have a msgid. 1784073600000 built the
		// full index and cannot be changed after the fact, so the databases it ran
		// on are converted here instead — which is also the only place the saving
		// can land, since the archives this is worth doing for are exactly the ones
		// that already migrated.
		version: 1785542400000,
		stmts: ["DROP INDEX IF EXISTS msgid_idx", msgidIndex],
	},
];

// down migrations need to restore the state of the prior version.
// rollback can be disallowed by adding rollback_forbidden: true to it
export const rollbacks: Rollback[] = [
	{
		version: 1672236339873,
		stmts: [], // changes aren't visible, left empty on purpose
	},
	{
		version: 1679743888000,
		stmts: [], // here we can't drop the tables, as we use them in the code, so just leave those in
	},
	{
		version: 1703322560448,
		stmts: ["drop INDEX msg_type_idx"],
	},
	{
		version: 1780272000000,
		stmts: [
			"DROP INDEX IF EXISTS network_channel_time",
			"CREATE INDEX IF NOT EXISTS network_channel ON messages (network, channel)",
		],
	},
	{
		version: 1784073600000,
		stmts: ["DROP INDEX msgid_idx", "ALTER TABLE messages DROP COLUMN msgid"],
	},
	{
		version: 1785196800000,
		stmts: [
			"DROP TRIGGER IF EXISTS messages_fts_insert",
			"DROP TRIGGER IF EXISTS messages_fts_delete",
			"DROP TABLE IF EXISTS messages_fts",
		],
	},
	{
		version: 1785283200000,
		stmts: ["DROP TABLE IF EXISTS reactions"],
	},
	{
		version: 1785369600000,
		stmts: [
			"DROP TRIGGER IF EXISTS messages_fts_insert",
			"DROP TRIGGER IF EXISTS messages_fts_delete",
			...ftsTriggersV1,
			// Targeted rather than a rebuild of the whole index: a contentless
			// table with contentless_delete=1 does accept a rowid-driven DELETE,
			// which is the same thing the delete trigger relies on.
			`DELETE FROM messages_fts
				WHERE rowid IN (SELECT id FROM messages WHERE type IN ('action', 'notice'))`,
		],
	},
	{
		version: 1785456000000,
		stmts: [
			`CREATE TABLE reactions_old (
				network TEXT NOT NULL,
				channel TEXT NOT NULL,
				target TEXT NOT NULL,
				nick TEXT NOT NULL,
				reaction TEXT NOT NULL,
				time INTEGER NOT NULL,
				PRIMARY KEY (network, channel, target, nick, reaction)
			) WITHOUT ROWID`,
			// No OR IGNORE needed going this way: BINARY draws more distinctions
			// than NOCASE, so nothing that fit the old key can collide in the new.
			"INSERT INTO reactions_old SELECT * FROM reactions",
			"DROP TABLE reactions",
			"ALTER TABLE reactions_old RENAME TO reactions",
		],
	},
	{
		version: 1785542400000,
		stmts: ["DROP INDEX IF EXISTS msgid_idx", msgidIndexV1],
	},
];

// How many msgids go into one `target IN (...)` list. node:sqlite refuses a
// statement with more than 32766 bind parameters, and both the reaction lookup
// and the reaction cleanup are fed by lists whose length is a config value.
const reactionBatchSize = 500;

// Pass size for a deletion that was asked to remove everything. Big enough that
// a full prune is not dominated by round trips, small enough that the list of
// deleted rows it returns stays a rounding error in memory.
const unlimitedDeleteBatch = 10000;

// exported for tests
export const getMessagesQuery =
	"SELECT msg, type, time, msgid FROM messages WHERE network = ? AND channel = ? ORDER BY time DESC, id DESC LIMIT ?";

type StoredMessageRow = {
	msg: string;
	type: string;
	time: number;
	msgid: string | null;
	// Only selected where the client needs an anchor to jump from; getMessages
	// leaves it out so the query stays covered by network_channel_time.
	id?: number;
};

// The stored JSON blob deliberately omits the columns we keep separately, so
// they have to be folded back in before the row becomes a Msg again.
function rowToMessage(row: StoredMessageRow, id: number): Message {
	const msg = JSON.parse(row.msg);
	msg.time = row.time;
	msg.type = row.type;

	if (row.msgid) {
		msg.msgid = row.msgid;
	}

	if (row.id !== undefined) {
		// Not the same number as `id` below: that one is the per-session display
		// id, this is the storage row the client asks context around.
		msg.dbId = row.id;
	}

	const newMsg = new Msg(msg);
	newMsg.id = id;

	return newMsg;
}

type SearchResultRow = StoredMessageRow & {
	dbId: number;
	network: string;
	channel: string;
};

class SqliteMessageStorage implements SearchableMessageStorage {
	isEnabled: boolean;
	database!: DatabaseSync;
	userName: string;

	// Statements on the hot paths, compiled once. index() in particular runs for
	// every line on every channel, and re-preparing it each time is pure overhead.
	private statements: Map<string, StatementSync>;

	constructor(userName: string) {
		this.userName = userName;
		this.isEnabled = false;
		this.statements = new Map();
	}

	private stmt(sql: string): StatementSync {
		let prepared = this.statements.get(sql);

		if (!prepared) {
			prepared = this.database.prepare(sql);
			this.statements.set(sql, prepared);
		}

		return prepared;
	}

	_enable(connection_string: string) {
		this.database = new DatabaseSync(connection_string);

		this.tune();

		try {
			this.run_migrations();
		} catch (e) {
			this.isEnabled = false;
			throw Helper.catch_to_error("Migration failed", e);
		}

		this.isEnabled = true;
	}

	// SQLite ships with defaults chosen for tiny databases on unknown hardware:
	// a 2 MB page cache, a rollback journal, and an fsync on every commit.
	// On a multi-gigabyte message store that combination is the single largest
	// source of latency, so raise the ceilings before anything touches the db.
	tune() {
		const set = (name: string, value: string | number) => {
			try {
				this.database.exec(`PRAGMA ${name} = ${value}`);
			} catch (e) {
				log.warn(`sqlite: failed to set ${name} = ${String(value)}: ${String(e)}`);
			}
		};

		// Don't fail instantly when another connection holds the write lock.
		set("busy_timeout", 5000);

		// WAL lets readers run while a write is in flight. Without it every
		// getMessages() blocks behind the insert of the message that triggered it.
		set("journal_mode", "WAL");

		// WAL is unavailable on most network filesystems, which is a legitimate
		// place to keep a data directory. An in-memory database reports "memory"
		// and can never use WAL, which is not worth warning about.
		const mode = this.database.prepare("PRAGMA journal_mode").get() as
			| {journal_mode: string}
			| undefined;
		const journal = mode?.journal_mode.toLowerCase();
		const walEnabled = journal === "wal";

		if (walEnabled) {
			// Only safe to relax once WAL is actually on. Under WAL a crash can
			// lose the most recent transactions but cannot corrupt the database.
			// With a rollback journal, NORMAL means a badly timed power loss can
			// leave the file damaged, so FULL has to stand.
			set("synchronous", "NORMAL");
		} else if (journal && journal !== "memory") {
			log.warn(
				`sqlite: could not enable WAL (journal_mode is "${mode!.journal_mode}"). ` +
					`This is expected on network filesystems. Keeping synchronous=FULL, ` +
					`so writes stay durable but reads will block behind them.`
			);
		}

		// Negative values are KiB rather than pages. 2 MB -> 64 MB.
		set("cache_size", -64 * 1024);
		// Sorts and temp b-trees stay in RAM rather than hitting the disk.
		set("temp_store", "MEMORY");
		// Let the OS page cache serve reads instead of copying through userspace.
		set("mmap_size", 256 * 1024 * 1024);
		// rollback_steps references migrations ON DELETE CASCADE.
		set("foreign_keys", "ON");
	}

	enable() {
		const logsPath = Config.getUserLogsPath();
		const sqlitePath = path.join(logsPath, `${this.userName}.sqlite3`);
		mkdirSync(logsPath, {recursive: true});
		this._enable(sqlitePath);
	}

	setup_new_db() {
		for (const stmt of schema) {
			this.database.exec(stmt);
		}

		this.database
			.prepare("INSERT INTO options (name, value) VALUES ('schema_version', ?)")
			.run(currentSchemaVersion.toString());
	}

	current_version(): number {
		const have_options = this.database
			.prepare("select 1 from sqlite_master where type = 'table' and name = 'options'")
			.get();

		if (!have_options) {
			return 0;
		}

		const version = this.database
			.prepare("SELECT value FROM options WHERE name = 'schema_version'")
			.get() as {value: string} | undefined;

		if (version === undefined) {
			// technically shouldn't happen, means something created a schema but didn't populate it
			// we'll try our best to recover
			return 0;
		}

		const storedSchemaVersion = parseInt(version.value, 10);
		return storedSchemaVersion;
	}

	update_version_in_db() {
		this.database
			.prepare("UPDATE options SET value = ? WHERE name = 'schema_version'")
			.run(currentSchemaVersion.toString());
	}

	_run_migrations(dbVersion: number) {
		log.info(
			`sqlite messages schema version is out of date (${dbVersion} < ${currentSchemaVersion}). Running migrations, this may take a while.`
		);

		const to_execute = necessaryMigrations(dbVersion);

		for (const stmt of to_execute.map((m) => m.stmts).flat()) {
			this.database.exec(stmt);
		}

		this.update_version_in_db();
	}

	run_migrations() {
		const version = this.current_version();

		if (version > currentSchemaVersion) {
			throw `sqlite messages schema version is higher than expected (${version} > ${currentSchemaVersion}). Is The Lounge out of date?`;
		} else if (version === currentSchemaVersion) {
			return; // nothing to do
		}

		const started = Date.now();
		this.database.exec("BEGIN EXCLUSIVE TRANSACTION");

		try {
			if (version === 0) {
				this.setup_new_db();
			} else {
				this._run_migrations(version);
			}

			this.insert_rollback_since(version);
		} catch (err) {
			this.database.exec("ROLLBACK");
			throw err;
		}

		this.database.exec("COMMIT");
		this.database.exec("VACUUM");

		if (version !== 0) {
			log.info(
				`sqlite messages schema for ${this.userName} is up to date, migrations finished in ` +
					`${((Date.now() - started) / 1000).toFixed(1)}s`
			);
		}
	}

	// helper method that vacuums the db, meant to be used by migration related cli commands
	vacuum() {
		this.database.exec("VACUUM");
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async close() {
		if (!this.isEnabled) {
			return;
		}

		this.isEnabled = false;

		try {
			// Lets SQLite refresh any stale index statistics it noticed going stale
			// during this run, so the next start plans queries against real numbers.
			this.database.exec("PRAGMA optimize");
		} catch (e) {
			log.warn(`sqlite: PRAGMA optimize failed: ${String(e)}`);
		}

		// Cached statements hold handles into the database being closed.
		this.statements.clear();
		this.database.close();
	}

	fetch_rollbacks(since_version: number): Rollback[] {
		const res = this.database
			.prepare(
				`select version, rollback_forbidden, statement
				from rollback_steps
				join migrations on migrations.id=rollback_steps.migration_id
				where version > ?
				order by version desc, step asc`
			)
			.all(since_version) as {
			version: number;
			rollback_forbidden: number;
			statement: string;
		}[];

		const result: Rollback[] = [];

		// convert to Rollback[]
		// requires ordering in the sql statement
		for (const raw of res) {
			const last = result.at(-1);

			if (!last || raw.version !== last.version) {
				result.push({
					version: raw.version,
					rollback_forbidden: Boolean(raw.rollback_forbidden),
					stmts: [raw.statement],
				});
			} else {
				last.stmts.push(raw.statement);
			}
		}

		return result;
	}

	delete_migrations_older_than(version: number) {
		this.database.prepare("delete from migrations where migrations.version > ?").run(version);
	}

	// returns whether any rollback statements were executed
	_downgrade_to(version: number): boolean {
		const _rollbacks = this.fetch_rollbacks(version);

		if (_rollbacks.length === 0) {
			return false;
		}

		const forbidden = _rollbacks.find((item) => item.rollback_forbidden);

		if (forbidden) {
			throw Error(`can't downgrade past ${forbidden.version}`);
		}

		for (const rollback of _rollbacks) {
			for (const stmt of rollback.stmts) {
				this.database.exec(stmt);
			}
		}

		this.delete_migrations_older_than(version);
		this.update_version_in_db();

		return true;
	}

	downgrade_to(version: number): number {
		if (version <= 0) {
			throw Error(`${version} is not a valid version to downgrade to`);
		}

		this.database.exec("BEGIN EXCLUSIVE TRANSACTION");

		let rolled_back = false;

		try {
			rolled_back = this._downgrade_to(version);
		} catch (err) {
			this.database.exec("ROLLBACK");
			throw err;
		}

		this.database.exec("COMMIT");

		if (rolled_back) {
			this.vacuum();
		}

		return version;
	}

	downgrade() {
		return this.downgrade_to(currentSchemaVersion);
	}

	insert_rollback_since(version: number) {
		const missing = newRollbacks(version);

		for (const rollback of missing) {
			const migration = this.database
				.prepare(
					`insert into migrations
					(version, rollback_forbidden)
					values (?, ?)
					returning id`
				)
				.get(rollback.version, rollback.rollback_forbidden ? 1 : 0) as {id: number};

			let step = 0;

			for (const stmt of rollback.stmts) {
				this.database
					.prepare(
						`insert into rollback_steps
						(migration_id, step, statement)
						values (?, ?, ?)`
					)
					.run(migration.id, step, stmt);
				step++;
			}
		}
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async index(network: Network, channel: Chan, msg: Msg) {
		if (!this.isEnabled) {
			return;
		}

		const clonedMsg = Object.keys(msg).reduce((newMsg, prop) => {
			// id is regenerated when messages are retrieved
			// previews are not stored because storage is cleared on lounge restart
			// type, time, and msgid are stored in separate columns
			if (
				prop !== "id" &&
				prop !== "previews" &&
				prop !== "type" &&
				prop !== "time" &&
				prop !== "msgid"
			) {
				newMsg[prop] = msg[prop];
			}

			return newMsg;
		}, {});

		this.stmt(
			"INSERT INTO messages(network, channel, time, type, msg, msgid) VALUES(?, ?, ?, ?, ?, ?)"
		).run(
			network.uuid,
			channel.name.toLowerCase(),
			msg.time.getTime(),
			msg.type,
			JSON.stringify(clonedMsg),
			msg.msgid ?? null
		);
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async deleteChannel(network: Network, channel: Channel) {
		if (!this.isEnabled) {
			return;
		}

		const chanName = channel.name.toLowerCase();

		this.database
			.prepare("DELETE FROM messages WHERE network = ? AND channel = ?")
			.run(network.uuid, chanName);

		// The reactions table is WITHOUT ROWID and carries no foreign key, so
		// nothing cascades: without this the rows outlive the messages they point
		// at forever, and "Clear history" quietly leaves them on disk.
		this.database
			.prepare("DELETE FROM reactions WHERE network = ? AND channel = ?")
			.run(network.uuid, chanName);
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async getMessages(
		network: Network,
		channel: Channel,
		nextID: () => number
	): Promise<Message[]> {
		if (!this.isEnabled || Config.values.maxHistory === 0) {
			return [];
		}

		// If unlimited history is specified, load 100k messages
		const limit = Config.values.maxHistory < 0 ? 100000 : Config.values.maxHistory;

		const rows = this.stmt(getMessagesQuery).all(
			network.uuid,
			channel.name.toLowerCase(),
			limit
		) as StoredMessageRow[];

		return rows.reverse().map((row) => rowToMessage(row, nextID()));
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async search(query: SearchQuery): Promise<SearchResponse> {
		if (!this.isEnabled) {
			// this should never be hit as messageProvider is checked in client.search()
			throw new Error(
				"search called but sqlite provider not enabled. This is a programming error"
			);
		}

		const maxResults = 100;
		let rows: SearchResultRow[];

		// unicode61 treats punctuation as separators, so a query made only of
		// punctuation produces no tokens and FTS can never match it. Those queries
		// are rare enough to be worth a scan rather than silently returning
		// nothing, which is what the index would do.
		if (!/[\p{L}\p{N}]/u.test(query.searchTerm)) {
			rows = this.searchLike(query, maxResults);

			return {
				...query,
				results: parseSearchRowsToMessages(query.offset, rows).reverse(),
				pageSize: rows.length,
			};
		}

		try {
			rows = this.searchFts(query, maxResults);
		} catch (e) {
			// A malformed MATCH expression must not break search outright, and a
			// store that predates the full-text index has no messages_fts to query.
			log.warn(`sqlite: full-text search failed, falling back to LIKE: ${String(e)}`);
			rows = this.searchLike(query, maxResults);
		}

		return {
			...query,
			results: parseSearchRowsToMessages(query.offset, rows).reverse(),
			// What this page actually held, which is how the client tells "that was
			// the last of it" from "ask again with a new cursor". It cannot read
			// that off its own accumulated length: a zero-row page leaves it equal.
			pageSize: rows.length,
		};
	}

	private searchFts(query: SearchQuery, maxResults: number): SearchResultRow[] {
		// Trailing '*' makes the final token a prefix match, so "rele" still finds
		// "release". It does not restore the infix matching the old LIKE had —
		// that needs a trigram index, which measured slower than the LIKE scan it
		// would replace and four times the size.
		const clauses = [`text : ${ftsPhrase(query.searchTerm)}*`];

		if (query.networkUuid && query.channelName) {
			clauses.push(`loc : ${locToken(query.networkUuid, query.channelName)}`);
		} else if (query.networkUuid) {
			clauses.push(`loc : ${locNetworkPrefix(query.networkUuid)}*`);
		}

		// Keyset, not OFFSET: the cursor is the rowid alone because this subquery
		// is ordered by rowid and ids are chronological, so `before.id` names the
		// same position `before.time` would. FTS5 pushes a rowid range down into
		// the doclist scan, whereas OFFSET made it walk and discard every row of
		// every earlier page.
		const params: (string | number)[] = [clauses.join(" AND ")];
		let cursor = "";

		if (query.before) {
			cursor = " AND rowid < ?";
			params.push(query.before.id);
		}

		params.push(maxResults);

		// Ordering by rowid rather than time is what keeps this fast: FTS5 stores
		// doclists in rowid order, so it can stop after LIMIT rows instead of
		// fetching every match and sorting it. Ids are chronological, so the
		// result order is the same.
		return this.stmt(
			`SELECT m.id AS dbId, m.msg, m.type, m.time, m.network, m.channel, m.msgid
			FROM (
				SELECT rowid AS r FROM messages_fts
				WHERE messages_fts MATCH ?${cursor}
				ORDER BY rowid DESC LIMIT ?
			) f
			JOIN messages m ON m.id = f.r
			ORDER BY m.id DESC`
		).all(...params) as SearchResultRow[];
	}

	private searchLike(query: SearchQuery, maxResults: number): SearchResultRow[] {
		// Using the '@' character to escape '%' and '_' in patterns.
		const escapedSearchTerm = query.searchTerm.replace(/([%_@])/g, "@$1");

		// `id` is aliased so it does not collide with the per-session display id
		// that gets assigned to the resulting Msg objects.
		let select = `SELECT id AS dbId, msg, type, time, network, channel, msgid FROM messages WHERE type IN (${searchableTypes}) AND json_extract(msg, '$.text') LIKE ? ESCAPE '@'`;
		const params: (string | number)[] = [`%${escapedSearchTerm}%`];

		if (query.networkUuid) {
			select += " AND network = ? ";
			params.push(query.networkUuid);
		}

		if (query.channelName) {
			select += " AND channel = ? ";
			params.push(query.channelName.toLowerCase());
		}

		// Keyset paging on the same (time, id) key the ORDER BY uses. The row-value
		// form is what lets network_channel_time seek straight to the cursor; the
		// OR-spelling of the same condition cannot, and OFFSET had to re-scan and
		// throw away every page already shown.
		if (query.before) {
			select += " AND (time, id) < (?, ?) ";
			params.push(query.before.time, query.before.id);
		}

		select += " ORDER BY time DESC, id DESC LIMIT ? ";
		params.push(maxResults);

		return this.database.prepare(select).all(...params) as SearchResultRow[];
	}

	// Returns `before` messages leading up to `msgid`, the message itself, and
	// `after` messages following it, oldest first. This is what lets the client
	// jump from a search hit or a mention into the surrounding conversation
	// instead of only ever being able to load the tail of a channel.
	// eslint-disable-next-line @typescript-eslint/require-await
	async getMessagesAround(
		network: Network,
		channel: Channel,
		target: MessageAnchor,
		before: number,
		after: number,
		nextID: () => number
	): Promise<Message[]> {
		if (!this.isEnabled) {
			return [];
		}

		const chanName = channel.name.toLowerCase();

		// Resolve the anchor first. (time, id) is the sort key used everywhere else,
		// so the anchor needs both to page around ties in `time`.
		const anchor = (
			"id" in target
				? this.stmt(
						"SELECT id, time FROM messages WHERE network = ? AND channel = ? AND id = ? LIMIT 1"
				  ).get(network.uuid, chanName, target.id)
				: this.stmt(
						"SELECT id, time FROM messages WHERE network = ? AND channel = ? AND msgid = ? LIMIT 1"
				  ).get(network.uuid, chanName, target.msgid)
		) as {id: number; time: number} | undefined;

		if (!anchor) {
			return [];
		}

		// `id` comes along so the client can keep jumping from a message it is
		// already looking at: msgid is NULL for imported history and for anything
		// stored before that column existed, so it cannot be the only anchor.
		const selectCols = "SELECT id, msg, type, time, msgid FROM messages";

		// Row-value comparison rather than `time < ? OR (time = ? AND id <= ?)`:
		// the OR form cannot drive an index seek.
		//
		// Walk backwards from the anchor (inclusive) so the anchor is always
		// present even when `before` is 0.
		const backwards = this.stmt(
			`${selectCols} WHERE network = ? AND channel = ? AND (time, id) <= (?, ?)
			ORDER BY time DESC, id DESC LIMIT ?`
		).all(network.uuid, chanName, anchor.time, anchor.id, before + 1) as StoredMessageRow[];

		const forwards = this.stmt(
			`${selectCols} WHERE network = ? AND channel = ? AND (time, id) > (?, ?)
			ORDER BY time ASC, id ASC LIMIT ?`
		).all(network.uuid, chanName, anchor.time, anchor.id, after) as StoredMessageRow[];

		return backwards
			.reverse()
			.concat(forwards)
			.map((row) => rowToMessage(row, nextID()));
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async addReaction(network: Network, channel: Channel, reaction: Reaction) {
		if (!this.isEnabled) {
			return;
		}

		// Idempotent, including across a case-only /nick (the key is NOCASE), and
		// refused once the message is at either reaction cap. The nick is stored as
		// it arrived: the client compares it against its own nick.
		const chanName = channel.name.toLowerCase();
		this.stmt(
			`INSERT INTO reactions (network, channel, target, nick, reaction, time)
			SELECT ?, ?, ?, ?, ?, ?
			WHERE (SELECT COUNT(*) FROM reactions
					WHERE network = ? AND channel = ? AND target = ?) < ?
				AND (SELECT COUNT(*) FROM reactions
					WHERE network = ? AND channel = ? AND target = ? AND nick = ?) < ?
			ON CONFLICT DO NOTHING`
		).run(
			network.uuid,
			chanName,
			reaction.target,
			reaction.nick,
			reaction.reaction,
			reaction.time,
			network.uuid,
			chanName,
			reaction.target,
			MAX_REACTIONS_PER_MESSAGE,
			network.uuid,
			chanName,
			reaction.target,
			reaction.nick,
			MAX_REACTIONS_PER_NICK_PER_MESSAGE
		);
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async removeReaction(
		network: Network,
		channel: Channel,
		target: string,
		nick: string,
		reaction: string
	) {
		if (!this.isEnabled) {
			return;
		}

		// nick = ? compares under the column's NOCASE collation, so unreacting
		// works after a case-only rename, which is the case that could otherwise
		// strand a row nothing is able to address again.
		this.stmt(
			`DELETE FROM reactions
			WHERE network = ? AND channel = ? AND target = ? AND nick = ? AND reaction = ?`
		).run(network.uuid, channel.name.toLowerCase(), target, nick, reaction);
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async redactMessage(network: Network, channel: Channel, msgid: string) {
		if (!this.isEnabled) {
			return;
		}

		const where = "network = ? AND channel = ? AND msgid = ?";
		const params = [network.uuid, channel.name.toLowerCase(), msgid];

		this.transaction(() => {
			this.stmt(
				`DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE ${where})`
			).run(...params);
			this.stmt(`UPDATE messages SET msg = json_patch(msg, ?) WHERE ${where}`).run(
				REDACTED_PATCH,
				...params
			);
		});
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async renameChannel(network: Network, channel: Channel, oldName: string) {
		if (!this.isEnabled) {
			return;
		}

		const from = oldName.toLowerCase();
		const to = channel.name.toLowerCase();

		if (from === to) {
			return;
		}

		const moved = "SELECT id FROM messages WHERE network = ? AND channel = ?";

		// The index token carries the channel, so moved rows are indexed again.
		this.transaction(() => {
			this.stmt(`DELETE FROM messages_fts WHERE rowid IN (${moved})`).run(network.uuid, from);
			this.stmt(
				`INSERT INTO messages_fts(rowid, text, loc)
				SELECT id, json_extract(msg, '$.text'), 'l' || replace(network, '-', '') || 'c' || hex(?)
				FROM messages WHERE network = ? AND channel = ? AND type IN (${searchableTypes})
					AND json_extract(msg, '$.text') IS NOT NULL`
			).run(to, network.uuid, from);
			this.stmt("UPDATE messages SET channel = ? WHERE network = ? AND channel = ?").run(
				to,
				network.uuid,
				from
			);
			this.stmt(
				"UPDATE OR IGNORE reactions SET channel = ? WHERE network = ? AND channel = ?"
			).run(to, network.uuid, from);
			this.stmt("DELETE FROM reactions WHERE network = ? AND channel = ?").run(
				network.uuid,
				from
			);
		});
	}

	private transaction(run: () => void) {
		this.database.exec("BEGIN");

		try {
			run();
		} catch (e) {
			this.database.exec("ROLLBACK");
			throw e;
		}

		this.database.exec("COMMIT");
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async getReactions(network: Network, channel: Channel, msgids: string[]) {
		const byTarget = new Map<string, Reaction[]>();

		if (!this.isEnabled || msgids.length === 0) {
			return byTarget;
		}

		// Deduped before chunking, not for speed alone: the caller does not dedupe,
		// and history merged from several sources (per-user sqlite, soju, halloy)
		// really does hold one msgid on two rows of the same channel. Two copies in
		// one batch are collapsed by `target IN (...)`, but two copies either side
		// of a batch boundary would fetch the same reactions twice and push them
		// into byTarget twice, which the client renders as a doubled count.
		const unique = [...new Set(msgids)];

		// Chunked because the caller hands over every msgid of a history load, and
		// that is bounded by maxHistory — 100000 when it is negative, which the
		// docs call "unlimited". node:sqlite refuses more than 32766 bind
		// parameters, and prepare() throwing here does not degrade to "no
		// reactions": the caller loads messages inside the same try, so the whole
		// channel would come up empty.
		for (let i = 0; i < unique.length; i += reactionBatchSize) {
			const batch = unique.slice(i, i + reactionBatchSize);

			// One statement per distinct batch size would blow the statement cache,
			// so this one is prepared directly rather than through stmt(). Capped
			// per message so rows stored before the cap cannot ship unbounded.
			const placeholders = new Array(batch.length).fill("?").join(",");
			const rows = this.database
				.prepare(
					`SELECT target, nick, reaction, time FROM (
						SELECT target, nick, reaction, time,
							ROW_NUMBER() OVER (PARTITION BY target ORDER BY time, nick, reaction) AS n
						FROM reactions
						WHERE network = ? AND channel = ? AND target IN (${placeholders})
					) WHERE n <= ?
					ORDER BY time ASC`
				)
				.all(
					network.uuid,
					channel.name.toLowerCase(),
					...batch,
					MAX_REACTIONS_PER_MESSAGE
				) as Reaction[];

			for (const row of rows) {
				const list = byTarget.get(row.target) ?? [];
				list.push(row);
				byTarget.set(row.target, list);
			}
		}

		return byTarget;
	}

	deleteMessages(req: DeletionRequest): number {
		let sql = "delete from messages where id in (select id from messages where\n";
		// We roughly get a timestamp from N days before.
		// We don't adjust for daylight savings time or other weird time jumps
		const millisecondsInDay = 24 * 60 * 60 * 1000;
		const deleteBefore = Date.now() - req.olderThanDays * millisecondsInDay;
		sql += "time <= ?\n";
		const params: (string | number)[] = [deleteBefore];

		if (req.messageTypes !== null) {
			const placeholder = new Array(req.messageTypes.length).fill("?").join(",");
			sql += `and type in (${placeholder})\n`;
			params.push(...req.messageTypes);
		}

		sql += "order by time asc\n";
		sql += "limit ?\n";
		// A caller asking for everything (limit < 0, which SQLite reads as no
		// limit) still gets it, but in passes: RETURNING hands back a row per
		// deleted message, and a whole-archive prune would otherwise build that
		// list in memory in one go.
		const batchLimit = req.limit < 0 ? unlimitedDeleteBatch : req.limit;
		params.push(batchLimit);
		sql += ") returning network, channel, msgid";

		// RETURNING rather than a follow-up SELECT: reactions are keyed by msgid
		// and nothing cascades to them, so the targets have to be known — and
		// re-running the same subquery afterwards would name a different set of
		// rows than the one that was actually deleted.
		const statement = this.database.prepare(sql);
		let total = 0;

		for (;;) {
			const deleted = statement.all(...params) as {
				network: string;
				channel: string;
				msgid: string | null;
			}[];

			this.deleteReactionsFor(deleted);
			total += deleted.length;

			if (req.limit >= 0 || deleted.length < batchLimit) {
				break;
			}
		}

		return total;
	}

	// Rows without a msgid can never have been a reaction target, so they are
	// dropped before anything is bound.
	private deleteReactionsFor(
		messages: {network: string; channel: string; msgid: string | null}[]
	) {
		const targets = messages.filter(
			(row): row is {network: string; channel: string; msgid: string} => row.msgid !== null
		);

		for (let i = 0; i < targets.length; i += reactionBatchSize) {
			const batch = targets.slice(i, i + reactionBatchSize);
			const tuples = new Array(batch.length).fill("(?, ?, ?)").join(", ");
			const params: string[] = [];

			for (const row of batch) {
				params.push(row.network, row.channel, row.msgid);
			}

			// Matched on the whole (network, channel, target) prefix of the key, and
			// only once no message still carries that msgid: msgids are not unique,
			// so the deleted row may have had a surviving copy.
			this.database
				.prepare(
					`DELETE FROM reactions WHERE (network, channel, target) IN (VALUES ${tuples})
					AND NOT EXISTS (
						SELECT 1 FROM messages m
						WHERE m.network = reactions.network
							AND m.channel = reactions.channel
							AND m.msgid = reactions.target
					)`
				)
				.run(...params);
		}
	}

	canProvideMessages() {
		return this.isEnabled;
	}
}

// TODO: type any
function parseSearchRowsToMessages(id: number, rows: SearchResultRow[]) {
	const messages: Msg[] = [];

	for (const row of rows) {
		const msg = JSON.parse(row.msg);
		msg.time = row.time;
		msg.type = row.type;
		msg.networkUuid = row.network;
		msg.channelName = row.channel;
		msg.id = id;
		// Lets the client ask for the surrounding context of this exact row later.
		msg.dbId = row.dbId;

		if (row.msgid) {
			msg.msgid = row.msgid;
		}

		messages.push(new Msg(msg));
		id += 1;
	}

	return messages;
}

export function necessaryMigrations(since: number): Migration[] {
	return migrations.filter((m) => m.version > since);
}

export function newRollbacks(since: number): Rollback[] {
	return rollbacks.filter((r) => r.version > since);
}

export default SqliteMessageStorage;
