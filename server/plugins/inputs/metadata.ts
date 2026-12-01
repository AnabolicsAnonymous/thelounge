import {PluginInputHandler} from "./index";

import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";

// https://ircv3.net/specs/extensions/metadata
const commands = ["metadata"];
const KEY_RE = /^[a-z0-9_./-]+$/;

// /metadata set <key> <value>   sets one of your own keys
// /metadata clear <key>         removes it
const input: PluginInputHandler = function (network, chan, cmd, args) {
	const error = (text: string) =>
		network
			.getLobby()
			.pushMessage(this, new Msg({type: MessageType.ERROR, text, showInActive: true}), true);

	if (!network.irc.network.cap.isEnabled("draft/metadata-2")) {
		return error("This server does not support metadata.");
	}

	const [action, key, ...rest] = args;
	const value = rest
		.join(" ")
		.replace(/[\r\n\0]/g, " ")
		.trim();

	if (typeof key !== "string" || !KEY_RE.test(key)) {
		return error("Usage: /metadata set <key> <value> or /metadata clear <key>");
	}

	if (action === "set" && value) {
		network.irc.raw("METADATA", "*", "SET", key, value);
	} else if (action === "clear" && !value) {
		network.irc.raw("METADATA", "*", "SET", key);
	} else {
		return error("Usage: /metadata set <key> <value> or /metadata clear <key>");
	}
};

export default {
	commands,
	input,
};
