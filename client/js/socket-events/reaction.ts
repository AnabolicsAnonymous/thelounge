import socket from "../socket";
import {store} from "../store";

// Reactions attach to the message by msgid.
socket.on("reaction", function (data) {
	const receivingChannel = store.getters.findChannel(data.chan);

	if (!receivingChannel) {
		return;
	}

	const message = receivingChannel.channel.messages.find((m) => m.msgid === data.target);

	if (!message) {
		// Message not loaded; the reaction returns with its history.
		return;
	}

	if (!message.reactions) {
		message.reactions = [];
	}

	// Nick case may differ from the stored reaction, so compare folded.
	const nick = data.nick.toLowerCase();
	const existing = message.reactions.findIndex(
		(r) => r.nick.toLowerCase() === nick && r.reaction === data.reaction
	);

	if (data.removed) {
		if (existing !== -1) {
			message.reactions.splice(existing, 1);
		}

		return;
	}

	if (existing === -1) {
		message.reactions.push({
			target: data.target,
			reaction: data.reaction,
			nick: data.nick,
			time: data.time,
		});
	}
});
