import {IrcEventHandler} from "../../client";

import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";

// Handled by their own plugins. The numerics are draft/metadata-2 replies.
const HANDLED = new Set([
	"MARKREAD",
	"REDACT",
	"RENAME",
	"REGISTER",
	"VERIFY",
	"CHATHISTORY",
	"METADATA",
	"761",
	"766",
	"770",
	"771",
	"772",
	"774",
]);

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("unknown command", function (command) {
		if (HANDLED.has(command.command)) {
			return;
		}

		let target = network.getLobby();

		// Do not display users own name
		if (command.params.length > 0 && command.params[0] === network.irc.user.nick) {
			command.params.shift();
		}

		// Check the length again because we may shift the nick above
		if (command.params.length > 0) {
			// If this numeric starts with a channel name that exists
			// put this message in that channel
			const channel = network.getChannel(command.params[0]);

			if (typeof channel !== "undefined") {
				target = channel;
			}
		}

		target.pushMessage(
			client,
			new Msg({
				type: MessageType.UNHANDLED,
				command: command.command,
				params: command.params,
			}),
			true
		);
	});
};
