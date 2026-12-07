// Bounds on what an IRC server can make irc-framework hold or compute.

import NetTransport from "irc-framework/src/transports/net";
import type {Line} from "./nestedBatches";

// IRCv3 allows 8191 bytes of tags and 512 of message; anything longer is not IRC
const MAX_LINE = 16 * 1024;
// Per connection
const MAX_OPEN_BATCHES = 64;
const MAX_OPEN_LISTS = 20;
const MAX_LIST_LINES = 1000;
// replies waiting for their end numeric, mostly WHOIS of separate nicks
const MAX_OPEN_COLLECTIONS = 64;
// Per user, over all of their networks: a bouncer playing back a large buffer fits
const MAX_HELD_BYTES = 16 * 1024 * 1024;
// and a WHO of a channel with 70,000 members, about 8 MiB; no real network sends more
const MAX_COLLECTED_BYTES = 8 * 1024 * 1024;
// Each connection may hold this much of either whatever the user's other networks
// hold, so one server cannot use the budget up and starve the rest
const RESERVED_BYTES = 1024 * 1024;

// What all of one user's networks make irc-framework hold at once, in bytes of lines
export type IrcBudget = {batchBytes: number; replyBytes: number};

export const newIrcBudget = (): IrcBudget => ({batchBytes: 0, replyBytes: 0});

// Ban, invite and exception list entries and the numeric that ends each list
const LIST_END: Record<string, string> = {"367": "368", "346": "347", "348": "349"};
const LIST_ITEM: Record<string, string> = {"368": "367", "347": "346", "349": "348"};

// irc-framework keeps an unterminated line in memory with no limit
export class BoundedNetTransport extends NetTransport {
	onSocketData(data: Buffer) {
		super.onSocketData(data);

		// only the unterminated tail is left in the buffer here
		if (this.incoming_buffer.length > MAX_LINE) {
			this.overlong();
		}
	}

	emit(event: string | symbol, ...args: any[]) {
		// a complete line that arrived in one chunk can be too long as well
		if (event === "line" && (this.socket?.destroyed || args[0].length > MAX_LINE)) {
			this.overlong();
			return false;
		}

		return super.emit(event, ...args);
	}

	overlong() {
		this.incoming_buffer = Buffer.alloc(0);

		if (this.socket && !this.socket.destroyed) {
			this.debugOut(`inbound line over ${MAX_LINE} bytes, closing`);
			this.close(true);
		}
	}
}

// The <host> <ip> after the last usable "@", as irc-framework's
// /.*@([^ ]+) ([^ ]+).*$/ finds them, without its cubic backtracking
export function parseWhoisHost(text: string): {host: string; ip: string} | null {
	const words = text.split(" ");

	for (let i = words.length - 2; i >= 0; i--) {
		const at = words[i].slice(0, -1).lastIndexOf("@");

		if (at !== -1 && words[i + 1] !== "") {
			return {host: words[i].slice(at + 1), ip: words[i + 1]};
		}
	}

	return null;
}

// <source> 378 <target> <nick> :is connecting from <user>@<host> <ip>
export function whoisHostHandler(command: {params: unknown[]}, handler: any) {
	const nick = command.params[1];
	const last = command.params[command.params.length - 1];

	if (typeof nick !== "string" || typeof last !== "string") {
		return;
	}

	const found = parseWhoisHost(last);

	if (found) {
		const cache = handler.cache("whois." + nick.toLowerCase());
		cache.actual_hostname = found.host;
		cache.actual_ip = found.ip;
	}
}

type Named = (params: string[], kind: string, index: number) => string | undefined;
type Belongs = (params: string[], named: Named) => string | undefined;

// Keyed exactly as irc-framework keys its caches: channels by the network's
// casemapping, nicks by plain toLowerCase, the monitor list by its first parameter
const byNick = (kind: string) => (params: string[]) =>
	typeof params[1] === "string" ? kind + " " + params[1].toLowerCase() : undefined;
const whois = byNick("whois");
const whowas = byNick("whowas");
const monitor = (params: string[]) =>
	typeof params[0] === "string" ? "monitor " + params[0] : undefined;

// The replies irc-framework collects until an end numeric, and what each belongs to.
// Its channel list is left out: it hands that on every 50 entries.
const COLLECTED: Record<string, Belongs> = {
	"353": (params, named) => named(params, "names", 2),
	"352": () => "who",
	"354": () => "who",
	"375": () => "motd",
	"372": () => "motd",
	"720": () => "oper motd",
	"721": () => "oper motd",
	"371": () => "info",
	"364": () => "links",
	"704": () => "help",
	"705": () => "help",
	"732": monitor,
	// a WHOWAS entry is kept apart from the WHOIS one, and only 369 ends it
	"314": whowas,
	...Object.fromEntries(
		[
			"276",
			"307",
			"310",
			"311",
			"312",
			"313",
			"317",
			"319",
			"320",
			"330",
			"335",
			"338",
			"344",
			"378",
			"379",
			"406",
			"569",
			"671",
		].map((numeric) => [numeric, whois])
	),
};

// 369 ends both a WHOWAS entry and the WHOIS one it fills
const COLLECTION_ENDS: Record<string, Belongs[]> = {
	"366": [(params, named) => named(params, "names", 1)],
	"315": [() => "who"],
	"376": [() => "motd"],
	"722": [() => "oper motd"],
	"374": [() => "info"],
	"365": [() => "links"],
	"706": [() => "help"],
	"733": [monitor],
	"318": [whois],
	"369": [whois, whowas],
};

type Batch = {
	type: string;
	bytes: number;
	dropped: number;
	// BATCH lines held inside it, which irc-framework runs when it ends
	nested: {ref: string; type: string}[];
};

// irc-framework holds every line of an open batch until the batch ends, every list
// entry until the list ends and every reply below until its end numeric, with no
// cap or expiry. admit returns false for a line that must not reach it; release
// gives this connection's share of the user's budget back once irc-framework has
// dropped its caches or the network is gone.
export function createLineGuard(
	lower: (name: string) => string,
	warn: (text: string) => void,
	budget: IrcBudget
) {
	const batches = new Map<string, Batch>();
	const lists = new Map<string, number>(); // open list -> entries held
	const collections = new Map<string, number>(); // open reply -> bytes held
	// this connection's part of the budget
	let held = 0;
	let collected = 0;

	const hold = (bytes: number) => {
		held += bytes;
		budget.batchBytes += bytes;
	};

	const collect = (bytes: number) => {
		collected += bytes;
		budget.replyBytes += bytes;
	};

	// nested batch starts held in open batches, each one a batch to come
	let pendingOpens = 0;
	let collectionsWarned = false;

	const named = (params: string[], kind: string, index: number) =>
		typeof params[index] === "string" ? kind + " " + lower(params[index]) : undefined;

	const discard = (id: string) => {
		const batch = batches.get(id);

		if (batch) {
			hold(-batch.bytes);
			pendingOpens -= batch.nested.filter(({ref}) => ref[0] === "+").length;
			batches.delete(id);
		}

		return batch;
	};

	const open = (id: string, type: string) => {
		discard(id);
		batches.set(id, {type, bytes: 0, dropped: 0, nested: []});
	};

	const close = (id: string) => {
		const batch = discard(id);

		if (!batch) {
			return;
		}

		if (batch.dropped > 0) {
			warn(
				`dropped ${batch.dropped} lines of a ${batch.type} batch past ${
					MAX_HELD_BYTES / 1024 / 1024
				} MiB`
			);
		}

		// a multiline batch is joined into one message; any other runs its lines
		if (batch.type === "draft/multiline") {
			return;
		}

		for (const {ref, type} of batch.nested) {
			if (ref[0] === "+") {
				open(ref.slice(1), type);
			} else {
				close(ref.slice(1));
			}
		}
	};

	const refuseCollected = () => {
		if (!collectionsWarned) {
			collectionsWarned = true;
			warn("dropped reply lines past the limit for lists and replies still waiting to end");
		}

		return false;
	};

	const admit = function (line: Line, rawLine: string): boolean {
		const params = line.params;

		if (!Array.isArray(params)) {
			return true;
		}

		const command = line.command;

		// irc-framework would only run these when the batch ends, out of step with what
		// is counted here. Labeled replies are unwrapped before this, and history,
		// playback and netsplit batches never carry them.
		if (
			line.tags?.batch !== undefined &&
			(LIST_END[command] ||
				LIST_ITEM[command] ||
				COLLECTED[command] ||
				COLLECTION_ENDS[command])
		) {
			return false;
		}

		const size = Math.max(
			rawLine.length,
			params.reduce((total, param) => total + String(param).length, 0)
		);

		const channel = params[1];

		if (typeof channel === "string" && LIST_END[line.command]) {
			const key = line.command + " " + lower(channel);
			const count = lists.get(key) ?? 0;

			if (count >= MAX_LIST_LINES || (count === 0 && lists.size >= MAX_OPEN_LISTS)) {
				return refuseCollected();
			}

			lists.set(key, count + 1);
		} else if (typeof channel === "string" && LIST_ITEM[line.command]) {
			lists.delete(LIST_ITEM[line.command] + " " + lower(channel));
		}

		const item = COLLECTED[line.command]?.(params, named);

		if (item !== undefined) {
			const bytes = collections.get(item);

			if (
				(collected + size > RESERVED_BYTES &&
					budget.replyBytes + size > MAX_COLLECTED_BYTES) ||
				(bytes === undefined && collections.size >= MAX_OPEN_COLLECTIONS)
			) {
				return refuseCollected();
			}

			collections.set(item, (bytes ?? 0) + size);
			collect(size);
		}

		for (const belongs of COLLECTION_ENDS[line.command] ?? []) {
			const ended = belongs(params, named);

			if (ended !== undefined) {
				collect(-(collections.get(ended) ?? 0));
				collections.delete(ended);
			}
		}

		const ref = line.command === "BATCH" ? params[0] : undefined;
		const id = typeof ref === "string" && ref.length > 1 ? ref.slice(1) : undefined;
		const outer = line.tags?.batch;

		// irc-framework holds any line tagged with an open batch, a BATCH line too, and
		// drops one whose batch is not open; such a line opens or closes nothing now
		if (outer !== undefined) {
			const batch = batches.get(outer);

			if (!batch) {
				return true;
			}

			if (held + size > RESERVED_BYTES && budget.batchBytes + size > MAX_HELD_BYTES) {
				batch.dropped++;
				return false;
			}

			if (id !== undefined && ref![0] === "+") {
				if (batches.size + pendingOpens >= MAX_OPEN_BATCHES) {
					return false;
				}

				pendingOpens++;
			}

			if (id !== undefined) {
				batch.nested.push({ref: ref!, type: String(params[1])});
			}

			batch.bytes += size;
			hold(size);
			return true;
		}

		if (id !== undefined && ref![0] === "+") {
			discard(id);

			if (batches.size + pendingOpens >= MAX_OPEN_BATCHES) {
				// without a batch start, irc-framework ignores the batch's lines too
				return false;
			}

			open(id, String(params[1]));
		} else if (id !== undefined) {
			close(id);
		}

		return true;
	};

	const release = () => {
		hold(-held);
		collect(-collected);
		batches.clear();
		lists.clear();
		collections.clear();
		pendingOpens = 0;
	};

	return {admit, release};
}
