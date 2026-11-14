import type {IrcEventHandler} from "../../client";
import type Chan from "../../models/chan";
import type Msg from "../../models/msg";
import type Network from "../../models/network";
import {MessageType} from "../../../shared/types/msg";
import {ChanType} from "../../../shared/types/chan";

// https://ircv3.net/specs/extensions/chathistory
const PAGE_SIZE = 100;
const REPLY_TIMEOUT = 30 * 1000;
const HISTORY_TYPES = new Set([MessageType.MESSAGE, MessageType.ACTION, MessageType.NOTICE]);

export type OlderHistoryReply = (messages: Msg[], exhausted: boolean) => void;

type Pending = {
	older?: {reply: OlderHistoryReply; limit: number};
	timer: ReturnType<typeof setTimeout>;
};

// Requests are answered in order, one batch each, so a FIFO per target is
// enough to tell a scrollback page from a reconnect gap fill.
const pendingByNetwork = new WeakMap<Network, Map<string, Pending[]>>();

// While an older page is being received its messages are collected here
// instead of being appended to the live end of the channel.
const collecting = new WeakMap<Chan, {messages: Msg[]; received: number}>();

// Whether a replayed message is already shown or already in the page being received
export function isKnownHistory(chan: Chan, msgid: string) {
	return (
		chan.messages.some((m) => m.msgid === msgid) ||
		!!collecting.get(chan)?.messages.some((m) => m.msgid === msgid)
	);
}

// Returns true when the message belongs to an older page being received.
// Duplicates are passed as null: they still count towards a full page.
export function collectOlderHistory(chan: Chan, msg: Msg | null) {
	const sink = collecting.get(chan);

	if (!sink) {
		return false;
	}

	sink.received++;

	// The server decides how much it sends; keep no more than a page's worth.
	if (msg && sink.messages.length < PAGE_SIZE) {
		sink.messages.push(msg);
	}

	return true;
}

function isUsable(network: Network) {
	const cap = network.irc?.network.cap;
	return !!network.irc?.connected && !!cap?.isEnabled("draft/chathistory");
}

function pageSize(network: Network) {
	const options = network.irc!.network.options as Record<string, unknown>;
	const max = parseInt(String(options.CHATHISTORY ?? options["DRAFT/CHATHISTORY"] ?? 0), 10);
	return max > 0 ? Math.min(max, PAGE_SIZE) : PAGE_SIZE;
}

function pendingFor(network: Network, target: string) {
	let byTarget = pendingByNetwork.get(network);

	if (!byTarget) {
		byTarget = new Map();
		pendingByNetwork.set(network, byTarget);
	}

	const key = target.toLowerCase();
	let queue = byTarget.get(key);

	if (!queue) {
		queue = [];
		byTarget.set(key, queue);
	}

	return queue;
}

function settle(entry: Pending | undefined, messages: Msg[] = [], received = 0) {
	if (!entry) {
		return;
	}

	clearTimeout(entry.timer);
	entry.older?.reply(messages, received < entry.older.limit);
}

function send(
	network: Network,
	chan: Chan,
	subcommand: string,
	selector: string,
	older?: OlderHistoryReply
) {
	const limit = pageSize(network);
	const queue = pendingFor(network, chan.name);
	const entry: Pending = {
		older: older && {reply: older, limit},
		timer: setTimeout(() => {
			const index = queue.indexOf(entry);

			if (index !== -1) {
				queue.splice(index, 1);
				settle(entry);
			}
		}, REPLY_TIMEOUT),
	};

	queue.push(entry);
	network.irc!.raw("CHATHISTORY", subcommand, chan.name, selector, String(limit));
}

// Fill whatever was missed while disconnected, or seed an empty window.
export function requestNewerHistory(network: Network, chan: Chan) {
	// A bouncer replays through znc.in/playback instead
	if (
		!isUsable(network) ||
		!chan.isLoggable() ||
		network.irc!.network.cap.isEnabled("znc.in/playback")
	) {
		return;
	}

	const newest = chan.messages.findLast((m) => HISTORY_TYPES.has(m.type));

	if (newest) {
		send(network, chan, "AFTER", `timestamp=${newest.time.toISOString()}`);
	} else {
		send(network, chan, "LATEST", "*");
	}
}

// Ask the server for the page before the oldest message we hold. Returns
// false when the server cannot provide one, so the caller answers right away.
export function requestOlderHistory(network: Network, chan: Chan, reply: OlderHistoryReply) {
	if (!isUsable(network) || !chan.isLoggable()) {
		return false;
	}

	const oldest = chan.messages.find((m) => HISTORY_TYPES.has(m.type));

	if (oldest) {
		send(network, chan, "BEFORE", `timestamp=${oldest.time.toISOString()}`, reply);
	} else {
		send(network, chan, "LATEST", "*", reply);
	}

	return true;
}

export default <IrcEventHandler>function (irc, network) {
	const client = this;
	const receiving = new Map<string, {chan: Chan; entry: Pending}>();

	irc.on("join", function (data) {
		if (data.nick !== irc.user.nick) {
			return;
		}

		const chan = network.getChannel(data.channel);

		if (chan) {
			requestNewerHistory(network, chan);
		}
	});

	irc.on("registered", function () {
		let delay = 500;

		for (const chan of network.channels) {
			if (chan.type === ChanType.QUERY) {
				// Paced, since servers kill clients that send many lines at once
				setTimeout(() => requestNewerHistory(network, chan), delay);
				delay += 500;
			}
		}
	});

	irc.on("batch start chathistory", function (batch) {
		const target = batch.params?.[0];

		if (typeof target !== "string" || !target) {
			return;
		}

		const entry = pendingFor(network, target).shift();
		const chan = network.getChannel(target);

		if (!entry) {
			return;
		}

		if (!entry.older || !chan) {
			settle(entry);
			return;
		}

		collecting.set(chan, {messages: [], received: 0});
		receiving.set(batch.id, {chan, entry});
	});

	irc.on("batch end chathistory", function (batch) {
		const active = receiving.get(batch.id);

		if (!active) {
			return;
		}

		receiving.delete(batch.id);

		const {messages, received} = collecting.get(active.chan) ?? {messages: [], received: 0};
		collecting.delete(active.chan);

		for (const msg of messages) {
			msg.id = client.idMsg++;
		}

		active.chan.messages = messages.concat(active.chan.messages);
		settle(active.entry, messages, received);
	});

	irc.on("standard reply", function (data) {
		// FAIL CHATHISTORY <code> <subcommand> <target> ...: that request gets no batch
		if (data.type !== "FAIL" || data.command !== "CHATHISTORY") {
			return;
		}

		const target = data.context?.[1];

		if (typeof target === "string" && target) {
			settle(pendingFor(network, target).shift());
		}
	});

	irc.on("socket close", function () {
		const byTarget = pendingByNetwork.get(network);
		pendingByNetwork.delete(network);
		byTarget?.forEach((queue) => queue.forEach((entry) => settle(entry)));
	});
};
