import socket from "../socket";
import type {ClientChan, ClientMessage, ClientNetwork} from "../types";

// Sending a reaction is a TAGMSG, and a TAGMSG only comes back to us if the
// server implements echo-message for it — many do not. Waiting for the echo
// therefore means your own reaction may never appear. Apply it locally straight
// away; the incoming handler de-duplicates on (nick, reaction), so an echo that
// does arrive is absorbed rather than doubled.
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

	// Folded for the same reason as the inbound handler: `nick` here is the case
	// the client last saw for us, while a reaction already on the message may carry
	// the case the server or the store used. An exact compare would add a duplicate
	// rather than toggling the reaction that is already there.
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
