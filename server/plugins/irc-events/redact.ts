import Client, {IrcEventHandler} from "../../client";
import type Chan from "../../models/chan";
import type Network from "../../models/network";
import log from "../../log";

// https://ircv3.net/specs/extensions/message-redaction
export const MAX_MSGID_LENGTH = 256;

type RedactingStorage = {
	redactMessage?: (network: Network, channel: Chan, msgid: string) => Promise<void>;
};

export function applyRedaction(client: Client, network: Network, chan: Chan, msgid: string) {
	const msg = chan.messages.find((m) => m.msgid === msgid);

	if (msg) {
		Object.assign(msg, {text: "", previews: [], redacted: true});
	}

	client.emit("msg:redacted", {chan: chan.id, msgid});

	if (!chan.isLoggable()) {
		return;
	}

	for (const storage of client.messageStorage as RedactingStorage[]) {
		storage
			.redactMessage?.(network, chan, msgid)
			.catch((e: any) => log.error(`Failed to redact a message: ${e?.message ?? e}`));
	}
}

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("unknown command", function (command) {
		if (command.command !== "REDACT") {
			return;
		}

		const [target, msgid] = command.params;

		if (
			typeof target !== "string" ||
			typeof msgid !== "string" ||
			!msgid ||
			msgid.length > MAX_MSGID_LENGTH
		) {
			return;
		}

		// A private message is redacted in the window named after the other side
		const name = target.toLowerCase() === irc.user.nick.toLowerCase() ? command.nick : target;
		const chan = network.getChannel(name);

		if (chan) {
			applyRedaction(client, network, chan, msgid);
		}
	});
};
