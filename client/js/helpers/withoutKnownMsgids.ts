import type {ClientMessage} from "../types";

// Drops incoming messages whose IRCv3 msgid is already loaded. Messages without
// a msgid are kept: nothing else identifies them reliably across a reload.
export default function withoutKnownMsgids(known: ClientMessage[], incoming: ClientMessage[]) {
	const seen = new Set(known.map((msg) => msg.msgid).filter(Boolean));

	if (seen.size === 0) {
		return incoming;
	}

	return incoming.filter((msg) => !msg.msgid || !seen.has(msg.msgid));
}
