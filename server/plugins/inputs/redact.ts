import {PluginInputHandler} from "./index";

import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";
import {MAX_MSGID_LENGTH} from "../irc-events/redact";

const commands = ["redact"];

// /redact <msgid> [reason]: delete a message in the current window
const input: PluginInputHandler = function ({irc}, chan, _cmd, args) {
	const error = (text: string) =>
		chan.pushMessage(this, new Msg({type: MessageType.ERROR, text}));

	if (!irc.network.cap.isEnabled("draft/message-redaction")) {
		return error("This server does not support deleting messages.");
	}

	if (!chan.isLoggable()) {
		return error("Messages can only be deleted in channels and private messages.");
	}

	const [msgid, ...reason] = args;

	if (!msgid || msgid.length > MAX_MSGID_LENGTH) {
		return error("Usage: /redact <msgid> [reason]");
	}

	irc.raw("REDACT", chan.name, msgid, ...(reason.length > 0 ? [reason.join(" ")] : []));
};

export default {
	commands,
	input,
};
