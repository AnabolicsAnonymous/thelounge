import socket from "../socket";
import type {ClientChan, ClientMessage, ClientNetwork} from "../types";

// The TAGMSG echo is optional, so apply our own reaction immediately; the
// inbound handler de-duplicates.
export function sendReaction(
	network: ClientNetwork,
	channel: ClientChan,
	message: ClientMessage,
	reaction: string,
	remove: boolean
) {
	if (!message.msgid) {
		return;
	}

	socket.emit("reaction:send", {
		target: channel.id,
		msgid: message.msgid,
		reaction,
		remove,
	});

	applyReactionLocally(message, reaction, network.nick, remove);
}

export function applyReactionLocally(
	message: ClientMessage,
	reaction: string,
	nick: string,
	remove: boolean
) {
	if (!message.reactions) {
		message.reactions = [];
	}

	// Nick case may differ from the stored reaction, so compare folded.
	const folded = nick.toLowerCase();
	const index = message.reactions.findIndex(
		(r) => r.nick.toLowerCase() === folded && r.reaction === reaction
	);

	if (remove) {
		if (index !== -1) {
			message.reactions.splice(index, 1);
		}

		return;
	}

	if (index === -1) {
		message.reactions.push({
			target: message.msgid ?? "",
			reaction,
			nick,
			time: Date.now(),
		});
	}
}
