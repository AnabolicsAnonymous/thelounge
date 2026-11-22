import socket from "../socket";
import {store} from "../store";

socket.on("msg:redacted", function (data) {
	const message = store.getters
		.findChannel(data.chan)
		?.channel.messages.find((m) => m.msgid === data.msgid);

	if (message) {
		message.text = "";
		message.previews = [];
		message.redacted = true;
	}
});
