import {Worker} from "worker_threads";

export type HtmlMeta = {
	ogType: string;
	video: {type: string; url: string}[];
	audio: {type: string; url: string}[];
	title: string;
	description: string;
	image: string;
};

// HTML parsing can take seconds on hostile markup and cannot be interrupted on
// the main thread, so it runs in workers, and one that takes too long is killed
const MAX_HTML_BYTES = 512 * 1024;
const PARSE_TIMEOUT_MS = 2000;
const MAX_WORKERS = 4;
const MAX_WAITING = 100;

// Plain JavaScript, so it runs the same from the TypeScript sources and from dist.
// cheerio is loaded once per worker, before it reports ready.
const workerSource = `
const {parentPort, workerData} = require("worker_threads");
const cheerio = require(workerData.cheerio);
parentPort.on("message", (html) => {
	const $ = cheerio.load(html);
	const content = (selector, name = "content") => $(selector).attr(name) || "";
	const media = (type) => {
		const urls = $('meta[property="og:' + type + '"]');
		return $('meta[property="og:' + type + ':type"]')
			.toArray()
			.map((el, i) => ({type: $(el).attr("content") || "", url: $(urls.get(i)).attr("content") || ""}));
	};
	parentPort.postMessage({
		ogType: content('meta[property="og:type"]'),
		video: media("video"),
		audio: media("audio"),
		title: content('meta[property="og:title"]') || $("head > title, title").first().text() || "",
		description:
			content('meta[property="og:description"]') || content('meta[name="description"]'),
		image:
			content('meta[property="og:image"]') ||
			content('meta[name="twitter:image:src"]') ||
			content('link[rel="image_src"]', "href"),
	});
});
parentPort.postMessage("ready");
`;

type Job = {html: string; resolve: (meta: HtmlMeta | null) => void};
type PoolWorker = {
	worker: Worker;
	ready: boolean;
	// being terminated: takes no job, and is not a worker that failed to start
	retiring?: boolean;
	job?: Job;
	timer?: NodeJS.Timeout;
	idle?: NodeJS.Timeout;
};

// A worker holds about 30 MiB, so none is kept once previews stop
const IDLE_MS = 60 * 1000;

const pool: PoolWorker[] = [];
const queue: Job[] = [];

function finish(entry: PoolWorker, meta: HtmlMeta | null) {
	const job = entry.job;

	if (job) {
		clearTimeout(entry.timer);
		entry.job = undefined;
		job.resolve(meta);
	}
}

function retire(entry: PoolWorker) {
	entry.ready = false;
	entry.retiring = true;
	clearTimeout(entry.idle);
	void entry.worker.terminate();
}

// Nothing can be parsed now, so nothing waits for it either
function failQueued() {
	for (const job of queue.splice(0)) {
		job.resolve(null);
	}
}

function spawn() {
	let worker: Worker;

	try {
		worker = new Worker(workerSource, {
			eval: true,
			workerData: {cheerio: require.resolve("cheerio")},
		});
	} catch {
		return false;
	}

	const entry: PoolWorker = {worker, ready: false};
	pool.push(entry);

	worker.on("message", (message: HtmlMeta | "ready") => {
		if (message === "ready") {
			entry.ready = true;
		} else {
			finish(entry, message);
		}

		next();
	});
	worker.on("error", () => {
		// followed by "exit"
	});
	worker.once("exit", () => {
		pool.splice(pool.indexOf(entry), 1);
		finish(entry, null);

		clearTimeout(entry.idle);

		// a worker that cannot even start would fail again if replaced right away
		if (!entry.retiring && !entry.ready && !pool.some((other) => other.ready)) {
			failQueued();
		}

		next();
	});

	return true;
}

function next() {
	for (const entry of pool) {
		if (!entry.ready || entry.job) {
			continue;
		}

		const job = queue.shift();

		// An idle worker must not keep the process running, a busy one must. This
		// follows the listeners, as adding a message listener refs a worker again.
		if (!job) {
			entry.worker.unref();
			entry.idle ??= setTimeout(() => retire(entry), IDLE_MS).unref();
			continue;
		}

		entry.worker.ref();
		clearTimeout(entry.idle);
		entry.idle = undefined;
		entry.job = job;
		entry.timer = setTimeout(() => retire(entry), PARSE_TIMEOUT_MS).unref();
		entry.worker.postMessage(job.html);
	}

	const starting = pool.filter((entry) => !entry.ready && !entry.retiring).length;

	for (let i = starting; i < queue.length && pool.length < MAX_WORKERS; i++) {
		if (!spawn()) {
			if (pool.length === 0) {
				failQueued();
			}

			return;
		}
	}
}

// null when the page could not be parsed in time
export function parseHtmlMeta(html: Buffer): Promise<HtmlMeta | null> {
	if (queue.length >= MAX_WAITING) {
		return Promise.resolve(null);
	}

	return new Promise((resolve) => {
		queue.push({html: html.subarray(0, MAX_HTML_BYTES).toString(), resolve});
		next();
	});
}
