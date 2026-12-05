import type {Pool, PoolConnection} from "mariadb";

import log from "../../log";

// The bound values of one `messages` row, in INSERT_COLUMNS order.
export type MessageRow = [
	user: string,
	network: string,
	channel: string,
	time: number,
	type: string,
	msg: string,
	msgid: string | null,
	text: string | null
];

// `after` is an id every row of the statement is above, if it landed.
type Unsure = {after: unknown};

type Queued = {
	values: MessageRow;
	bytes: number;
	owner: object;
	done: () => void;
	// Shared by the rows of a statement whose connection died before it answered.
	unsure?: Unsure;
};

type Lane = {
	queue: Queued[];
	writing: Queued[];
	running: boolean;
	// Settles once every row queued so far on this lane has.
	tail: Promise<void>;
	// Rows per statement; halved while statements fail.
	limit: number;
	// An id at or above every row this lane has stored and below any it stores
	// next; undefined when it has to be asked for.
	after?: unknown;
};

const INSERT = "INSERT INTO messages(user, network, channel, time, type, msg, msgid, text) VALUES ";
const ROW_PLACEHOLDERS = "(?, ?, ?, ?, ?, ?, ?, ?)";

const ER_NET_PACKET_TOO_LARGE = 1153;

// Errors that say nothing about the rows themselves: the database is down,
// restarting, out of space, read-only or busy, or the table or the grants on it
// are not what they should be. No row could go in, so they wait and go again.
const RETRY_ERRNOS = new Set([
	1021, 1030, 1036, 1037, 1040, 1041, 1044, 1047, 1049, 1053, 1054, 1114, 1135, 1142, 1143, 1146,
	1158, 1159, 1160, 1161, 1180, 1203, 1205, 1206, 1213, 1290, 1317, 1364, 1412, 1615, 1637, 1792,
	1836, 1874, 1927, 1932, 1969, 4031, 45028,
]);

function isTransient(e: any): boolean {
	return (
		e?.fatal === true ||
		RETRY_ERRNOS.has(e?.errno) ||
		// Node's own socket errors carry a negative errno.
		(typeof e?.errno === "number" && e.errno < 0)
	);
}

// The connection went away mid-statement, so the server may have committed it.
function lostInFlight(e: any): boolean {
	return e?.fatal === true || (typeof e?.errno === "number" && e.errno < 0);
}

// Never the message: driver errors quote the statement's values.
function describe(e: any): string {
	return [e?.code, e?.errno].filter(Boolean).join(" ") || "unknown error";
}

function hash(key: string) {
	let h = 5381;

	for (let i = 0; i < key.length; i++) {
		h = ((h << 5) + h + key.charCodeAt(i)) | 0;
	}

	return h >>> 0;
}

// One per process, beside the pools. Rows wait in memory and go out as
// multi-row INSERTs, one statement at a time per lane; a channel always maps
// to the same lane, so its rows keep their order and their ids ascend.
export class MessageWriter {
	static maxBatchRows = 1000;
	// Raw bytes. Escaping can double them on the wire, which still leaves a
	// statement far under MariaDB's default 16 MiB max_allowed_packet.
	static maxBatchBytes = 2 * 1024 * 1024;
	// Messages are truncated to this before they are queued.
	static maxRowBytes = 256 * 1024;
	// Some 200,000 ordinary messages, enough for a bouncer's playback burst, and
	// on the order of 400 MB of heap once JavaScript's overhead is counted.
	static maxQueuedBytes = 128 * 1024 * 1024;
	// Charged per row on top of its payload for the arrays and closures.
	static rowOverheadBytes = 300;
	static retryMinMs = 500;
	static retryMaxMs = 30 * 1000;
	static logIntervalMs = 60 * 1000;

	private lanes: Lane[];
	private queuedBytes = 0;
	private queuedRows = 0;
	private stopped = false;
	private failing = false;
	private lastRetryLog = 0;
	private lastRejectLog = 0;
	private rejectedSinceLog = 0;
	private rejectReason = "";
	private rejectTimer?: NodeJS.Timeout;
	// Set while the queue is full; cleared once it drains to half.
	private overflowDropped: number | null = null;

	constructor(private pool: Pool, lanes: number) {
		this.lanes = Array.from({length: lanes}, () => ({
			queue: [],
			writing: [],
			running: false,
			tail: Promise.resolve(),
			limit: Infinity,
		}));
	}

	// Resolves once the row is committed, or dropped and logged here: the
	// database refused it, the queue was full, or the writer was stopped.
	add(values: MessageRow, bytes: number, owner: object): Promise<void> {
		if (this.stopped) {
			return Promise.resolve();
		}

		const cost = bytes + MessageWriter.rowOverheadBytes;
		const cap = MessageWriter.maxQueuedBytes;

		if (
			this.overflowDropped !== null
				? this.queuedBytes > cap / 2
				: this.queuedBytes + cost > cap
		) {
			if (this.overflowDropped === null) {
				this.overflowDropped = 0;
				log.error(
					`mariadb: the database cannot keep up with incoming messages; new messages are ` +
						`being DROPPED until the ${this.queuedRows} queued are half written`
				);
			}

			this.overflowDropped++;
			return Promise.resolve();
		}

		const lane = this.laneFor(values[0], values[1], values[2]);
		let done!: () => void;
		const written = new Promise<void>((resolve) => (done = resolve));

		lane.queue.push({values, bytes: cost, owner, done});
		// Chained, not replaced: discard() can settle the last row before earlier ones.
		lane.tail = lane.tail.then(() => written);
		this.queuedBytes += cost;
		this.queuedRows++;

		if (!lane.running) {
			void this.drain(lane);
		}

		return written;
	}

	// Settles once every row of this channel queued before the call has.
	settled(user: string, network: string, channel: string): Promise<void> {
		return this.laneFor(user, network, channel).tail;
	}

	// Settles once every row queued before the call has, on every lane.
	drained(): Promise<void> {
		return Promise.all(this.lanes.map((lane) => lane.tail)).then(() => undefined);
	}

	// Gives up on an owner's rows that have not been sent yet. Returns how many
	// that was, and how many of its rows are in a statement still running.
	discard(owner: object) {
		let dropped = 0;
		let writing = 0;

		for (const lane of this.lanes) {
			const mine = lane.queue.filter((row) => row.owner === owner);

			if (mine.length) {
				lane.queue = lane.queue.filter((row) => row.owner !== owner);
				this.finish(mine);
				dropped += mine.length;
			}

			writing += lane.writing.filter((row) => row.owner === owner).length;
		}

		return {dropped, writing};
	}

	stop() {
		this.stopped = true;

		for (const lane of this.lanes) {
			this.finish(lane.queue.splice(0));
		}

		this.logRejected();

		if (this.overflowDropped) {
			log.error(
				`mariadb: ${this.overflowDropped} messages were dropped because the database ` +
					"could not keep up"
			);
			this.overflowDropped = null;
		}
	}

	private laneFor(user: string, network: string, channel: string) {
		return this.lanes[hash(`${user}\0${network}\0${channel}`) % this.lanes.length];
	}

	private finish(rows: Queued[]) {
		for (const row of rows) {
			this.queuedBytes -= row.bytes;
			this.queuedRows--;
			row.done();
		}

		if (
			this.overflowDropped !== null &&
			!this.stopped &&
			this.queuedBytes <= MessageWriter.maxQueuedBytes / 2
		) {
			log.error(
				`mariadb: storing messages again; ${this.overflowDropped} were dropped because ` +
					"the database could not keep up"
			);
			this.overflowDropped = null;
		}
	}

	private async drain(lane: Lane) {
		lane.running = true;
		let delay = MessageWriter.retryMinMs;

		while (lane.queue.length > 0 && !this.stopped) {
			const error = await this.writeSome(lane);

			if (error === undefined) {
				delay = MessageWriter.retryMinMs;

				if (this.failing) {
					this.failing = false;
					log.info("mariadb: writing messages to the database again");
				}

				continue;
			}

			if (this.stopped) {
				break;
			}

			this.failing = true;

			if (Date.now() - this.lastRetryLog >= MessageWriter.logIntervalMs) {
				this.lastRetryLog = Date.now();
				log.error(
					`mariadb: cannot write messages to the database (${describe(error)}); ` +
						`${this.queuedRows} are queued and will be retried`
				);
			}

			await new Promise((resolve) => setTimeout(resolve, delay).unref());
			delay = Math.min(delay * 2, MessageWriter.retryMaxMs);
		}

		if (this.stopped) {
			this.finish(lane.queue.splice(0));
		}

		lane.running = false;
	}

	// Writes the head of the queue. Returns the error when the rows have to wait
	// and be sent again; they are back at the head of the queue by then.
	private async writeSome(lane: Lane): Promise<unknown> {
		let conn: PoolConnection;

		try {
			conn = await this.pool.getConnection();
		} catch (e) {
			return e;
		}

		// Taken only now, so everything that queued during the wait joins in.
		let batch = this.take(lane);
		lane.writing = batch;

		try {
			const sent = batch[0]?.unsure;

			if (sent) {
				// A statement lands whole or not at all, so its first row answers
				// for the rest, wherever they are in the queue by now.
				let landed: boolean;

				try {
					landed = await isStored(conn, batch[0]);
				} catch (e) {
					lane.queue.unshift(...batch);
					return e;
				}

				const rows = [...batch, ...lane.queue].filter((row) => row.unsure === sent);

				if (landed) {
					lane.queue = lane.queue.filter((row) => row.unsure !== sent);
					batch = batch.filter((row) => row.unsure !== sent);
					lane.writing = batch;
					lane.after = undefined;
					this.finish(rows);
				} else {
					rows.forEach((row) => (row.unsure = undefined));
				}
			}

			// Everything waiting was discarded meanwhile, or had already landed.
			if (batch.length === 0) {
				return undefined;
			}

			try {
				lane.after ??= await lastId(conn);
			} catch (e) {
				lane.queue.unshift(...batch);
				return e;
			}

			if (batch.length > 1) {
				try {
					await insert(conn, batch);
					lane.limit = Infinity;
					lane.after = undefined;
					this.finish(batch);
					return undefined;
				} catch (e) {
					if (isTransient(e)) {
						// Smaller next time, in case the statement itself is what fails
						// (over max_allowed_packet).
						lane.limit = batch.length >> 1;
						markUnsure(batch, e, lane.after);
						lane.queue.unshift(...batch);
						return e;
					}
				}
			}

			// One bad row fails the whole statement; find it so the rest are kept.
			for (let i = 0; i < batch.length; i++) {
				try {
					const {insertId} = await insert(conn, [batch[i]]);
					lane.limit = Infinity;
					lane.after = insertId || undefined;
				} catch (e) {
					// Too large on its own: no smaller statement can carry it.
					if (
						isTransient(e) &&
						(e as {errno?: number})?.errno !== ER_NET_PACKET_TOO_LARGE
					) {
						markUnsure([batch[i]], e, lane.after);
						lane.queue.unshift(...batch.slice(i));
						return e;
					}

					this.rejected(e);
				}

				this.finish([batch[i]]);
			}

			return undefined;
		} finally {
			lane.writing = [];
			await conn.release();
		}
	}

	private take(lane: Lane) {
		let rows = 0;
		let bytes = 0;

		while (
			rows < lane.queue.length &&
			rows < Math.min(lane.limit, MessageWriter.maxBatchRows) &&
			(rows === 0 || bytes + lane.queue[rows].bytes <= MessageWriter.maxBatchBytes)
		) {
			bytes += lane.queue[rows].bytes;
			rows++;
		}

		return lane.queue.splice(0, rows);
	}

	private rejected(e: unknown) {
		this.rejectedSinceLog++;
		this.rejectReason = describe(e);
		const wait = this.lastRejectLog + MessageWriter.logIntervalMs - Date.now();

		if (wait > 0 && !this.stopped) {
			this.rejectTimer ??= setTimeout(() => this.logRejected(), wait).unref();
			return;
		}

		this.logRejected();
	}

	private logRejected() {
		clearTimeout(this.rejectTimer);
		this.rejectTimer = undefined;

		if (this.rejectedSinceLog === 0) {
			return;
		}

		log.error(
			`mariadb: the database refused ${this.rejectedSinceLog} message(s), which were ` +
				`dropped and will be missing from history: ${this.rejectReason}`
		);
		this.lastRejectLog = Date.now();
		this.rejectedSinceLog = 0;
	}
}

function markUnsure(rows: Queued[], e: unknown, after: unknown) {
	if (lostInFlight(e)) {
		const sent = {after};
		rows.forEach((row) => (row.unsure = sent));
	}
}

async function lastId(conn: PoolConnection): Promise<unknown> {
	const rows: {id: unknown}[] = await conn.query("SELECT MAX(id) AS id FROM messages");
	return rows[0]?.id ?? 0;
}

// Only above the id taken before the statement went out: the same line may
// have been stored earlier, by a bot repeating itself or a bouncer's replay.
async function isStored(conn: PoolConnection, row: Queued) {
	const found = await conn.query(
		"SELECT 1 FROM messages WHERE user = ? AND network = ? AND channel = ? AND time = ? " +
			"AND type = ? AND msg = ? AND id > ? LIMIT 1",
		[...row.values.slice(0, 6), row.unsure?.after ?? 0]
	);

	return found.length > 0;
}

function insert(conn: PoolConnection, rows: Queued[]) {
	return conn.query(
		INSERT + rows.map(() => ROW_PLACEHOLDERS).join(", "),
		rows.flatMap((row) => row.values)
	);
}
