// The MariaDB schema, shared by the server and the import/migration scripts so
// the two cannot drift. Imports nothing from the server: scripts/tsconfig.json
// includes this one file and would otherwise pull in the whole server.
import crypto from "node:crypto";
import type {Connection, PoolConnection} from "mariadb";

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
const upgradeToV2 = [
	`ALTER TABLE messages
		MODIFY user VARCHAR(191) ${ID} NOT NULL,
		MODIFY network CHAR(36) ${ID} NOT NULL,
		MODIFY channel VARCHAR(191) ${ID} NOT NULL,
		MODIFY msgid VARCHAR(191) ${ID} NULL,
		ALGORITHM=COPY`,
	`ALTER TABLE reactions
		MODIFY user VARCHAR(191) ${ID} NOT NULL,
		MODIFY network CHAR(36) ${ID} NOT NULL,
		MODIFY channel VARCHAR(191) ${ID} NOT NULL,
		MODIFY target VARCHAR(128) ${ID} NOT NULL,
		MODIFY nick VARCHAR(64) ${ID} NOT NULL,
		MODIFY reaction VARCHAR(32) ${ID} NOT NULL`,
];

export const ADD_FULLTEXT = "ALTER TABLE messages ADD FULLTEXT KEY text_ft (text)";

type Conn = Connection | PoolConnection;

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

// Creates the tables, or brings an existing version 1 schema up to date. The
// upgrade rebuilds `messages`, which takes a while on a large table; writes
// wait for it rather than fail.
export async function ensureSchema(
	conn: Conn,
	opts: {fullText: boolean; log: (line: string) => void}
) {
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

	const collation = (await conn.query(
		"SELECT collation_name AS c FROM information_schema.columns " +
			"WHERE table_schema = DATABASE() AND table_name = 'messages' AND column_name = 'channel'"
	)) as {c: string}[];

	if (collation[0]?.c !== "utf8mb4_nopad_bin") {
		opts.log(
			"mariadb: upgrading the message tables to schema version 2 " +
				"(exact channel and nick matching). This rebuilds the messages table and may take a while."
		);

		for (const stmt of upgradeToV2) {
			await conn.query(stmt);
		}

		opts.log("mariadb: schema upgrade finished");
	}

	await conn.query(
		"INSERT INTO options (name, value) VALUES ('schema_version', ?) " +
			"ON DUPLICATE KEY UPDATE value = VALUES(value)",
		[String(currentSchemaVersion)]
	);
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
