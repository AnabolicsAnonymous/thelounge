import socket from "../socket";
import {store} from "../store";

// A reaction names the message it belongs to by msgid, and arrives whenever
// somebody reacts — usually long after that message was rendered. Attaching it
// to the message keeps it alive across a history reload, which replaces the
// channel's message array wholesale.
socket.on("reaction", function (data) {
	const receivingChannel = store.getters.findChannel(data.chan);

	if (!receivingChannel) {
		return;
	}

	const message = receivingChannel.channel.messages.find((m) => m.msgid === data.target);

	if (!message) {
		// The message is outside the loaded history. Nothing to attach to; the
		// reaction will come back with the message when that history is fetched.
		return;
	}

	if (!message.reactions) {
		message.reactions = [];
	}

	// Nicks are folded before comparing: this event carries whatever case the
	// server used in the TAGMSG prefix, which is not necessarily the case the
	// reaction was first stored or optimistically applied under. Comparing exactly
	// makes an echo of your own reaction look like a second, different person's,
	// and makes a removal match nothing.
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

	// Reacting twice with the same emoji is not two reactions.
	if (existing === -1) {
		message.reactions.push({
			target: data.target,
			reaction: data.reaction,
			nick: data.nick,
			time: data.time,
		});
	}
});
