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

		const newest = chan.messages.findLast((m) => SERVER_TYPES.has(m.type));

		// Read on another client up to (at least) what we have: clear the badge
		if (newest && newest.time.getTime() <= time && (chan.unread > 0 || chan.highlight > 0)) {
			chan.unread = 0;
			chan.highlight = 0;
			chan.firstUnread = chan.messages[chan.messages.length - 1].id;
			client.emit("open", chan.id);
		}
	});

	irc.on("socket close", function () {
		for (const chan of network.channels) {
			markers.delete(chan);
		}
	});
};
