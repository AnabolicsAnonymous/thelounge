import {PluginInputHandler} from "./index";

import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";
import {ChanType} from "../../../shared/types/chan";

const commands = ["rename"];

// /rename <#new-name> [reason]: rename the current channel
const input: PluginInputHandler = function ({irc}, chan, _cmd, args) {
	const error = (text: string) =>
		chan.pushMessage(this, new Msg({type: MessageType.ERROR, text}));

	if (!irc.network.cap.isEnabled("draft/channel-rename")) {
		return error("This server does not support renaming channels.");
	}

	if (chan.type !== ChanType.CHANNEL) {
		return error("Only channels can be renamed.");
	}

	const [newName, ...reason] = args;

	if (!newName) {
		return error("Usage: /rename <#new-name> [reason]");
	}

	irc.raw("RENAME", chan.name, newName, ...(reason.length > 0 ? [reason.join(" ")] : []));
};

export default {
	commands,
	input,
};
