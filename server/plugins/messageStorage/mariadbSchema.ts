// The MariaDB schema, shared by the server and the import/migration scripts so
// the two cannot drift. Imports nothing from the server: scripts/tsconfig.json
// includes this one file and would otherwise pull in the whole server.
import crypto from "node:crypto";
import mariadb, {type Connection, type ConnectionConfig, type PoolConnection} from "mariadb";

export const currentSchemaVersion = 2;

// Identity columns compare byte for byte, the way the JS that decides channel
// and user identity does. utf8mb4_unicode_ci would make '#café', '#cafe' and
// '#cafe ' one channel; utf8mb4_bin still ignores trailing spaces (PAD SPACE).
const ID = "COLLATE utf8mb4_nopad_bin";

export const CHANNEL_MAX_CHARS = 191;
export const MSGID_MAX_CHARS = 191;
export const NICK_MAX_CHARS = 64;
export const USER_MAX_CHARS = 191;

const optionsTable = `CREATE TABLE IF NOT EXISTS options (
	name VARCHAR(191) NOT NULL PRIMARY KEY,
	value TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

// `text` duplicates the plain text out of the JSON blob because InnoDB cannot
// FULLTEXT-index a generated column; it keeps a folding collation for search.
export function messagesTable(withFullText: boolean) {
	return `CREATE TABLE IF NOT EXISTS messages (
	id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
	user VARCHAR(191) ${ID} NOT NULL,
	network CHAR(36) ${ID} NOT NULL,
	channel VARCHAR(191) ${ID} NOT NULL,
	time BIGINT NOT NULL,
	type VARCHAR(32) NOT NULL,
	msg LONGTEXT NOT NULL,
	msgid VARCHAR(191) ${ID} NULL,
	text MEDIUMTEXT NULL,
	KEY user_network_channel_time (user, network, channel, time),
	KEY user_time (user, time),
	KEY user_type (user, type),
	KEY user_msgid (user, msgid)${withFullText ? ",\n\tFULLTEXT KEY text_ft (text)" : ""}
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
}

// The primary key is 642 characters, 2568 bytes: inside InnoDB's 3072-byte cap.
const reactionsTable = `CREATE TABLE IF NOT EXISTS reactions (
	user VARCHAR(191) ${ID} NOT NULL,
	network CHAR(36) ${ID} NOT NULL,
	channel VARCHAR(191) ${ID} NOT NULL,
	target VARCHAR(128) ${ID} NOT NULL,
	nick VARCHAR(64) ${ID} NOT NULL,
	reaction VARCHAR(32) ${ID} NOT NULL,
	time BIGINT NOT NULL,
	PRIMARY KEY (user, network, channel, target, nick, reaction),
	KEY user_network_channel_target (user, network, channel, target)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

// Version 1 used the table collation (utf8mb4_unicode_ci) for every identity
// column and narrower reactions columns. Both changes only make keys more
// distinct and columns wider, so no row can collide or be truncated.
//
// COPY, not the default in-place rebuild: on MariaDB 11.8 an in-place rebuild
// of a table with a FULLTEXT index, followed by a DELETE before any MATCH, leaves
// every row inserted afterwards invisible to MATCH.
//
// Each table is checked column by column, so an upgrade stopped between the two
// ALTERs is finished on the next run.
const upgradeToV2: {table: string; columns: [string, number][]; sql: string}[] = [
	{
		table: "messages",
		columns: [
			["user", 191],
			["network", 36],
			["channel", 191],
			["msgid", 191],
		],
		sql: `ALTER TABLE messages
		MODIFY user VARCHAR(191) ${ID} NOT NULL,
		MODIFY network CHAR(36) ${ID} NOT NULL,
		MODIFY channel VARCHAR(191) ${ID} NOT NULL,
		MODIFY msgid VARCHAR(191) ${ID} NULL,
		ALGORITHM=COPY`,
	},
	{
		table: "reactions",
		columns: [
			["user", 191],
			["network", 36],
			["channel", 191],
			["target", 128],
			["nick", 64],
			["reaction", 32],
		],
		sql: `ALTER TABLE reactions
		MODIFY user VARCHAR(191) ${ID} NOT NULL,
		MODIFY network CHAR(36) ${ID} NOT NULL,
		MODIFY channel VARCHAR(191) ${ID} NOT NULL,
		MODIFY target VARCHAR(128) ${ID} NOT NULL,
		MODIFY nick VARCHAR(64) ${ID} NOT NULL,
		MODIFY reaction VARCHAR(32) ${ID} NOT NULL`,
	},
];

// The upgrade copies the whole table, during which writes wait. Past this many
// rows boot leaves it to `thelounge storage upgrade` in a maintenance window.
export const AUTO_UPGRADE_MAX_ROWS = 1000000;

export const UPGRADE_PENDING_NOTICE =
	"mariadb: the message tables are too large to upgrade to schema version 2 while " +
	"The Lounge may be running. Message storage keeps working on the old layout. To upgrade, " +
	"stop The Lounge in a maintenance window and run `thelounge storage upgrade`.";

export const ADD_FULLTEXT = "ALTER TABLE messages ADD FULLTEXT KEY text_ft (text)";

type Conn = Connection | PoolConnection;

// One direct connection first: a pool reports a wrong password, port or host
// alike as an acquire timeout, and only after it expires.
export async function checkConnection(cfg: ConnectionConfig) {
	try {
		const conn = await mariadb.createConnection({...cfg, connectTimeout: 10000});
		await conn.end();
	} catch (e: any) {
		throw new Error(
			`cannot connect to MariaDB at ${String(cfg.host)}:${cfg.port ?? 3306} as ` +
				`${String(cfg.user)}: ${
					[e?.code, e?.sqlMessage || e?.message].filter(Boolean).join(": ") || String(e)
				}`
		);
	}
}

export async function readSchemaVersion(conn: Conn): Promise<number | null> {
	const rows = (await conn.query("SELECT value FROM options WHERE name = 'schema_version'")) as {
		value: string;
	}[];

	return rows.length ? Number(rows[0].value) : null;
}

export async function hasFullText(conn: Conn): Promise<boolean> {
	const rows = (await conn.query(
		"SELECT COUNT(*) c FROM information_schema.statistics " +
			"WHERE table_schema = DATABASE() AND table_name = 'messages' AND index_type = 'FULLTEXT'"
	)) as {c: number}[];

	return Number(rows[0].c) > 0;
}

async function pendingUpgrades(conn: Conn) {
	const rows = (await conn.query(
		"SELECT table_name AS t, column_name AS c, collation_name AS coll, " +
			"character_maximum_length AS len FROM information_schema.columns " +
			"WHERE table_schema = DATABASE() AND table_name IN ('messages', 'reactions')"
	)) as {t: string; c: string; coll: string | null; len: number | bigint}[];

	return upgradeToV2.filter((step) =>
		step.columns.some(([column, len]) => {
			const found = rows.find((r) => r.t === step.table && r.c === column);
			return found?.coll !== "utf8mb4_nopad_bin" || Number(found.len) < len;
		})
	);
}

async function estimatedRows(conn: Conn, table: string) {
	const rows = (await conn.query(
		"SELECT table_rows AS n FROM information_schema.tables " +
			"WHERE table_schema = DATABASE() AND table_name = ?",
		[table]
	)) as {n: number | bigint | null}[];

	return Number(rows[0]?.n ?? 0);
}

// Creates the tables, or brings an existing version 1 schema up to date. Steps
// on a table of autoUpgradeMaxRows or more are skipped; the result says so, and
// the code keeps working on the version 1 layout meanwhile.
export async function ensureSchema(
	conn: Conn,
	opts: {fullText: boolean; log: (line: string) => void; autoUpgradeMaxRows?: number}
): Promise<{upgradePending: boolean}> {
	await conn.query(optionsTable);

	const version = await readSchemaVersion(conn);

	if (version !== null && version > currentSchemaVersion) {
		throw new Error(
			`the database schema is version ${version}, newer than this code understands ` +
				`(${currentSchemaVersion}). Is The Lounge out of date?`
		);
	}

	await conn.query(messagesTable(opts.fullText));
	await conn.query(reactionsTable);

	let upgradePending = false;

	for (const step of await pendingUpgrades(conn)) {
		const rows = await estimatedRows(conn, step.table);

		if (opts.autoUpgradeMaxRows !== undefined && rows >= opts.autoUpgradeMaxRows) {
			upgradePending = true;
			continue;
		}

		opts.log(
			`mariadb: upgrading the ${step.table} table (about ${rows} rows) to schema version 2 ` +
				"(exact channel and nick matching). This rebuilds the table and may take a while."
		);
		const started = Date.now();
		await conn.query(step.sql);
		opts.log(
			`mariadb: ${step.table} upgraded in ${((Date.now() - started) / 1000).toFixed(1)}s`
		);
	}

	if (upgradePending) {
		return {upgradePending};
	}

	await conn.query(
		"INSERT INTO options (name, value) VALUES ('schema_version', ?) " +
			"ON DUPLICATE KEY UPDATE value = VALUES(value)",
		[String(currentSchemaVersion)]
	);

	return {upgradePending};
}

// For tools that run beside a live server, whose writes the full-table copy
// would hold up: a large store is left to `thelounge storage upgrade`.
export async function ensureSchemaBesideServer(
	conn: Conn,
	opts: {fullText: boolean; log: (line: string) => void}
) {
	const {upgradePending} = await ensureSchema(conn, {
		...opts,
		autoUpgradeMaxRows: AUTO_UPGRADE_MAX_ROWS,
	});

	if (upgradePending) {
		opts.log(UPGRADE_PENDING_NOTICE);
	}
}

// The stored channel key: lowercased like the sqlite store, and kept within
// the column. Truncating would merge two long channels; a digest keeps them
// apart and still storable.
export function channelKey(name: string): string {
	const lower = name.toLowerCase();
	const chars = [...lower];

	if (chars.length <= CHANNEL_MAX_CHARS) {
		return lower;
	}

	const digest = crypto.createHash("sha256").update(lower).digest("hex").slice(0, 16);
	return chars.slice(0, CHANNEL_MAX_CHARS - 17).join("") + "@" + digest;
}

// VARCHAR counts codepoints; String#length counts UTF-16 units.
export function fitsChars(value: string, max: number) {
	return [...value].length <= max;
}
