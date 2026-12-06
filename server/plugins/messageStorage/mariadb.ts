import type {Pool} from "mariadb";

import log from "../../log";
import Config from "../../config";
import Msg, {Message} from "../../models/msg";
import Chan, {
	Channel,
	MAX_REACTIONS_PER_MESSAGE,
	MAX_REACTIONS_PER_NICK_PER_MESSAGE,
} from "../../models/chan";
import type {SearchableMessageStorage, DeletionRequest, MessageAnchor} from "./types";
import type {Reaction} from "../../../shared/types/reaction";
import Network from "../../models/network";
import {SearchQuery, SearchResponse} from "../../../shared/types/storage";
import {acquirePools, releasePools, setupOnce, Pools} from "./mariadbPool";
import {MessageWriter} from "./mariadbWriter";
import {
	AUTO_UPGRADE_MAX_ROWS,
	channelKey,
	checkConnection,
	ensureSchema,
	fitsChars,
	hasFullText,
	MSGID_MAX_CHARS,
	NICK_MAX_CHARS,
	UPGRADE_PENDING_NOTICE,
} from "./mariadbSchema";

export {currentSchemaVersion} from "./mariadbSchema";

// Unlike sqlite, which has a file per user, every user shares one schema, which
// is why `user` leads every index.

// InnoDB does not index tokens shorter than innodb_ft_min_token_size (3 by
// default), and changing it needs a server restart.
const MIN_FULLTEXT_TOKEN = 3;

// InnoDB's default stopword list. A required stopword (`+the*`) makes MATCH
// return nothing, so stopwords are left to the LIKE that follows it.
const FULLTEXT_STOPWORDS = new Set(
	(
		"a about an are as at be by com de en for from how i in is it la of on or " +
		"that the this to was what when where who will with und www"
	).split(" ")
);

// How long one search may hold a pooled connection.
const SEARCH_TIMEOUT_SECONDS = 15;

// A context window is three index lookups inside one channel; ten seconds means
// a plan gone wrong, and failing beats holding a connection.
const CONTEXT_TIMEOUT_SECONDS = 10;

// Per-statement, so it cannot leak onto the next query on the same connection.
const statementTimeout = (seconds: number) => `SET STATEMENT max_statement_time=${seconds} FOR `;
const STATEMENT_TIMEOUT_PREFIX = statementTimeout(SEARCH_TIMEOUT_SECONDS);
const CONTEXT_TIMEOUT_PREFIX = statementTimeout(CONTEXT_TIMEOUT_SECONDS);

// Connect errors of a database that is still starting or not reachable yet.
// checkConnection() keeps the code only in its message.
const NOT_UP_YET =
	/\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENOTFOUND|EAI_AGAIN|ER_CONNECTION_TIMEOUT|ER_SOCKET_UNEXPECTED_CLOSE|ER_SOCKET_TIMEOUT|ER_GET_CONNECTION_TIMEOUT|ER_SERVER_SHUTDOWN)\b/;

const ER_STATEMENT_TIMEOUT = 1969;
const ER_DATA_TOO_LONG = 1406;

// Merged into the stored blob of a redacted message.
const REDACTED_PATCH = JSON.stringify({text: "", previews: [], redacted: true});

// InnoDB cannot evaluate MATCH without a FULLTEXT index; it errors instead.
const ER_FT_MATCHING_KEY_NOT_FOUND = 1191;

// `id` is aliased so it does not collide with the per-session display id.
const SEARCH_COLUMNS = "id AS dbId, msg, type, time, network, channel, msgid";

// The importers disagree about whether a plain line is a `message` or a
// `notice`, and /me is an `action`, so all three are searchable.
const SEARCHABLE_TYPES = "type IN ('message', 'action', 'notice')";

// Keyset cursor: strictly older than (time, id). A plain range on `time` narrows
// the index on every MariaDB version; the row constructor does not. Binds
// (time, time, id).
const KEYSET_BEFORE = "time <= ? AND (time < ? OR id < ?)";

// How far a network-wide search walks back before handing over to MATCH.
const BROAD_SEARCH_WALK_ROWS = 5000;

// LIMIT cannot be omitted once ORDER BY is present, nor be negative.
const UNLIMITED_DELETE_LIMIT = 100000000;

// Keeps the orphan sweep from eating a reaction stored an instant before its
// message's INSERT landed.
const REACTION_ORPHAN_GRACE_MS = 60 * 1000;

const TRUNCATED_MARKER = " [truncated]";

// Across every user, searches hold at most half the read connections, so a
// history load always finds one free.
let searchesRunning = 0;
const searchWaiters: (() => void)[] = [];

async function acquireSearch() {
	if (searchesRunning < Math.max(1, Math.floor(Config.values.mariadb.connectionLimit / 2))) {
		searchesRunning++;
		return;
	}

	// The slot is handed over by releaseSearch, so the count stays as it is.
	await new Promise<void>((resolve) => searchWaiters.push(resolve));
}

function releaseSearch() {
	const next = searchWaiters.shift();

	if (next) {
		next();
	} else {
		searchesRunning--;
	}
}

type StoredMessageRow = {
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
	static autoUpgradeMaxRows = AUTO_UPGRADE_MAX_ROWS;
	static retryDelayMs = 10 * 1000;
	static maxSearchesPerUser = 2;
	static startupGraceMs = 60 * 1000;
	static startupRetryMs = 5 * 1000;
	// How long close() waits for queued writes. With pool.end()'s own 10s wait
	// for running statements it stays inside the 45s shutdown timer in server.ts.
	static writeDrainTimeoutMs = 30 * 1000;
	// A walk back through one channel past this falls back to MATCH.
	static scopedSearchTimeoutSeconds = 2;

	isEnabled: boolean;
	userName: string;
	private pools?: Pools;
	private ready: Promise<void>;
	// Separate from isEnabled: a failed setup leaves isEnabled false, but the
	// pools still hold sockets to release.
	private closed: boolean;
	private pendingWrites = new Set<Promise<unknown>>();
	private retryTimer?: NodeJS.Timeout;
	private graceEnds = 0;
	private searches = 0;
	private wake?: () => void;

	constructor(userName: string) {
		this.userName = userName;
		this.isEnabled = false;
		this.closed = false;
		this.ready = Promise.resolve();
	}

	// Synchronous to match the MessageStorage contract; every operation waits on
	// `ready` before touching a pool.
	enable() {
		this.pools = acquirePools();
		this.isEnabled = true;
		this.graceEnds = Date.now() + MariaDbMessageStorage.startupGraceMs;
		this.ready = this.start(MariaDbMessageStorage.retryDelayMs);
	}

	// A database that is down must not take the whole server with it: storage
	// stays off and the connection is retried, backing off up to five minutes.
	private start(delay: number): Promise<void> {
		return setupOnce(() => this.setup()).then(
			() => {
				this.isEnabled = !this.closed;
			},
			(e) => {
				// A database that boots alongside the server is waited for: history
				// is loaded once at start, and nothing received meanwhile is dropped.
				if (this.waitsFor(e)) {
					return new Promise<void>((resolve) => {
						this.wake = resolve;
						setTimeout(resolve, MariaDbMessageStorage.startupRetryMs);
					}).then(() => {
						if (!this.closed) {
							return this.start(delay);
						}

						this.isEnabled = false;
					});
				}

				this.isEnabled = false;

				if (!this.closed) {
					this.retryTimer = setTimeout(() => {
						this.ready = this.start(Math.min(delay * 2, 5 * 60 * 1000));
					}, delay).unref();
				}
			}
		);
	}

	// Only a database that is not up yet is worth waiting for; a wrong password
	// or database name will not fix itself within the grace.
	private waitsFor(e: unknown) {
		return (
			!this.closed &&
			Date.now() < this.graceEnds &&
			NOT_UP_YET.test(`${(e as any)?.code} ${(e as any)?.message}`)
		);
	}

	private async setup() {
		const cfg = Config.values.mariadb;

		try {
			await checkConnection({
				host: cfg.host,
				port: cfg.port,
				user: cfg.user,
				password: cfg.password,
				database: cfg.database,
				ssl: cfg.ssl,
			});
		} catch (e: any) {
			log.error(
				`mariadb: ${e.message}. ` +
					(this.waitsFor(e)
						? "Waiting for the database to come up."
						: "MariaDB message storage is OFF: messages are not being " +
						  "stored there. Retrying in the background.")
			);
			throw e;
		}

		const conn = await this.pools!.write.getConnection();

		try {
			const {upgradePending} = await ensureSchema(conn, {
				fullText: true,
				log: (line) => log.info(line),
				autoUpgradeMaxRows: MariaDbMessageStorage.autoUpgradeMaxRows,
			});

			if (upgradePending) {
				log.warn(UPGRADE_PENDING_NOTICE);
			}

			// Only a warning: rebuilding the index from boot would block every write
			// for as long as it runs.
			if (!(await hasFullText(conn))) {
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
		clearTimeout(this.retryTimer);
		this.wake?.();

		await this.ready.catch(() => undefined);

		// Ending the pools would reject every write still waiting for a connection.
		let timer: NodeJS.Timeout | undefined;
		const drained = await Promise.race([
			Promise.allSettled([...this.pendingWrites]).then(() => true),
			new Promise<boolean>(
				(resolve) =>
					(timer = setTimeout(
						() => resolve(false),
						MariaDbMessageStorage.writeDrainTimeoutMs
					))
			),
		]);
		clearTimeout(timer);

		if (!drained && this.pools) {
			const {dropped, writing} = this.pools.writer.discard(this);

			if (dropped + writing > 0) {
				log.error(
					`mariadb: gave up waiting for the database at shutdown: ${dropped} messages for ` +
						`${this.userName} were NOT written` +
						(writing ? `, and ${writing} more were still being written` : "")
				);
			}
		}

		this.isEnabled = false;

		try {
			await releasePools();
		} catch (e) {
			log.warn(`mariadb: failed to release the connection pools: ${String(e)}`);
		}

		// "No new operations": one already running captured its pool in a local.
		this.pools = undefined;
	}

	private track<T>(write: Promise<T>) {
		this.pendingWrites.add(write);
		write.then(
			() => this.pendingWrites.delete(write),
			() => this.pendingWrites.delete(write)
		);
		return write;
	}

	// Resolves to the pools once ready, or undefined when the storage is off.
	private async live(): Promise<Pools | undefined> {
		if (!this.isEnabled) {
			return undefined;
		}

		await this.ready;

		return this.isEnabled ? this.pools : undefined;
	}

	// Resolves once the row is committed, or once the writer has dropped it and
	// said so in the log.
	index(network: Network, channel: Chan, msg: Msg) {
		return this.track(this.insertMessage(network, channel, msg));
	}

	// Messages still queued for a channel, so a statement about it sees them.
	private flushed(pools: Pools, network: Network, name: string) {
		return pools.writer.settled(this.userName, network.uuid, channelKey(name));
	}

	private async insertMessage(network: Network, channel: Chan, msg: Msg) {
		const pools = await this.live();

		if (!pools) {
			return;
		}

		const clonedMsg = Object.keys(msg).reduce((newMsg, prop) => {
			// Mirrors sqlite: these have their own columns, previews are transient.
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
		}, {}) as {text?: string};

		// An over-long msgid would fail the whole INSERT under STRICT_TRANS_TABLES;
		// losing the msgid costs this line its reactions, not the line itself.
		let msgid = msg.msgid ?? null;

		if (msgid !== null && !fitsChars(msgid, MSGID_MAX_CHARS)) {
			log.warn(
				`mariadb: dropping an over-long msgid on a message in ${channel.name}; the message itself is stored`
			);
			msgid = null;
		}

		const key = channelKey(channel.name);
		const fixed = Buffer.byteLength(this.userName + key + (msgid ?? "")) + 100;
		let text = msg.text ?? null;
		let blob = JSON.stringify(clonedMsg);
		let bytes = fixed + Buffer.byteLength(blob) + Buffer.byteLength(text ?? "");

		// The text is stored twice, in the blob and in `text`. Halved until the row
		// fits, so no statement can approach max_allowed_packet.
		if (bytes > MessageWriter.maxRowBytes && msg.text) {
			for (let keep = msg.text.length >> 1; ; keep >>= 1) {
				text = msg.text.slice(0, keep).replace(/[\uD800-\uDBFF]$/, "") + TRUNCATED_MARKER;
				clonedMsg.text = text;
				blob = JSON.stringify(clonedMsg);
				bytes = fixed + Buffer.byteLength(blob) + Buffer.byteLength(text);

				if (bytes <= MessageWriter.maxRowBytes || keep === 0) {
					break;
				}
			}

			log.warn(`mariadb: truncated an oversized message in ${channel.name} to store it`);
		}

		if (bytes > MessageWriter.maxRowBytes) {
			log.warn(`mariadb: not storing an oversized message in ${channel.name}`);
			return;
		}

		await pools.writer.add(
			[this.userName, network.uuid, key, msg.time.getTime(), msg.type, blob, msgid, text],
			bytes,
			this
		);
	}

	async deleteChannel(network: Network, channel: Channel) {
		const pools = await this.live();

		if (!pools) {
			return;
		}

		const key = [this.userName, network.uuid, channelKey(channel.name)];

		await this.flushed(pools, network, channel.name);
		await pools.write.query(
			"DELETE FROM messages WHERE user = ? AND network = ? AND channel = ?",
			key
		);
		// Reactions do not cascade; they would outlive the cleared history.
		await pools.write.query(
			"DELETE FROM reactions WHERE user = ? AND network = ? AND channel = ?",
			key
		);
	}

	async getMessages(
		network: Network,
		channel: Channel,
		nextID: () => number
	): Promise<Message[]> {
		if (Config.values.maxHistory === 0) {
			return [];
		}

		const pools = await this.live();

		if (!pools) {
			return [];
		}

		const limit = Config.values.maxHistory < 0 ? 100000 : Config.values.maxHistory;

		// Playback asks the IRC server for what came after the newest row loaded here.
		await this.flushed(pools, network, channel.name);

		// `id` gives every loaded message a dbId to ask for its context later.
		const rows = (await pools.read.query(
			"SELECT id, msg, type, time, msgid FROM messages " +
				"WHERE user = ? AND network = ? AND channel = ? " +
				"ORDER BY time DESC, id DESC LIMIT ?",
			[this.userName, network.uuid, channelKey(channel.name), limit]
		)) as StoredMessageRow[];

		return rows.reverse().map((row) => rowToMessage(row, nextID()));
	}

	// The anchor message with `before` messages of lead-in and `after` of
	// follow-on, oldest first.
	async getMessagesAround(
		network: Network,
		channel: Channel,
		target: MessageAnchor,
		before: number,
		after: number,
		nextID: () => number
	): Promise<Message[]> {
		const pools = await this.live();

		if (!pools) {
			return [];
		}

		const pool = pools.read;
		const chanName = channelKey(channel.name);
		const anchorColumn = "id" in target ? "id" : "msgid";
		const anchorValue = "id" in target ? target.id : target.msgid;

		// A row id was read back from the table, but what follows it can still be
		// queued; so can a msgid, such as a fresh mention.
		if (!("id" in target) || after > 0) {
			await this.flushed(pools, network, channel.name);
		}

		const anchorRows = (await pool.query(
			CONTEXT_TIMEOUT_PREFIX +
				"SELECT id, time FROM messages " +
				`WHERE user = ? AND network = ? AND channel = ? AND ${anchorColumn} = ? LIMIT 1`,
			[this.userName, network.uuid, chanName, anchorValue]
		)) as {id: number; time: number}[];

		const anchor = anchorRows[0];

		if (!anchor) {
			log.debug(
				`mariadb: no message matching ${anchorColumn}=${String(
					anchorValue
				)} in ${chanName} for ${this.userName}`
			);
			return [];
		}

		const backwards = (await pool.query(
			CONTEXT_TIMEOUT_PREFIX +
				"SELECT id, msg, type, time, msgid FROM messages " +
				"WHERE user = ? AND network = ? AND channel = ? " +
				"AND time <= ? AND (time < ? OR id <= ?) " +
				"ORDER BY time DESC, id DESC LIMIT ?",
			[this.userName, network.uuid, chanName, anchor.time, anchor.time, anchor.id, before + 1]
		)) as StoredMessageRow[];

		// "Show older" asks for after = 0 on every click; skip the round trip.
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

	// A channel-scoped search must not use MATCH: InnoDB can only evaluate it by
	// driving the FULLTEXT index, i.e. over every user's matches, whereas
	// user_network_channel_time (plus the implicit id) walks one channel
	// backwards and stops at LIMIT. The UI only issues scoped searches.
	async search(query: SearchQuery): Promise<SearchResponse> {
		if (!this.isEnabled) {
			throw new Error(
				"search called but mariadb provider not enabled. This is a programming error"
			);
		}

		const pools = await this.live();

		if (!pools) {
			return {...query, results: [], pageSize: 0};
		}

		// One user's searches may not take every slot; the client offers a retry.
		if (this.searches >= MariaDbMessageStorage.maxSearchesPerUser) {
			return {...query, results: [], pageSize: 0, partial: true};
		}

		this.searches++;

		try {
			await acquireSearch();

			try {
				return await this.searchIn(pools.read, query);
			} finally {
				releaseSearch();
			}
		} finally {
			this.searches--;
		}
	}

	private async searchIn(pool: Pool, query: SearchQuery): Promise<SearchResponse> {
		const maxResults = 100;
		const scoped = Boolean(query.networkUuid && query.channelName);

		let out: {rows: SearchResultRow[]; partial: boolean} | undefined;

		if (scoped) {
			const scan = this.buildScopedSearch(query, maxResults);
			out = await this.runSearch(pool, scan.sql, scan.params);

			// The backward walk times out exactly when the term is rare, which is
			// when MATCH is cheap, so a timeout earns one fulltext retry.
			if (out.partial && useFullText(query.searchTerm)) {
				const words = await this.tryFullText(pool, query, maxResults);

				if (words && words.rows.length > 0) {
					out = words;
				} else {
					// MATCH misses a term that sits inside a word, so finding nothing
					// settles nothing: the walk gets its full time after all.
					const walk = this.buildScopedSearch(query, maxResults, true);
					out = await this.runSearch(pool, walk.sql, walk.params);
				}
			}
		} else {
			if (useFullText(query.searchTerm)) {
				// MATCH costs as much as the term's matches across every user, so a
				// common word is slow there and quick to find walking back in time.
				// A short bounded walk first; if it fills the page it is the answer.
				const walk = this.buildBroadSearch(query, maxResults, "like");
				const quick = await this.runSearch(
					pool,
					`${walk.sql} ROWS EXAMINED ${BROAD_SEARCH_WALK_ROWS}`,
					walk.params
				);

				out =
					quick.rows.length === maxResults
						? quick
						: await this.tryFullText(pool, query, maxResults);
			}

			if (!out) {
				const like = this.buildBroadSearch(query, maxResults, "like");
				out = await this.runSearch(pool, like.sql, like.params);
			}
		}

		return {
			...query,
			results: parseSearchRowsToMessages(query.offset, out.rows).reverse(),
			// A page that returns nothing leaves the client's count unchanged, so
			// it cannot infer this itself.
			pageSize: out.rows.length,
			partial: out.partial,
		};
	}

	// Undefined rather than a throw when the FULLTEXT index is missing, so the
	// caller can fall back.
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

	private buildScopedSearch(query: SearchQuery, maxResults: number, patient = false) {
		// Predicates in index order so the WHERE is one range on the index.
		let sql =
			`SELECT ${SEARCH_COLUMNS} FROM messages FORCE INDEX (user_network_channel_time) ` +
			"WHERE user = ? AND network = ? AND channel = ?";
		const params: (string | number)[] = [
			this.userName,
			query.networkUuid,
			channelKey(query.channelName),
		];

		if (query.before) {
			sql += ` AND ${KEYSET_BEFORE}`;
			params.push(query.before.time, query.before.time, query.before.id);
		}

		sql += ` AND ${SEARCHABLE_TYPES} AND text LIKE ? ESCAPE '@'`;
		params.push(likePattern(query.searchTerm));

		sql += " ORDER BY time DESC, id DESC LIMIT ?";
		params.push(maxResults);

		// Cut short only when a full-text retry can pick up from there.
		const timeout =
			useFullText(query.searchTerm) && !patient
				? MariaDbMessageStorage.scopedSearchTimeoutSeconds
				: SEARCH_TIMEOUT_SECONDS;

		return {sql: statementTimeout(timeout) + sql, params};
	}

	// Whole-network and whole-account search, and the fallback for a scoped scan
	// that timed out — hence the optional channel clause.
	private buildBroadSearch(query: SearchQuery, maxResults: number, mode: "fulltext" | "like") {
		// No FORCE INDEX with MATCH: naming another index makes MATCH unusable.
		let sql =
			`SELECT ${SEARCH_COLUMNS} FROM messages` +
			(mode === "like" ? " FORCE INDEX (user_time)" : "") +
			" WHERE user = ?";
		const params: (string | number)[] = [this.userName];

		if (mode === "fulltext") {
			// MATCH narrows to rows holding words that start with each token; the
			// LIKE then applies the same substring rule as the scoped search, so
			// the two agree on everything but a match starting mid-word.
			sql += " AND MATCH(text) AGAINST (? IN BOOLEAN MODE)";
			params.push(
				fullTextTokens(query.searchTerm)
					.map((token) => `+${token}*`)
					.join(" ")
			);
		}

		sql += " AND text LIKE ? ESCAPE '@'";
		params.push(likePattern(query.searchTerm));

		if (query.networkUuid) {
			sql += " AND network = ?";
			params.push(query.networkUuid);
		}

		if (query.channelName) {
			sql += " AND channel = ?";
			params.push(channelKey(query.channelName));
		}

		if (query.before) {
			sql += ` AND ${KEYSET_BEFORE}`;
			params.push(query.before.time, query.before.time, query.before.id);
		}

		sql += ` AND ${SEARCHABLE_TYPES} ORDER BY time DESC, id DESC LIMIT ?`;
		params.push(maxResults);

		return {sql: STATEMENT_TIMEOUT_PREFIX + sql, params};
	}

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

			// "We gave up" is reported as such, not as an error or as "nothing".
			log.debug("mariadb: a search ran out of time and was cancelled");

			return {rows: [], partial: true};
		}
	}

	// Stored only while the message is under both reaction caps, and only once
	// per nick and emoji with the nick folded the way Chan.applyReaction folds it.
	addReaction(network: Network, channel: Channel, reaction: Reaction, requireMessage = false) {
		return this.track(this.insertReaction(network, channel, reaction, requireMessage));
	}

	private async insertReaction(
		network: Network,
		channel: Channel,
		reaction: Reaction,
		requireMessage: boolean
	) {
		const pools = await this.live();

		if (!pools) {
			return false;
		}

		if (!fitsChars(reaction.nick, NICK_MAX_CHARS)) {
			log.warn(
				`mariadb: not storing a reaction in ${channel.name}: nick longer than ${NICK_MAX_CHARS} characters`
			);
			return false;
		}

		const msg = [this.userName, network.uuid, channelKey(channel.name), reaction.target];
		const forMessage =
			"SELECT %s FROM reactions WHERE user = ? AND network = ? AND channel = ? AND target = ?";
		const messageStored = requireMessage
			? "AND EXISTS (SELECT 1 FROM messages WHERE user = ? AND msgid = ? AND network = ? AND channel = ?) "
			: "";

		if (requireMessage) {
			await this.flushed(pools, network, channel.name);
		}

		const result = await pools.write
			.query(
				"INSERT INTO reactions (user, network, channel, target, nick, reaction, time) " +
					"SELECT ?, ?, ?, ?, ?, ?, ? FROM DUAL WHERE " +
					`NOT EXISTS (${forMessage.replace(
						"%s",
						"1"
					)} AND LOWER(nick) = LOWER(?) AND reaction = ?) ` +
					`AND (${forMessage.replace("%s", "COUNT(*)")}) < ? ` +
					`AND (${forMessage.replace(
						"%s",
						"COUNT(*)"
					)} AND LOWER(nick) = LOWER(?)) < ? ` +
					messageStored +
					"ON DUPLICATE KEY UPDATE time = time",
				[
					...msg,
					reaction.nick,
					reaction.reaction,
					reaction.time,
					...msg,
					reaction.nick,
					reaction.reaction,
					...msg,
					MAX_REACTIONS_PER_MESSAGE,
					...msg,
					reaction.nick,
					MAX_REACTIONS_PER_NICK_PER_MESSAGE,
					...(requireMessage
						? [this.userName, reaction.target, network.uuid, channelKey(channel.name)]
						: []),
				]
			)
			.catch((e) => {
				// Version 1 has narrower user and channel columns.
				if (!isSqlErrno(e, ER_DATA_TOO_LONG)) {
					throw e;
				}

				log.error(
					`mariadb: not storing a reaction in ${channel.name}: a name is too long for ` +
						"the old table layout; run `thelounge storage upgrade`"
				);
			});

		return Number(result?.affectedRows ?? 0) > 0;
	}

	removeReaction(
		network: Network,
		channel: Channel,
		target: string,
		nick: string,
		reaction: string
	) {
		return this.track(this.deleteReaction(network, channel, target, nick, reaction));
	}

	private async deleteReaction(
		network: Network,
		channel: Channel,
		target: string,
		nick: string,
		reaction: string
	) {
		const pools = await this.live();

		if (!pools) {
			return;
		}

		await pools.write.query(
			"DELETE FROM reactions WHERE user = ? AND network = ? AND channel = ? " +
				"AND target = ? AND LOWER(nick) = LOWER(?) AND reaction = ?",
			[this.userName, network.uuid, channelKey(channel.name), target, nick, reaction]
		);
	}

	redactMessage(network: Network, channel: Channel, msgid: string) {
		return this.track(
			(async () => {
				const pools = await this.live();

				if (!pools) {
					return;
				}

				await this.flushed(pools, network, channel.name);
				await pools.write.query(
					"UPDATE messages SET text = '', msg = JSON_MERGE_PATCH(msg, ?) " +
						"WHERE user = ? AND network = ? AND channel = ? AND msgid = ?",
					[REDACTED_PATCH, this.userName, network.uuid, channelKey(channel.name), msgid]
				);
			})()
		);
	}

	renameChannel(network: Network, channel: Channel, oldName: string) {
		return this.track(this.moveChannel(network, channel, oldName));
	}

	private async moveChannel(network: Network, channel: Channel, oldName: string) {
		const pools = await this.live();
		const from = channelKey(oldName);
		const to = channelKey(channel.name);

		if (!pools || from === to) {
			return;
		}

		await this.flushed(pools, network, oldName);
		const conn = await pools.write.getConnection();
		const where = "WHERE user = ? AND network = ? AND channel = ?";
		const old = [this.userName, network.uuid, from];

		try {
			await conn.beginTransaction();
			await conn.query(`UPDATE messages SET channel = ? ${where}`, [to, ...old]);

			try {
				await conn.query(
					"INSERT INTO reactions (user, network, channel, target, nick, reaction, time) " +
						"SELECT r.user, r.network, ?, r.target, r.nick, r.reaction, r.time " +
						"FROM reactions r WHERE r.user = ? AND r.network = ? AND r.channel = ? " +
						"ON DUPLICATE KEY UPDATE time = reactions.time",
					[to, ...old]
				);
				await conn.query(`DELETE FROM reactions ${where}`, old);
			} catch (e) {
				// Version 1 has a narrower reactions channel column.
				if (!isSqlErrno(e, ER_DATA_TOO_LONG)) {
					throw e;
				}

				log.error(
					`mariadb: reactions in ${oldName} stay behind: ${channel.name} is too long for ` +
						"the old table layout; run `thelounge storage upgrade`"
				);
			}

			await conn.commit();
		} catch (e) {
			await conn.rollback();
			throw e;
		} finally {
			await conn.release();
		}
	}

	async getReactions(network: Network, channel: Channel, msgids: string[]) {
		const byTarget = new Map<string, Reaction[]>();

		if (msgids.length === 0) {
			return byTarget;
		}

		const pools = await this.live();

		if (!pools) {
			return byTarget;
		}

		// Capped per message, so rows stored before the cap existed cannot ship an
		// unbounded list to the browser on every channel open.
		const rows = (await pools.read.query(
			"SELECT target, nick, reaction, time FROM (" +
				"SELECT target, nick, reaction, time, " +
				"ROW_NUMBER() OVER (PARTITION BY target ORDER BY time, nick, reaction) AS n " +
				"FROM reactions WHERE user = ? AND network = ? AND channel = ? AND target IN (?)" +
				") r WHERE n <= ? ORDER BY time ASC",
			[
				this.userName,
				network.uuid,
				channelKey(channel.name),
				[...new Set(msgids)],
				MAX_REACTIONS_PER_MESSAGE,
			]
		)) as Reaction[];

		for (const row of rows) {
			const list = byTarget.get(row.target) ?? [];
			list.push(row);
			byTarget.set(row.target, list);
		}

		return byTarget;
	}

	async deleteMessages(req: DeletionRequest): Promise<number> {
		const pools = await this.live();

		if (!pools) {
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

		sql += " ORDER BY time ASC LIMIT ?";
		params.push(req.limit < 0 ? UNLIMITED_DELETE_LIMIT : req.limit);

		const result = (await pools.write.query(sql, params)) as {affectedRows: number};

		if (result.affectedRows > 0) {
			await this.deleteOrphanedReactions(pools);
		}

		return result.affectedRows;
	}

	// Sweeps reactions whose message is gone. Matching on what remains rather
	// than on what was deleted keeps reactions whose msgid another row still
	// carries, and a reaction's own time says nothing about its message's age.
	private async deleteOrphanedReactions(pools: Pools) {
		// Reactions are written at once; their message may still be queued.
		await pools.writer.drained();
		await pools.write.query(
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
	return fullTextTokens(term).length > 0;
}

// InnoDB's parser splits on every character that is not a letter, digit,
// underscore or apostrophe, drops tokens under the minimum length (counted in
// characters) and ignores stopwords. Only tokens it would index can drive MATCH.
function fullTextTokens(term: string): string[] {
	return term
		.split(/[^\p{L}\p{N}_']+/u)
		.map((token) => token.replace(/^'+|'+$/g, ""))
		.filter(
			(token) =>
				[...token].length >= MIN_FULLTEXT_TOKEN &&
				!FULLTEXT_STOPWORDS.has(token.toLowerCase())
		);
}

// '@' escapes '%' and '_' in patterns.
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
