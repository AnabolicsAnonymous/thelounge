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

type Queued = {
	values: MessageRow;
	bytes: number;
	owner: object;
	done: () => void;
};

type Lane = {
	queue: Queued[];
	writing: Queued[];
	running: boolean;
	// Settles once every row queued so far on this lane has.
	tail: Promise<void>;
};

const INSERT = "INSERT INTO messages(user, network, channel, time, type, msg, msgid, text) VALUES ";
const ROW_PLACEHOLDERS = "(?, ?, ?, ?, ?, ?, ?, ?)";

// Errors that say nothing about the rows themselves: the database is down,
// restarting, out of space, read-only or busy. The rows wait and go again.
const RETRY_ERRNOS = new Set([
	1021, 1037, 1040, 1041, 1053, 1114, 1203, 1205, 1213, 1290, 1836, 1927, 1969, 4031, 45028,
]);

function isTransient(e: any): boolean {
	return (
		e?.fatal === true ||
		RETRY_ERRNOS.has(e?.errno) ||
		// Node's own socket errors carry a negative errno.
		(typeof e?.errno === "number" && e.errno < 0)
	);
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
	// Some 50,000 ordinary messages, minutes of backlog at hundreds a second,
	// and on the order of 100 MB of heap once JavaScript's overhead is counted.
	static maxQueuedBytes = 32 * 1024 * 1024;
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
	// Set while the queue is full; cleared once it drains to half.
	private overflowDropped: number | null = null;

	constructor(private pool: Pool, lanes: number) {
		this.lanes = Array.from({length: lanes}, () => ({
			queue: [],
			writing: [],
			running: false,
			tail: Promise.resolve(),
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

		if (this.overflowDropped !== null) {
			log.error(
				`mariadb: storing messages again; ${this.overflowDropped} were dropped because ` +
					"the database could not keep up"
			);
			this.overflowDropped = null;
		}

		const lane = this.laneFor(values[0], values[1], values[2]);
		let done!: () => void;
		const written = new Promise<void>((resolve) => (done = resolve));

		lane.queue.push({values, bytes: cost, owner, done});
		lane.tail = written;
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
		const batch = this.take(lane);
		lane.writing = batch;

		try {
			// Everything waiting was discarded meanwhile.
			if (batch.length === 0) {
				return undefined;
			}

			try {
				await insert(conn, batch);
				this.finish(batch);
				return undefined;
			} catch (e) {
				if (isTransient(e)) {
					lane.queue.unshift(...batch);
					return e;
				}
			}

			// One bad row fails the whole statement; find it so the rest are kept.
			for (let i = 0; i < batch.length; i++) {
				try {
					await insert(conn, [batch[i]]);
				} catch (e) {
					if (isTransient(e)) {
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
			rows < MessageWriter.maxBatchRows &&
			(rows === 0 || bytes + lane.queue[rows].bytes <= MessageWriter.maxBatchBytes)
		) {
			bytes += lane.queue[rows].bytes;
			rows++;
		}

		return lane.queue.splice(0, rows);
	}

	private rejected(e: unknown) {
		this.rejectedSinceLog++;

		if (Date.now() - this.lastRejectLog < MessageWriter.logIntervalMs) {
			return;
		}

		log.error(
			`mariadb: the database refused ${this.rejectedSinceLog} message(s), which were ` +
				`dropped and will be missing from history: ${describe(e)}`
		);
		this.lastRejectLog = Date.now();
		this.rejectedSinceLog = 0;
	}
}

function insert(conn: PoolConnection, rows: Queued[]) {
	return conn.query(
		INSERT + rows.map(() => ROW_PLACEHOLDERS).join(", "),
		rows.flatMap((row) => row.values)
	);
}
