import IrcFramework from "irc-framework";
import type {IrcEventHandler} from "../../client";
import type Chan from "../../models/chan";
import type Msg from "../../models/msg";
import type Network from "../../models/network";
import {MessageType} from "../../../shared/types/msg";
import {ChanType} from "../../../shared/types/chan";

// https://ircv3.net/specs/extensions/chathistory
const PAGE_SIZE = 100;
const TARGETS_LIMIT = 50;
const REPLY_TIMEOUT = 30 * 1000;
const HISTORY_TYPES = new Set([MessageType.MESSAGE, MessageType.ACTION, MessageType.NOTICE]);

export type OlderHistoryReply = (messages: Msg[], exhausted: boolean) => void;

type Pending = {
	older?: {reply: OlderHistoryReply; limit: number};
	label?: string;
	timer: ReturnType<typeof setTimeout>;
};

// Requests are answered in order, one batch each, so a FIFO per target is
// enough to tell a scrollback page from a reconnect gap fill. With
// labeled-response the label decides instead, so a batch nobody asked for
// (such as on-join playback) is never taken for a reply.
const pendingByNetwork = new WeakMap<Network, Map<string, Pending[]>>();
let labelCounter = 0;

// Returns the label the command was sent with, if the server echoes labels
function sendCommand(network: Network, ...params: string[]) {
	const irc = network.irc!;

	if (!irc.network.cap.isEnabled("labeled-response")) {
		irc.raw("CHATHISTORY", ...params);
		return undefined;
	}

	const message = new IrcFramework.Message("CHATHISTORY", ...params);
	const label = `ch${(labelCounter = (labelCounter + 1) % 1e6)}`;
	message.tags.label = label;
	(irc.raw as (message: unknown) => void)(message);
	return label;
}

function takePending(network: Network, target: string, label: unknown) {
	const queue = pendingFor(network, target);
	const index = queue.findIndex((entry) => entry.label === (label || undefined));
	return index === -1 ? undefined : queue.splice(index, 1)[0];
}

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
	target: string,
	subcommand: string,
	selector: string,
	older?: OlderHistoryReply
) {
	const limit = pageSize(network);
	const queue = pendingFor(network, target);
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
	entry.label = sendCommand(network, subcommand, target, selector, String(limit));
}

// A bouncer replays through znc.in/playback instead
function canFetchNewer(network: Network) {
	return isUsable(network) && !network.irc!.network.cap.isEnabled("znc.in/playback");
}

// Fill whatever was missed while disconnected, or seed an empty window.
export function requestNewerHistory(network: Network, chan: Chan) {
	if (!canFetchNewer(network) || !chan.isLoggable()) {
		return;
	}

	const newest = chan.messages.findLast((m) => HISTORY_TYPES.has(m.type));

	if (newest) {
		send(network, chan.name, "AFTER", `timestamp=${newest.time.toISOString()}`);
	} else {
		send(network, chan.name, "LATEST", "*");
	}
}

// The newest message held on this network, roughly when we were last connected
function lastSeen(network: Network) {
	let newest = 0;

	for (const chan of network.channels) {
		// Lobby messages carry our own clock, not the server's
		if (chan.type === ChanType.LOBBY) {
			continue;
		}

		const msg = chan.messages.findLast((m) => HISTORY_TYPES.has(m.type));
		newest = Math.max(newest, msg?.time.getTime() ?? 0);
	}

	return newest;
}

// A conversation target from a TARGETS reply we can safely send back as a parameter
const TARGET_RE = /^[^\s:,*?][^\s,*?]*$/;

// Ask the server for the page before the oldest message we hold. Returns
// false when the server cannot provide one, so the caller answers right away.
export function requestOlderHistory(network: Network, chan: Chan, reply: OlderHistoryReply) {
	if (!isUsable(network) || !chan.isLoggable()) {
		return false;
	}

	const oldest = chan.messages.find((m) => HISTORY_TYPES.has(m.type));

	if (oldest) {
		send(network, chan.name, "BEFORE", `timestamp=${oldest.time.toISOString()}`, reply);
	} else {
		send(network, chan.name, "LATEST", "*", reply);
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

	// The start of the TARGETS window we asked about, while waiting for the reply
	let targetsSince: string | null = null;
	let targetsLabel: string | undefined;

	// Open the window as an incoming message would, with what storage still
	// holds for it loaded first so the fetch starts after that and repeats nothing
	async function fetchTarget(target: string, since: string) {
		if (!canFetchNewer(network) || network.getChannel(target)) {
			return;
		}

		// Too many windows: the replies land in the lobby, like live messages
		if (!network.canAddChannel()) {
			send(network, target, "AFTER", `timestamp=${since}`);
			return;
		}

		const chan = client.createChannel({type: ChanType.QUERY, name: target});
		client.emit("join", {
			network: network.uuid,
			chan: chan.getFilteredClone(true),
			shouldOpen: false,
			index: network.addChannel(chan),
		});
		client.save();
		await chan.loadMessages(client, network);

		if (chan.messages.some((m) => HISTORY_TYPES.has(m.type))) {
			requestNewerHistory(network, chan);
		} else if (canFetchNewer(network)) {
			send(network, target, "AFTER", `timestamp=${since}`);
		}
	}

	irc.on("registered", function () {
		let delay = 500;

		for (const chan of network.channels) {
			if (chan.type === ChanType.QUERY) {
				// Paced, since servers kill clients that send many lines at once
				setTimeout(() => requestNewerHistory(network, chan), delay);
				delay += 500;
			}
		}

		// Private chats that had messages while we were away and have no window
		const since = lastSeen(network);

		if (since > 0 && canFetchNewer(network)) {
			targetsSince = new Date(since).toISOString();
			// The server's clock may run ahead of ours, so look a day past now
			const until = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
			targetsLabel = sendCommand(
				network,
				"TARGETS",
				`timestamp=${targetsSince}`,
				`timestamp=${until}`,
				String(TARGETS_LIMIT)
			);
		}
	});

	irc.on("batch end draft/chathistory-targets", function (batch) {
		if ((batch.label || undefined) !== targetsLabel) {
			return;
		}

		const since = targetsSince;
		targetsSince = null;

		if (!since || !canFetchNewer(network) || !Array.isArray(batch.commands)) {
			return;
		}

		let delay = 0;

		for (const command of batch.commands.slice(0, TARGETS_LIMIT)) {
			const [sub, target, time] = command.params ?? [];

			if (
				command.command !== "CHATHISTORY" ||
				sub !== "TARGETS" ||
				typeof time !== "string" ||
				typeof target !== "string" ||
				!TARGET_RE.test(target) ||
				network.serverOptions.CHANTYPES.includes(target[0]) ||
				target.toLowerCase() === irc.user.nick.toLowerCase() ||
				network.getChannel(target)
			) {
				continue;
			}

			setTimeout(() => void fetchTarget(target, since), (delay += 500));
		}
	});

	irc.on("batch start chathistory", function (batch) {
		const target = batch.params?.[0];

		if (typeof target !== "string" || !target) {
			return;
		}

		const entry = takePending(network, target, batch.label);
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
			settle(takePending(network, target, data.tags?.label));
		}
	});

	irc.on("socket close", function () {
		targetsSince = null;
		const byTarget = pendingByNetwork.get(network);
		pendingByNetwork.delete(network);
		byTarget?.forEach((queue) => queue.forEach((entry) => settle(entry)));
	});
};
