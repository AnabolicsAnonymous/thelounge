import type {IrcEventHandler} from "../../client";
import type Chan from "../../models/chan";
import type Network from "../../models/network";
import {MessageType} from "../../../shared/types/msg";

// https://ircv3.net/specs/extensions/read-marker
const SERVER_TYPES = new Set([MessageType.MESSAGE, MessageType.ACTION, MessageType.NOTICE]);

// Last read position known to the server, so we never send one that is not newer
const markers = new WeakMap<Chan, number>();

export function parseMarker(value: unknown) {
	if (typeof value !== "string" || !value.startsWith("timestamp=")) {
		return null;
	}

	const time = Date.parse(value.slice("timestamp=".length));
	return Number.isFinite(time) ? time : null;
}

// Tell the server everything in this window up to now has been read.
export function markRead(network: Network, chan: Chan) {
	if (!network.irc?.connected || !network.irc.network.cap.isEnabled("draft/read-marker")) {
		return;
	}

	if (!chan.isLoggable()) {
		return;
	}

	// The timestamp has to be one the server sent us
	const newest = chan.messages.findLast((m) => SERVER_TYPES.has(m.type));

	if (!newest || newest.time.getTime() <= (markers.get(chan) ?? 0)) {
		return;
	}

	markers.set(chan, newest.time.getTime());
	network.irc.raw("MARKREAD", chan.name, `timestamp=${newest.time.toISOString()}`);
}

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("unknown command", function (command) {
		if (command.command !== "MARKREAD") {
			return;
		}

		const [target, value] = command.params;
		const time = parseMarker(value);
		const chan = network.getChannel(target);

		if (time === null || !chan) {
			return;
		}

		markers.set(chan, Math.max(markers.get(chan) ?? 0, time));

		if (chan.unread === 0 && chan.highlight === 0) {
			return;
		}

		// Read on another client up to this point: count only what came after it
		const lastRead = chan.messages.findLastIndex((m) => m.time.getTime() <= time);

		if (lastRead === -1) {
			return;
		}

		let unread = 0;
		let highlight = 0;

		for (const msg of chan.messages.slice(lastRead + 1)) {
			if (msg.self) {
				unread = highlight = 0;
			} else {
				unread += SERVER_TYPES.has(msg.type) || msg.highlight ? 1 : 0;
				highlight += msg.highlight ? 1 : 0;
			}
		}

		// Never raise the count; this client may have read further already
		chan.unread = Math.min(chan.unread, unread);
		chan.highlight = Math.min(chan.highlight, highlight);
		chan.firstUnread = Math.max(chan.firstUnread, chan.messages[lastRead].id);
		client.emit("channel:read", {
			chan: chan.id,
			unread: chan.unread,
			highlight: chan.highlight,
			firstUnread: chan.firstUnread,
		});
	});

	irc.on("socket close", function () {
		for (const chan of network.channels) {
			markers.delete(chan);
		}
	});
};
