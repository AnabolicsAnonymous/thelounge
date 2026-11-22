import {nextTick} from "vue";

import socket from "../socket";
import {store} from "../store";
import {extractInputHistory} from "../helpers/inputHistory";
import withoutKnownMsgids from "../helpers/withoutKnownMsgids";

socket.on("more", async (data) => {
	const channel = store.getters.findChannel(data.chan)?.channel;

	if (!channel) {
		return;
	}

	// History that arrives after the first live messages is all read.
	if (!channel.firstUnread && channel.messages.length > 0 && data.messages.length > 0) {
		channel.firstUnread = data.messages[data.messages.length - 1].id;
	}

	channel.inputHistory = channel.inputHistory.concat(
		extractInputHistory(data.messages, 100 - channel.inputHistory.length)
	);
	channel.moreHistoryAvailable =
		data.totalMessages > channel.messages.length + data.messages.length;

	if (data.serverHistoryExhausted !== undefined) {
		channel.serverHistoryExhausted = data.serverHistoryExhausted;
	}

	// History for a query opened by an incoming message can arrive after that
	// message and contain it again.
	channel.messages = withoutKnownMsgids(channel.messages, data.messages).concat(channel.messages);

	await nextTick();
	channel.historyLoading = false;
});
