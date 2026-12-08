import {expect} from "chai";
import {vi} from "vitest";

// Workers that answer only pages containing "fast", and exit only when told to
const {workers} = vi.hoisted(() => ({workers: [] as any[]}));

vi.mock("worker_threads", async () => {
	const {EventEmitter} = await import("events");

	class FakeWorker extends EventEmitter {
		calls: string[] = [];
		terminated = false;

		constructor() {
			super();
			workers.push(this);
			setImmediate(() => this.emit("message", "ready"));
		}

		on(event: string, listener: (...args: any[]) => void) {
			this.calls.push(`on ${event}`);
			return super.on(event, listener);
		}

		unref() {
			this.calls.push("unref");
		}

		ref() {
			this.calls.push("ref");
		}

		postMessage(html: string) {
			if (html.includes("fast")) {
				setImmediate(() => this.emit("message", {title: html}));
			}
		}

		terminate() {
			this.terminated = true;
			return Promise.resolve(0);
		}
	}

	return {Worker: FakeWorker};
});

import {parseHtmlMeta} from "../../server/plugins/htmlMeta";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("preview worker pool", function () {
	beforeEach(function () {
		vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
	});

	afterEach(function () {
		vi.useRealTimers();
	});

	it("unrefs a worker once idle, after its listeners are attached", async function () {
		await parseHtmlMeta(Buffer.from("fast one"));
		await settle();
		const calls: string[] = workers[0].calls;

		expect(calls.indexOf("on message")).to.be.at.least(0);
		expect(calls.lastIndexOf("unref")).to.be.above(calls.indexOf("on message"));
		expect(calls.lastIndexOf("unref")).to.be.above(calls.lastIndexOf("ref"));
	});

	it("closes a worker that has been idle for a minute", async function () {
		await parseHtmlMeta(Buffer.from("fast two"));
		const idle = workers.filter((worker) => !worker.terminated);

		vi.advanceTimersByTime(59 * 1000);
		expect(idle.some((worker) => worker.terminated)).to.be.false;

		vi.advanceTimersByTime(2 * 1000);
		expect(idle.every((worker) => worker.terminated)).to.be.true;

		idle.forEach((worker) => {
			worker.emit("exit");
		});
	});

	it("never hands a page to a worker it is killing", async function () {
		workers.length = 0;
		const slow = Array.from({length: 4}, (_, i) => parseHtmlMeta(Buffer.from(`slow ${i}`)));
		const fast = parseHtmlMeta(Buffer.from("fast three"));
		await settle();
		await settle();

		const busy = [...workers];
		vi.advanceTimersByTime(2000);
		expect(busy.every((worker) => worker.terminated)).to.be.true;

		// An answer that arrives between being killed and exiting
		busy[0].emit("message", {title: "late"});
		busy.forEach((worker) => {
			worker.emit("exit");
		});
		await settle();
		await settle();

		expect((await fast)?.title).to.equal("fast three");
		expect((await Promise.all(slow)).map((meta) => meta?.title ?? null)).to.deep.equal([
			"late",
			null,
			null,
			null,
		]);
	});
});
