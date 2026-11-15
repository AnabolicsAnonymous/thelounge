import {IrcEventHandler} from "../../client";

import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("loggedin", (data) => {
		const lobby = network.getLobby();

		const msg = new Msg({
			type: MessageType.LOGIN,
			text: "Logged in as: " + data.account,
		});
		lobby.pushMessage(client, msg, true);
	});

	// Without this a wrong password or missing mechanism fails silently
	irc.on("sasl failed", (data) => {
		const reasons: Record<string, string> = {
			unsupported_mechanism: "the server does not offer the selected mechanism",
			capability_missing: "the server does not support SASL",
			nick_locked: "the account is locked",
			too_long: "the credentials are too long",
		};
		const message = typeof data?.message === "string" ? data.message : "";

		network.getLobby().pushMessage(
			client,
			new Msg({
				type: MessageType.ERROR,
				text: `SASL authentication failed: ${
					reasons[data?.reason] ?? (message || "rejected")
				}`,
			}),
			true
		);
	});

	// REGISTER / VERIFY replies: https://ircv3.net/specs/extensions/account-registration
	irc.on("unknown command", (command) => {
		if (command.command !== "REGISTER" && command.command !== "VERIFY") {
			return;
		}

		const [status, account, description] = command.params;

		if (typeof status !== "string" || typeof account !== "string") {
			return;
		}

		const text =
			status === "SUCCESS"
				? `Account ${account} ${command.command === "VERIFY" ? "verified" : "registered"}`
				: status === "VERIFICATION_REQUIRED"
				? `Account ${account} needs verifying: use /verify ${account} <code>`
				: `${command.command} ${status} ${account}`;

		network.getLobby().pushMessage(
			client,
			new Msg({
				type: MessageType.LOGIN,
				text: typeof description === "string" ? `${text}: ${description}` : text,
			}),
			true
		);
	});

	irc.on("loggedout", () => {
		const lobby = network.getLobby();

		const msg = new Msg({
			type: MessageType.LOGOUT,
			text: "Logged out",
		});
		lobby.pushMessage(client, msg, true);
	});
};
