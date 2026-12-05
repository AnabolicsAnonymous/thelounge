import {expect} from "chai";
import {afterEach, beforeEach, describe, it} from "vitest";
import sinon from "ts-sinon";

import log from "../../../server/log";
import {MessageWriter, type MessageRow} from "../../../server/plugins/messageStorage/mariadbWriter";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function row(text: string, channel = "#a", user = "A"): MessageRow {
	return [user, "net", channel, 1, "message", JSON.stringify({text}), null, text];
}

function sqlError(errno: number, extra: Record<string, unknown> = {}) {
	return Object.assign(new Error(`error ${errno}`), {errno, ...extra});
}

// Stands in for a mariadb pool: records every statement by the texts it carries,
// and lets `behaviour` throw to fail one.
function fakePool(behaviour: (texts: string[]) => void = () => undefined) {
	let gate = Promise.resolve();
	const pool = {
		statements: [] as string[][],
		written: [] as string[],
		// Connections wait until the returned function is called.
		hold() {
			let open!: () => void;
			gate = new Promise<void>((resolve) => (open = () => resolve()));
			return open;
		},
		async getConnection() {
			await gate;
			return {
				query(sql: string, params: unknown[]) {
					return Promise.resolve().then(() => {
						// A row's id is its place in `written`, from 1.
						if (sql.startsWith("SELECT MAX")) {
							return [{id: pool.written.length || null}];
						}

						if (sql.startsWith("SELECT")) {
							const {text} = JSON.parse(params[5] as string);
							const after = params[6] as number;
							return pool.written.some((t, i) => t === text && i >= after) ? [1] : [];
						}

						const texts = params.filter((_, i) => i % 8 === 7) as string[];
						pool.statements.push(texts);
						behaviour(texts);
						pool.written.push(...texts);
						return {insertId: pool.written.length - texts.length + 1};
					});
				},
				release: () => Promise.resolve(),
			};
		},
	};
	return pool;
}

function writerFor(pool: ReturnType<typeof fakePool>) {
	return new MessageWriter(pool as any, 1);
}

function addAll(writer: MessageWriter, texts: string[]) {
	return Promise.all(texts.map((text) => writer.add(row(text), 100, {})));
}

describe("MessageWriter", function () {
	const defaults = {...MessageWriter};
	let errorStub: sinon.SinonStub<string[], void>;
	let infoStub: sinon.SinonStub<string[], void>;

	const logged = () => errorStub.args.map((a) => String(a[0]));
	const refusals = () =>
		logged()
			.map((line) => /refused (\d+) message/.exec(line)?.[1])
			.filter(Boolean)
			.map(Number);

	beforeEach(function () {
		errorStub = sinon.stub(log, "error");
		infoStub = sinon.stub(log, "info");
		MessageWriter.retryMinMs = 1;
		MessageWriter.retryMaxMs = 5;
	});

	afterEach(function () {
		Object.assign(MessageWriter, defaults);
		errorStub.restore();
		infoStub.restore();
	});

	it("writes queued rows in one statement", async function () {
		const pool = fakePool();
		await addAll(writerFor(pool), ["r0", "r1", "r2"]);

		expect(pool.statements).to.deep.equal([["r0", "r1", "r2"]]);
	});

	it("retries rows after a transient error and keeps their order", async function () {
		let failures = 1;
		const pool = fakePool(() => {
			if (failures-- > 0) {
				throw sqlError(1213, {code: "ER_LOCK_DEADLOCK"});
			}
		});
		const texts = ["r0", "r1", "r2", "r3", "r4"];
		await addAll(writerFor(pool), texts);

		expect(pool.written).to.deep.equal(texts);
		expect(refusals()).to.be.empty;
		expect(logged().join("\n")).to.include("will be retried");
	});

	it("does not store a statement twice when its connection dies after the commit", async function () {
		let failures = 1;
		const pool = fakePool((texts) => {
			if (failures-- > 0) {
				pool.written.push(...texts);
				throw sqlError(-104, {code: "ECONNRESET", fatal: true});
			}
		});
		const writer = writerFor(pool);
		const texts = ["r0", "r1", "r2", "r3"];
		await addAll(writer, texts);
		await addAll(writer, ["r4"]);

		expect(pool.written).to.deep.equal([...texts, "r4"]);
	});

	it("sends a statement again when its connection died before the commit", async function () {
		let failures = 1;
		const pool = fakePool(() => {
			if (failures-- > 0) {
				throw sqlError(-104, {code: "ECONNRESET", fatal: true});
			}
		});
		const texts = ["r0", "r1", "r2", "r3"];
		await addAll(writerFor(pool), texts);

		expect(pool.written).to.deep.equal(texts);
	});

	it("sends a lost statement again when its first row repeats a stored one", async function () {
		let failures = 1;
		const pool = fakePool((texts) => {
			if (texts.length > 1 && failures-- > 0) {
				throw sqlError(-104, {code: "ECONNRESET", fatal: true});
			}
		});
		const writer = writerFor(pool);
		await addAll(writer, ["r0", "r1"]);
		await addAll(writer, ["r1", "r2"]);
		await addAll(writer, ["r2"]);
		await addAll(writer, ["r2", "r3"]);

		expect(pool.written).to.deep.equal(["r0", "r1", "r1", "r2", "r2", "r2", "r3"]);
	});

	it("drops only the rows the database refuses", async function () {
		const pool = fakePool((texts) => {
			if (texts.some((text) => text.startsWith("bad"))) {
				throw sqlError(1406, {code: "ER_DATA_TOO_LONG"});
			}
		});
		const writer = writerFor(pool);
		await addAll(writer, ["r0", "bad1", "r1", "bad2", "r2"]);

		expect(pool.written).to.deep.equal(["r0", "r1", "r2"]);
		// The whole batch, then each row on its own.
		expect(pool.statements).to.have.lengthOf(6);
		expect(refusals()).to.deep.equal([1]);

		writer.stop();
		expect(refusals()).to.deep.equal([1, 1]);
		expect(logged().join("\n")).to.include("ER_DATA_TOO_LONG 1406");
		expect(logged().join("\n")).to.not.include("bad");
	});

	it("logs refusals held back by the log interval once it ends", async function () {
		MessageWriter.logIntervalMs = 50;
		const pool = fakePool((texts) => {
			if (texts.some((text) => text.startsWith("bad"))) {
				throw sqlError(1406, {code: "ER_DATA_TOO_LONG"});
			}
		});
		await addAll(writerFor(pool), ["bad1", "bad2", "bad3", "r0"]);

		expect(refusals()).to.deep.equal([1]);
		await sleep(100);
		expect(refusals()).to.deep.equal([1, 2]);
	});

	it("halves a statement that keeps failing and restores it after a success", async function () {
		const pool = fakePool((texts) => {
			if (texts.length > 2) {
				throw sqlError(1153, {code: "ER_NET_PACKET_TOO_LARGE", fatal: true});
			}
		});
		const texts = Array.from({length: 8}, (_, i) => `r${i}`);
		await addAll(writerFor(pool), texts);

		expect(pool.written).to.deep.equal(texts);
		expect(pool.statements.map((s) => s.length).slice(0, 4)).to.deep.equal([8, 4, 2, 6]);
		expect(refusals()).to.be.empty;
	});

	it("drops a row too large to send on its own", async function () {
		const pool = fakePool((texts) => {
			if (texts.includes("huge")) {
				throw sqlError(1153, {code: "ER_NET_PACKET_TOO_LARGE", fatal: true});
			}
		});
		await addAll(writerFor(pool), ["r0", "huge", "r1"]);

		expect(pool.written).to.deep.equal(["r0", "r1"]);
		expect(refusals()).to.deep.equal([1]);
		expect(logged().join("\n")).to.include("ER_NET_PACKET_TOO_LARGE 1153");
	});

	for (const errno of [1030, 1047, 1054, 1142, 1146, 1317, 1792, 1874]) {
		it(`waits out error ${errno} instead of dropping rows`, async function () {
			let failures = 3;
			const pool = fakePool(() => {
				if (failures-- > 0) {
					throw sqlError(errno);
				}
			});
			const texts = ["r0", "r1", "r2"];
			await addAll(writerFor(pool), texts);

			expect(pool.written).to.deep.equal(texts);
			expect(refusals()).to.be.empty;
		});
	}

	it("settles a channel only once its rows are written, whatever is discarded", async function () {
		const pool = fakePool();
		const writer = writerFor(pool);
		const release = pool.hold();
		const a = {};
		const b = {};
		void writer.add(row("b1", "#b", "B"), 100, b);
		void writer.add(row("a1", "#a", "A"), 100, a);
		let settled = false;
		void writer.settled("B", "net", "#b").then(() => (settled = true));

		expect(writer.discard(a)).to.deep.equal({dropped: 1, writing: 0});
		await sleep(10);
		expect(settled).to.be.false;

		release();
		await writer.settled("B", "net", "#b");
		expect(pool.written).to.deep.equal(["b1"]);
	});

	it("waits for every lane to drain", async function () {
		const pool = fakePool();
		const writer = new MessageWriter(pool as any, 2);
		const release = pool.hold();
		const texts = Array.from({length: 20}, (_, i) => `r${i}`);

		for (const text of texts) {
			void writer.add(row(text, `#${text}`), 100, {});
		}

		let drained = false;
		void writer.drained().then(() => (drained = true));
		await sleep(10);
		expect(drained).to.be.false;

		release();
		await writer.drained();
		expect(pool.written).to.have.members(texts);
	});

	it("logs how many rows a full queue dropped when stopped", async function () {
		MessageWriter.maxQueuedBytes = 1000;
		const pool = fakePool();
		const writer = writerFor(pool);
		const release = pool.hold();

		await Promise.race([addAll(writer, ["r0", "r1", "r2", "r3", "r4"]), sleep(10)]);
		expect(logged().join("\n")).to.include("DROPPED");

		writer.stop();
		release();
		expect(logged().join("\n")).to.include("3 messages were dropped");
	});
});
