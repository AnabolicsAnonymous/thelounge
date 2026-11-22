import {PluginInputHandler} from "./index";

import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";

// https://ircv3.net/specs/extensions/account-registration
const commands = ["register", "verify"];

// /register [email] <password>   registers the current nick as an account
// /verify <account> <code>        completes a registration that needs a code
const input: PluginInputHandler = function (network, chan, cmd, args) {
	const lobby = network.getLobby();
	const error = (text: string) =>
		lobby.pushMessage(this, new Msg({type: MessageType.ERROR, text, showInActive: true}), true);

	if (!network.irc.network.cap.isEnabled("draft/account-registration")) {
		return error("This server does not support registering accounts this way.");
	}

	if (cmd === "verify") {
		if (args.length !== 2) {
			return error("Usage: /verify <account> <code>");
		}

		network.irc.raw("VERIFY", args[0], args[1]);
		return;
	}

	if (args.length < 1 || args.length > 2) {
		return error("Usage: /register [email] <password>");
	}

	const password = args[args.length - 1];
	const email = args.length === 2 ? args[0] : "*";

	network.irc.raw("REGISTER", "*", email, password);
};

export default {
	commands,
	input,
};
