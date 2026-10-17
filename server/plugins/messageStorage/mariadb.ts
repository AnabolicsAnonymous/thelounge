import type {Pool} from "mariadb";

import log from "../../log";
import Config from "../../config";
import Msg, {Message} from "../../models/msg";
import Chan, {Channel} from "../../models/chan";
import type {SearchableMessageStorage, DeletionRequest, MessageAnchor} from "./types";
import type {Reaction} from "../../../shared/types/reaction";
import Network from "../../models/network";
import {SearchQuery, SearchResponse} from "../../../shared/types/storage";
import {acquirePool, releasePool, setupOnce} from "./mariadbPool";

export const currentSchemaVersion = 1;

// Unlike the sqlite backend, which gets a database file per user, every user
// shares one MariaDB schema. That is why `user` is part of the primary access
// path and of every index.
//
// `msg` keeps the same JSON blob sqlite stores, so the two backends stay
// interchangeable. `text` duplicates the plain text out of that blob purely so
// InnoDB has a real column to build a FULLTEXT index on — generated columns
// cannot be FULLTEXT indexed, and the text is already in hand at insert time.
const schema = [
	`CREATE TABLE IF NOT EXISTS options (
		name VARCHAR(191) NOT NULL PRIMARY KEY,
		value TEXT NOT NULL
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

	`CREATE TABLE IF NOT EXISTS messages (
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
		KEY user_msgid (user, msgid),
		FULLTEXT KEY text_ft (text)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

	// Reactions arrive as separate TAGMSGs well after the message they point at,
	// so they live beside the messages rather than inside the stored blob. The
	// primary key makes reacting twice with the same emoji idempotent.
	// utf8mb4_bin so 👍 and 👎 are distinct keys rather than collation-equal.
	// Column widths are sized to the whole primary key, not to habit: InnoDB caps
	// an index at 3072 bytes and utf8mb4 costs 4 per character, so the 191-wide
	// columns used elsewhere would total 3328 and the table would fail to create.
	// These bounds are all comfortably above what IRC actually permits — 50 for a
	// channel name, 32 for a nick, 22 for an UnrealIRCd msgid.
	`CREATE TABLE IF NOT EXISTS reactions (
		user VARCHAR(64) NOT NULL,
		network CHAR(36) NOT NULL,
		channel VARCHAR(128) NOT NULL,
		target VARCHAR(128) NOT NULL,
		nick VARCHAR(64) NOT NULL,
		reaction VARCHAR(32) COLLATE utf8mb4_bin NOT NULL,
		time BIGINT NOT NULL,
		PRIMARY KEY (user, network, channel, target, nick, reaction),
		KEY user_network_channel_target (user, network, channel, target)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// InnoDB refuses to tokenise anything shorter than innodb_ft_min_token_size
// (3 by default). Raising it is a server-level change requiring a restart, which
// is not acceptable on a shared instance, so short searches take the LIKE path
// instead. That path is bounded by the same network/channel filters, so it stays
// cheap in the cases where it is actually used.
const MIN_FULLTEXT_TOKEN = 3;

// Width of the msgid column. Kept next to the schema it mirrors: an over-long
// value has to be caught before it reaches the INSERT, see index().
const MSGID_MAX_CHARS = 191;

// Upper bound on how long a single search statement may hold a pooled
// connection. A pathological search used to run to completion — minutes —
// long after the client had discarded the response, and because the pool is
// shared, live index() inserts queued behind it. That is why a slow search made
// the whole app feel dead rather than just the search window.
const SEARCH_TIMEOUT_SECONDS = 15;

// A context window is three index lookups against a range the caller has
// already narrowed to one channel, so it should be milliseconds. Anything that
// takes ten seconds is a plan gone wrong or a server under load, and failing is
// better than holding a pooled connection: the browser sits on a spinner for as
// long as this runs, and the pool's acquireTimeout is two minutes.
const CONTEXT_TIMEOUT_SECONDS = 10;

// MariaDB's per-statement variant of max_statement_time. It is part of the
// statement itself, so it needs no session state and cannot leak onto the next
// query that borrows the same pooled connection.
const statementTimeout = (seconds: number) => `SET STATEMENT max_statement_time=${seconds} FOR `;
const STATEMENT_TIMEOUT_PREFIX = statementTimeout(SEARCH_TIMEOUT_SECONDS);
const CONTEXT_TIMEOUT_PREFIX = statementTimeout(CONTEXT_TIMEOUT_SECONDS);

// ER_STATEMENT_TIMEOUT. The statement was killed by the server; whatever it had
// found is gone, but "we gave up" and "there is nothing" are different answers.
const ER_STATEMENT_TIMEOUT = 1969;

// ER_FT_MATCHING_KEY_NOT_FOUND. InnoDB cannot evaluate MATCH without a FULLTEXT
// index to drive it, so a dropped or never-built text_ft fails the statement
// outright rather than falling back to a scan.
const ER_FT_MATCHING_KEY_NOT_FOUND = 1191;

// `id` is aliased to dbId so it does not collide with the per-session display id
// that gets assigned to the resulting Msg objects.
const SEARCH_COLUMNS = "id AS dbId, msg, type, time, network, channel, msgid";

// Not just 'message': /me is an `action` and the sqlite, soju and halloy
// importers disagree about whether a plain line is a `message` or a `notice`, so
// restricting to one type made the same line findable or not depending purely on
// which importer wrote it.
const SEARCHABLE_TYPES = "type IN ('message', 'action', 'notice')";

// Keyset cursor: everything strictly older than (time, id). Written as a plain
// range on `time` plus a tie-break rather than the row constructor
// `(time, id) < (?, ?)`, because only the former is guaranteed to narrow the
// index range on every MariaDB version — the row-constructor form is optimised
// into a range on some and left as a post-filter on others, and when it is left
// as a filter, paging back through a long history re-walks everything it has
// already returned. The OR is evaluated against index columns either way, so
// the redundant-looking form costs nothing. Binds (time, time, id).
const KEYSET_BEFORE = "time <= ? AND (time < ? OR id < ?)";

// LIMIT cannot be omitted or made negative, so this stands in for the retention
// cleaner's "unlimited" request.
const UNLIMITED_DELETE_LIMIT = 100000000;

// How recent a reaction has to be to be exempt from the orphan sweep. See
// deleteOrphanedReactions().
const REACTION_ORPHAN_GRACE_MS = 60 * 1000;

type StoredMessageRow = {
	// Only selected where the caller needs to be able to point back at the row.
	id?: number;
	msg: string;
	type: string;
	time: number;
	msgid: string | null;
	network?: string;
	channel?: string;
};

type SearchResultRow = StoredMessageRow & {
	dbId: number;
	network: string;
	channel: string;
};

class MariaDbMessageStorage implements SearchableMessageStorage {
	isEnabled: boolean;
	userName: string;
	private pool?: Pool;
	private ready: Promise<void>;
	// Idempotency for close() has to be tracked separately from isEnabled: enable()
	// leaves isEnabled false when setup() fails, and a pool whose getConnection()
	// succeeded but whose DDL then failed still has live sockets to release.
	private closed: boolean;

	constructor(userName: string) {
		this.userName = userName;
		this.isEnabled = false;
		this.closed = false;
		this.ready = Promise.resolve();
	}

	// Deliberately synchronous, matching the MessageStorage contract: Client
	// constructs storages inline. The connection is established in the
	// background and every operation waits on `ready` before touching the pool.
	enable() {
		this.pool = acquirePool();

		this.ready = setupOnce(() => this.setup()).catch((e) => {
			this.isEnabled = false;
			log.error(
				`mariadb: failed to initialise message storage for ${this.userName}: ${String(e)}`
			);
			// Swallowed on purpose: a database that is down must not take the whole
			// server with it. Operations below no-op while isEnabled is false.
		});

		this.isEnabled = true;
	}

	// Runs once per process, not once per user: the schema and the schema_version
	// row are global. See setupOnce().
	private async setup() {
		const conn = await this.pool!.getConnection();

		try {
			for (const stmt of schema) {
				await conn.query(stmt);
			}

			await conn.query(
				"INSERT INTO options (name, value) VALUES ('schema_version', ?) " +
					"ON DUPLICATE KEY UPDATE value = VALUES(value)",
				[String(currentSchemaVersion)]
			);

			// CREATE TABLE IF NOT EXISTS says nothing about a table that already
			// exists without the index — which is exactly what a store restored from
			// a dump, or migrated before text_ft was added, looks like. Unscoped
			// search then fails with 1191 on every query. This is only ever a
			// warning: the ALTER rebuilds the whole table, which on 19.8M rows is a
			// multi-hour DDL, and running it from boot behind a 120s acquireTimeout
			// would take the server down instead of degrading one feature.
			const ft = (await conn.query(
				"SELECT 1 AS present FROM information_schema.statistics " +
					"WHERE table_schema = DATABASE() AND table_name = 'messages' " +
					"AND index_type = 'FULLTEXT' LIMIT 1"
			)) as {present: number}[];

			if (ft.length === 0) {
				log.warn(
					"mariadb: the `messages` table has no FULLTEXT index. Channel-scoped " +
						"search still works, but searching a whole network will fall back to a " +
						"table scan. Recover with, in a maintenance window: " +
						"ALTER TABLE messages ADD FULLTEXT KEY text_ft (text);"
				);
			}
		} finally {
			await conn.release();
		}

		log.info("mariadb: message storage ready");
	}

	async close() {
		if (this.closed) {
			return;
		}

		this.closed = true;
		this.isEnabled = false;

		// Let an in-flight setup settle so we don't tear the pool out from under it.
		await this.ready.catch(() => undefined);

		try {
			// Reference counted: this only ends the pool when the last user's storage
			// has closed.
			await releasePool();
		} catch (e) {
			log.warn(`mariadb: failed to release the connection pool: ${String(e)}`);
		}

		// This means "no NEW operations", not "the pool is gone": the pool itself is
		// reference counted and may still be serving other users. An operation that
		// already started captured the pool into a local and finishes on the one it
		// started with, so clearing this field cannot pull it out mid-statement.
		this.pool = undefined;
	}

	async index(network: Network, channel: Chan, msg: Msg) {
		if (!this.isEnabled) {
			return;
		}

		await this.ready;

		if (!this.isEnabled || !this.pool) {
			return;
		}

		const clonedMsg = Object.keys(msg).reduce((newMsg, prop) => {
			// Mirrors the sqlite backend: these live in their own columns, and
			// previews are transient, so they are not part of the stored blob.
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

		// msgid is VARCHAR(191), and under the default STRICT_TRANS_TABLES an
		// over-long value is ER_DATA_TOO_LONG, not a truncation. chan.ts swallows
		// that rejection, so the message rendered live and was then absent from
		// history for ever. Dropping the msgid costs this one line its reactions and
		// its CHATHISTORY anchor; dropping the row costs the line itself. Counted in
		// codepoints because that is what VARCHAR counts, whereas String#length
		// counts UTF-16 units and would over-report any astral character.
		let msgid = msg.msgid ?? null;

		if (msgid !== null && [...msgid].length > MSGID_MAX_CHARS) {
			log.warn(
				`mariadb: dropping an over-long msgid on a message in ${channel.name}; the message itself is stored`
			);
			msgid = null;
		}

		await this.pool.query(
			"INSERT INTO messages(user, network, channel, time, type, msg, msgid, text) " +
				"VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
			[
				this.userName,
				network.uuid,
				channel.name.toLowerCase(),
				msg.time.getTime(),
				msg.type,
				JSON.stringify(clonedMsg),
				msgid,
				msg.text ?? null,
			]
		);
	}

	async deleteChannel(network: Network, channel: Channel) {
		if (!this.isEnabled) {
			return;
		}

		await this.ready;

		// Captured once: close() clears this.pool, and the await below is a point
		// where that can happen between the two statements.
		const pool = this.pool;

		if (!this.isEnabled || !pool) {
			return;
		}

		await pool.query("DELETE FROM messages WHERE user = ? AND network = ? AND channel = ?", [
			this.userName,
			network.uuid,
			channel.name.toLowerCase(),
		]);

		// Reactions live in their own table keyed by the msgid they point at, so
		// clearing a channel's history used to leave every one of its reactions
		// behind permanently — nothing else ever removed them, and they would be
		// re-attached to any message that later reused the same msgid.
		await pool.query("DELETE FROM reactions WHERE user = ? AND network = ? AND channel = ?", [
			this.userName,
			network.uuid,
			channel.name.toLowerCase(),
		]);
	}

	async getMessages(
		network: Network,
		channel: Channel,
		nextID: () => number
	): Promise<Message[]> {
		if (!this.isEnabled || Config.values.maxHistory === 0) {
			return [];
		}

		await this.ready;

		if (!this.isEnabled || !this.pool) {
			return [];
		}

		const limit = Config.values.maxHistory < 0 ? 100000 : Config.values.maxHistory;

		// `id` is selected so every loaded message carries a dbId: without it the
		// client has no stable handle to ask for a message's context later.
		const rows = (await this.pool.query(
			"SELECT id, msg, type, time, msgid FROM messages " +
				"WHERE user = ? AND network = ? AND channel = ? " +
				"ORDER BY time DESC, id DESC LIMIT ?",
			[this.userName, network.uuid, channel.name.toLowerCase(), limit]
		)) as StoredMessageRow[];

		return rows.reverse().map((row) => rowToMessage(row, nextID()));
	}

	// See the sqlite implementation: returns the anchor message with `before`
	// messages of lead-in and `after` messages of follow-on, oldest first.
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

		await this.ready;

		// Captured once: close() clears this.pool, and the three statements below
		// are separated by awaits it could land in.
		const pool = this.pool;

		if (!this.isEnabled || !pool) {
			return [];
		}

		const chanName = channel.name.toLowerCase();
		const anchorColumn = "id" in target ? "id" : "msgid";
		const anchorValue = "id" in target ? target.id : target.msgid;

		const anchorRows = (await pool.query(
			CONTEXT_TIMEOUT_PREFIX +
				"SELECT id, time FROM messages " +
				`WHERE user = ? AND network = ? AND channel = ? AND ${anchorColumn} = ? LIMIT 1`,
			[this.userName, network.uuid, chanName, anchorValue]
		)) as {id: number; time: number}[];

		const anchor = anchorRows[0];

		if (!anchor) {
			// Loud on purpose: "the row is not there" and "the row is there but
			// the channel/user/network filter does not match it" are the same empty
			// answer to the caller, and the second is a bug that is otherwise
			// invisible — the user just sees an empty jump.
			log.debug(
				`mariadb: no message matching ${anchorColumn}=${String(
					anchorValue
				)} in ${chanName} for ${this.userName}`
			);
			return [];
		}

		// A plain range on `time` plus a tie-break, for the reason given at
		// KEYSET_BEFORE: this form narrows user_network_channel_time on every
		// MariaDB version, where the row-constructor form is only sometimes
		// optimised into a range and otherwise scans the whole channel per jump.
		const backwards = (await pool.query(
			CONTEXT_TIMEOUT_PREFIX +
				"SELECT id, msg, type, time, msgid FROM messages " +
				"WHERE user = ? AND network = ? AND channel = ? " +
				"AND time <= ? AND (time < ? OR id <= ?) " +
				"ORDER BY time DESC, id DESC LIMIT ?",
			[this.userName, network.uuid, chanName, anchor.time, anchor.time, anchor.id, before + 1]
		)) as StoredMessageRow[];

		// `id` again: the client locates the anchor inside this window by dbId, and
		// pages further out from the dbIds at its edges.
		//
		// LIMIT 0 is a legal statement that returns nothing, but there is no reason
		// to make the server parse and plan it: "show older" asks for after = 0 on
		// every click.
		const forwards =
			after === 0
				? []
				: ((await pool.query(
						CONTEXT_TIMEOUT_PREFIX +
							"SELECT id, msg, type, time, msgid FROM messages " +
							"WHERE user = ? AND network = ? AND channel = ? " +
							"AND time >= ? AND (time > ? OR id > ?) " +
							"ORDER BY time ASC, id ASC LIMIT ?",
						[
							this.userName,
							network.uuid,
							chanName,
							anchor.time,
							anchor.time,
							anchor.id,
							after,
						]
				  )) as StoredMessageRow[]);

		return backwards
			.reverse()
			.concat(forwards)
			.map((row) => rowToMessage(row, nextID()));
	}

	// The one rule this method exists to enforce: a channel-scoped search must not
	// contain the word MATCH.
	//
	// InnoDB cannot evaluate MATCH without the FULLTEXT index driving the access
	// path — no hint or optimizer_switch changes that, it raises 1191 instead. So
	// the moment MATCH appears, the engine materialises the entire global doclist
	// for the term across all 19.8M rows and every user, network and channel, does
	// a clustered-index PK lookup per hit purely to evaluate the other predicates,
	// throws ~99% of them away, and filesorts the survivors for ORDER BY time DESC.
	// The cost is O(global matches) with no early exit, so it is the same whether
	// the LIMIT is 100 or 1.
	//
	// KEY user_network_channel_time is physically (user, network, channel, time,
	// id), because InnoDB appends the clustered PK to every secondary index. An
	// equality on the first three columns plus ORDER BY time DESC, id DESC is
	// therefore a backward index range scan: no filesort, and it stops the instant
	// it has LIMIT rows. LIKE is evaluated per row along the way, on a range that
	// is already only this channel. The UI only ever issues scoped searches, so
	// this path carries essentially all real traffic.
	async search(query: SearchQuery): Promise<SearchResponse> {
		if (!this.isEnabled) {
			throw new Error(
				"search called but mariadb provider not enabled. This is a programming error"
			);
		}

		await this.ready;

		// Captured once: close() clears this.pool, and the LIKE fallback below runs
		// a second statement after the fulltext attempt has already awaited.
		const pool = this.pool;

		if (!this.isEnabled || !pool) {
			return {...query, results: [], pageSize: 0};
		}

		const maxResults = 100;
		const scoped = Boolean(query.networkUuid && query.channelName);

		let out: {rows: SearchResultRow[]; partial: boolean} | undefined;

		if (scoped) {
			const scan = this.buildScopedSearch(query, maxResults);
			out = await this.runSearch(pool, scan.sql, scan.params);

			// The scan and FULLTEXT fail on opposite inputs, so they cover each
			// other. Walking the channel backwards is quick for a term that occurs
			// often, because it stops as soon as it has a page — but for a term that
			// occurs rarely, or not at all, it reads the whole channel and hits the
			// statement timeout. That is precisely when MATCH is cheap: a rare term
			// has a short doclist. So a timeout is worth one retry, and only a
			// timeout — an ordinary empty result means the term really is not there.
			if (out.partial && useFullText(query.searchTerm)) {
				out = (await this.tryFullText(pool, query, maxResults)) ?? out;
			}
		} else {
			// Whole-network (or whole-account) search has no index range to walk, so
			// here FULLTEXT is the cheaper option outright — but only if the term
			// survives InnoDB's tokenizer.
			if (useFullText(query.searchTerm)) {
				out = await this.tryFullText(pool, query, maxResults);
			}

			if (!out) {
				const like = this.buildBroadSearch(query, maxResults, "like");
				out = await this.runSearch(pool, like.sql, like.params);
			}
		}

		return {
			...query,
			results: parseSearchRowsToMessages(query.offset, out.rows).reverse(),
			// The client cannot infer this from the accumulated result count, because
			// a page that returns nothing leaves that count unchanged.
			pageSize: out.rows.length,
			partial: out.partial,
		};
	}

	// Returns undefined rather than throwing when the FULLTEXT index is simply not
	// there, so the caller can fall back instead of blanking the search window out
	// with no explanation — which is what a missing text_ft used to do.
	private async tryFullText(pool: Pool, query: SearchQuery, maxResults: number) {
		const ft = this.buildBroadSearch(query, maxResults, "fulltext");

		try {
			return await this.runSearch(pool, ft.sql, ft.params);
		} catch (e) {
			if (!isSqlErrno(e, ER_FT_MATCHING_KEY_NOT_FOUND)) {
				throw e;
			}

			log.warn(
				`mariadb: full-text search is unavailable, falling back to a scan: ${String(e)}`
			);

			return undefined;
		}
	}

	private buildScopedSearch(query: SearchQuery, maxResults: number) {
		// Predicates are written in index order so the whole WHERE collapses into
		// one range on user_network_channel_time.
		let sql =
			`SELECT ${SEARCH_COLUMNS} FROM messages FORCE INDEX (user_network_channel_time) ` +
			"WHERE user = ? AND network = ? AND channel = ?";
		const params: (string | number)[] = [
			this.userName,
			query.networkUuid,
			query.channelName.toLowerCase(),
		];

		if (query.before) {
			sql += ` AND ${KEYSET_BEFORE}`;
			params.push(query.before.time, query.before.time, query.before.id);
		}

		sql += ` AND ${SEARCHABLE_TYPES} AND text LIKE ? ESCAPE '@'`;
		params.push(likePattern(query.searchTerm));

		sql += " ORDER BY time DESC, id DESC LIMIT ?";
		params.push(maxResults);

		return {sql: STATEMENT_TIMEOUT_PREFIX + sql, params};
	}

	// Serves whole-network and whole-account search, and doubles as the fallback
	// when the scoped index scan times out — hence the optional channel clause.
	private buildBroadSearch(query: SearchQuery, maxResults: number, mode: "fulltext" | "like") {
		// No FORCE INDEX on the fulltext branch: naming another index there is what
		// makes MATCH unusable in the first place.
		let sql =
			`SELECT ${SEARCH_COLUMNS} FROM messages` +
			(mode === "like" ? " FORCE INDEX (user_time)" : "") +
			" WHERE user = ?";
		const params: (string | number)[] = [this.userName];

		if (mode === "fulltext") {
			// Boolean mode as a single quoted phrase: it keeps the user's input from
			// being read as operators while still matching the whole phrase.
			sql += " AND MATCH(text) AGAINST (? IN BOOLEAN MODE)";
			params.push(`"${query.searchTerm.replace(/"/g, " ")}"`);
		} else {
			sql += " AND text LIKE ? ESCAPE '@'";
			params.push(likePattern(query.searchTerm));
		}

		if (query.networkUuid) {
			sql += " AND network = ?";
			params.push(query.networkUuid);
		}

		if (query.channelName) {
			sql += " AND channel = ?";
			params.push(query.channelName.toLowerCase());
		}

		if (query.before) {
			sql += ` AND ${KEYSET_BEFORE}`;
			params.push(query.before.time, query.before.time, query.before.id);
		}

		sql += ` AND ${SEARCHABLE_TYPES} ORDER BY time DESC, id DESC LIMIT ?`;
		params.push(maxResults);

		return {sql: STATEMENT_TIMEOUT_PREFIX + sql, params};
	}

	// Takes the pool the caller captured rather than re-reading this.pool, so a
	// close() between the fulltext attempt and the LIKE fallback cannot strand it.
	private async runSearch(
		pool: Pool,
		sql: string,
		params: (string | number)[]
	): Promise<{rows: SearchResultRow[]; partial: boolean}> {
		try {
			return {
				rows: (await pool.query(sql, params)) as SearchResultRow[],
				partial: false,
			};
		} catch (e) {
			if (!isSqlErrno(e, ER_STATEMENT_TIMEOUT)) {
				throw e;
			}

			// Reported rather than thrown: the caller gets an honest "this is not the
			// whole answer" it can show, instead of an error that looks like the
			// search broke, and the connection is already back in the pool.
			log.warn(
				`mariadb: search exceeded ${SEARCH_TIMEOUT_SECONDS}s and was cancelled, returning a partial result`
			);

			return {rows: [], partial: true};
		}
	}

	async addReaction(network: Network, channel: Channel, reaction: Reaction) {
		if (!this.isEnabled) {
			return;
		}

		await this.ready;

		if (!this.isEnabled || !this.pool) {
			return;
		}

		// ON DUPLICATE KEY UPDATE rather than INSERT IGNORE: both make reacting twice
		// with the same emoji idempotent, but IGNORE also downgrades a length
		// violation to a warning, so an over-long `target` was truncated into
		// VARCHAR(128) and written as a row that pointed at no message and that
		// removeReaction could then never match — corrupt and unremovable. The
		// inbound path is length-checked in tagmsg.ts now; this is the defence in
		// depth that makes a bad value loud rather than permanent.
		await this.pool.query(
			"INSERT INTO reactions (user, network, channel, target, nick, reaction, time) " +
				"VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE time = time",
			[
				this.userName,
				network.uuid,
				channel.name.toLowerCase(),
				reaction.target,
				reaction.nick,
				reaction.reaction,
				reaction.time,
			]
		);
	}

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

		await this.ready;

		if (!this.isEnabled || !this.pool) {
			return;
		}

		await this.pool.query(
			"DELETE FROM reactions WHERE user = ? AND network = ? AND channel = ? " +
				"AND target = ? AND nick = ? AND reaction = ?",
			[this.userName, network.uuid, channel.name.toLowerCase(), target, nick, reaction]
		);
	}

	async getReactions(network: Network, channel: Channel, msgids: string[]) {
		const byTarget = new Map<string, Reaction[]>();

		if (!this.isEnabled || msgids.length === 0) {
			return byTarget;
		}

		await this.ready;

		if (!this.isEnabled || !this.pool) {
			return byTarget;
		}

		const rows = (await this.pool.query(
			"SELECT target, nick, reaction, time FROM reactions " +
				"WHERE user = ? AND network = ? AND channel = ? AND target IN (?) " +
				"ORDER BY time ASC",
			[this.userName, network.uuid, channel.name.toLowerCase(), msgids]
		)) as Reaction[];

		for (const row of rows) {
			const list = byTarget.get(row.target) ?? [];
			list.push(row);
			byTarget.set(row.target, list);
		}

		return byTarget;
	}

	async deleteMessages(req: DeletionRequest): Promise<number> {
		if (!this.isEnabled) {
			return 0;
		}

		await this.ready;

		// Captured once: close() clears this.pool, and the orphan sweep below is a
		// second statement behind the DELETE's await.
		const pool = this.pool;

		if (!this.isEnabled || !pool) {
			return 0;
		}

		const millisecondsInDay = 24 * 60 * 60 * 1000;
		const deleteBefore = Date.now() - req.olderThanDays * millisecondsInDay;

		let sql = "DELETE FROM messages WHERE user = ? AND time <= ?";
		const params: (string | number)[] = [this.userName, deleteBefore];

		if (req.messageTypes !== null) {
			sql += ` AND type IN (${new Array(req.messageTypes.length).fill("?").join(",")})`;
			params.push(...req.messageTypes);
		}

		// LIMIT is not optional once ORDER BY is present and a negative one is a
		// syntax error, so the caller's "unlimited" (-1) becomes a bound no real
		// batch can reach.
		sql += " ORDER BY time ASC LIMIT ?";
		params.push(req.limit < 0 ? UNLIMITED_DELETE_LIMIT : req.limit);

		const result = (await pool.query(sql, params)) as {affectedRows: number};

		if (result.affectedRows > 0) {
			await this.deleteOrphanedReactions(pool);
		}

		return result.affectedRows;
	}

	// Reactions reference their message by msgid, so deleting messages orphans
	// them and, until now, nothing reclaimed them on any code path.
	//
	// Sweeping orphans afterwards is the variant that is implementable correctly
	// here. Capturing the deleted msgids first would mean holding a list the size
	// of a whole unlimited purge in memory, and deleting reactions by their own
	// `time` against the same cutoff is simply wrong: a reaction can arrive years
	// after the message it points at, so its timestamp says nothing about whether
	// that message is inside the retention window.
	//
	// Takes the pool its caller captured: by the time this runs, the caller has
	// already awaited its DELETE, and re-reading this.pool here would dereference
	// whatever close() left behind rather than the pool the purge started on.
	private async deleteOrphanedReactions(pool: Pool) {
		// The join runs on user_msgid, and the reactions table is orders of
		// magnitude smaller than messages, so this is a handful of index probes.
		// The grace window stops the sweep from eating a reaction whose TAGMSG was
		// stored in the instant before its own message's INSERT landed.
		await pool.query(
			"DELETE r FROM reactions r " +
				"LEFT JOIN messages m ON m.user = r.user AND m.network = r.network " +
				"AND m.channel = r.channel AND m.msgid = r.target " +
				"WHERE r.user = ? AND r.time <= ? AND m.id IS NULL",
			[this.userName, Date.now() - REACTION_ORPHAN_GRACE_MS]
		);
	}

	canProvideMessages() {
		return this.isEnabled;
	}
}

// Exported for tests.
export function useFullText(term: string): boolean {
	// A phrase like "the it" is all short words, but FULLTEXT can still match the
	// longest one, so the check is on the tokens rather than the whole string.
	return tokenize(term).length > 0;
}

// InnoDB's default parser does not split on whitespace, it splits on every
// character that is not a letter, digit, underscore or apostrophe, and it
// measures the result in characters. Splitting on /\s+/ and taking String#length
// disagrees with it in both directions: "1.2.3.4" looks like one seven-character
// word but tokenises to 1, 2, 3, 4, every one of them below
// innodb_ft_min_token_size and dropped, so the MATCH matched nothing at all and
// the search silently returned zero rows. Same for "::1", "C++", "a.b.c" and any
// hyphenated nick. Codepoints, not UTF-16 units, for the same reason VARCHAR
// lengths are counted that way.
function tokenize(term: string): string[] {
	return term
		.split(/[^\p{L}\p{N}_']+/u)
		.filter((token) => [...token].length >= MIN_FULLTEXT_TOKEN);
}

// Using the '@' character to escape '%' and '_' in patterns.
function likePattern(term: string): string {
	return `%${term.replace(/([%_@])/g, "@$1")}%`;
}

function isSqlErrno(e: unknown, errno: number): boolean {
	return typeof e === "object" && e !== null && (e as {errno?: number}).errno === errno;
}

function rowToMessage(row: StoredMessageRow, id: number): Message {
	const msg = JSON.parse(row.msg);
	msg.time = row.time;
	msg.type = row.type;

	if (row.id !== undefined) {
		msg.dbId = row.id;
	}

	if (row.msgid) {
		msg.msgid = row.msgid;
	}

	const newMsg = new Msg(msg);
	newMsg.id = id;

	return newMsg;
}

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

export default MariaDbMessageStorage;
