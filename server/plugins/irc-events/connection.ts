import _ from "lodash";
import {IrcEventHandler} from "../../client";

import log from "../../log";
import Msg from "../../models/msg";
import Helper from "../../helper";
import Config from "../../config";
import {storeRemoteImage} from "./link";
import storage from "../storage";
import {MessageType} from "../../../shared/types/msg";
import {ChanType, ChanState} from "../../../shared/types/chan";

const MAX_ICON_FETCHES = 3;

// https://ircv3.net/specs/extensions/monitor — RPL_ISUPPORT MONITOR token.
// null = unsupported, 0 = supported with no limit, N>0 = supported with limit.
// The parameter is optional; without one there is no limit.
function parseMonitorLimit(raw: unknown): number | null {
	if (raw === undefined || raw === null) {
		return null;
	}

	if (raw === true || raw === "") {
		return 0;
	}

	const limit = Number(raw);

	if (!Number.isFinite(limit)) {
		return 0;
	}

	// A limit of zero leaves us nothing to monitor
	return limit > 0 ? limit : null;
}

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	// Registration completes on RPL_WELCOME, before RPL_ISUPPORT tells us whether
	// this server supports MONITOR, so the initial sync waits for whichever is last.
	let monitorSyncPending = false;

	function syncMonitorList() {
		if (!monitorSyncPending || network.serverOptions.MONITOR === null) {
			return;
		}

		monitorSyncPending = false;

		network.monitorBatch(
			network.channels.filter((chan) => chan.type === ChanType.QUERY).map((chan) => chan.name)
		);
	}

	network.getLobby().pushMessage(
		client,
		new Msg({
			text: "Network created, connecting to " + network.host + ":" + network.port + "...",
		}),
		true
	);

	irc.on("registered", function () {
		if (network.irc.network.cap.enabled.length > 0) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					text: "Enabled capabilities: " + network.irc.network.cap.enabled.join(", "),
				}),
				true
			);
		}

		// Always restore away message for this network
		if (network.awayMessage) {
			irc.raw("AWAY", network.awayMessage);
			// Only set generic away message if there are no clients attached
		} else if (client.awayMessage && _.size(client.attachedClients) === 0) {
			irc.raw("AWAY", client.awayMessage);
		}

		let delay = 1000;

		if (Array.isArray(network.commands)) {
			network.commands.forEach((cmd) => {
				setTimeout(function () {
					client.input({
						target: network.getLobby().id,
						text: cmd,
					});
				}, delay);
				delay += 1000;
			});
		}

		network.channels.forEach((chan) => {
			if (chan.type !== ChanType.CHANNEL) {
				return;
			}

			setTimeout(function () {
				network.irc.join(chan.name, chan.key);
			}, delay);
			delay += 1000;
		});

		monitorSyncPending = true;
		syncMonitorList();
	});

	irc.on("socket connected", function () {
		// a PREFIX token sent without a value leaves `true` here
		if (Array.isArray(irc.network.options.PREFIX)) {
			network.serverOptions.PREFIX.update(irc.network.options.PREFIX);
		}

		network.getLobby().pushMessage(
			client,
			new Msg({
				text: "Connected to the network.",
			}),
			true
		);

		sendStatus();
	});

	irc.on("close", function () {
		network.getLobby().pushMessage(
			client,
			new Msg({
				text: "Disconnected from the network, and will not reconnect. Use /connect to reconnect again.",
			}),
			true
		);
	});

	let identSocketId;

	irc.on("raw socket connected", function (socket) {
		let ident = client.name || network.username;

		if (Config.values.useHexIp) {
			ident = Helper.ip2hex(client.config.browser!.ip!);
		}

		identSocketId = client.manager.identHandler.addSocket(socket, ident);
	});

	irc.on("socket close", function (error) {
		if (identSocketId > 0) {
			client.manager.identHandler.removeSocket(identSocketId);
			identSocketId = 0;
		}

		monitorSyncPending = false;
		network.monitorList = [];
		network.toBeMonitored = [];
		// Re-read from RPL_ISUPPORT on the next connection, so nothing is sent
		// before we know this server supports MONITOR
		network.serverOptions.MONITOR = null;

		network.channels.forEach((chan) => {
			chan.users = new Map();
			chan.state = ChanState.PARTED;

			if (chan.type === ChanType.QUERY) {
				chan.isOnline = null;
				chan.userAway = null;
			}
		});

		if (error) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					type: MessageType.ERROR,
					text: `Connection closed unexpectedly: ${String(error)}`,
				}),
				true
			);
		}

		if (network.keepNick) {
			// We disconnected without getting our original nick back yet, just set it back locally
			irc.options.nick = irc.user.nick = network.keepNick;

			network.setNick(network.keepNick);
			network.keepNick = null;

			client.emit("nick", {
				network: network.uuid,
				nick: network.nick,
			});
		}

		sendStatus();
	});

	if (Config.values.debug.ircFramework) {
		irc.on("debug", function (message) {
			log.debug(
				`[${client.name} (${client.id}) on ${network.name} (${network.uuid}]`,
				message
			);
		});
	}

	if (Config.values.debug.raw) {
		irc.on("raw", function (message) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					self: !message.from_server,
					type: MessageType.RAW,
					text: message.line,
				}),
				true
			);
		});
	}

	irc.on("socket error", function (err) {
		network.getLobby().pushMessage(
			client,
			new Msg({
				type: MessageType.ERROR,
				text: "Socket error: " + err,
			}),
			true
		);
	});

	irc.on("reconnecting", function (data) {
		network.getLobby().pushMessage(
			client,
			new Msg({
				text: `Disconnected from the network. Reconnecting in ${Math.round(
					data.wait / 1000
				)} seconds… (Attempt ${Number(data.attempt)})`,
			}),
			true
		);
	});

	irc.on("ping timeout", function () {
		network.getLobby().pushMessage(
			client,
			new Msg({
				text: "Ping timeout, disconnecting…",
			}),
			true
		);
	});

	irc.on("server options", function (data) {
		// A later RPL_ISUPPORT can withdraw a token as "-TOKEN", which irc-framework
		// stores as a token of its own; apply it here.
		// https://modern.ircdocs.horse/#rplisupport-parameter
		for (const key of Object.keys(data.options)) {
			if (key.startsWith("-")) {
				delete data.options[key];
				delete data.options[key.slice(1)];
			}
		}

		// irc-framework stores `true` for a PREFIX or CHANTYPES token sent without a value
		if (!Array.isArray(data.options.PREFIX)) {
			data.options.PREFIX = [];
		}

		network.serverOptions.PREFIX.update(data.options.PREFIX);

		network.serverOptions.CHANTYPES = Array.isArray(data.options.CHANTYPES)
			? data.options.CHANTYPES
			: ["#", "&"];

		network.serverOptions.NETWORK = data.options.NETWORK;
		// supportsTag() takes the name without the leading '+' and consults the
		// server's CLIENTTAGDENY. Try the ratified name first, then the draft one:
		// servers that shipped +reply before ratification advertise only
		// "draft/reply", and assuming a single name loses the tag on half of them.
		network.serverOptions.replyTag = irc.network.supportsTag("reply")
			? "+reply"
			: irc.network.supportsTag("draft/reply")
			? "+draft/reply"
			: null;
		network.serverOptions.supportsReply = network.serverOptions.replyTag !== null;
		// Gating the reaction UI on this keeps it hidden on servers that would
		// silently drop the tag, rather than letting reactions vanish into nothing.
		network.serverOptions.supportsReact = irc.network.supportsTag("draft/react");
		// Not in irc-framework's option typings, but it parses the ISUPPORT token
		// into an array all the same.
		network.serverOptions.clientTagDeny =
			((irc.network.options as Record<string, unknown>).CLIENTTAGDENY as
				| string[]
				| undefined) ?? [];
		network.serverOptions.MONITOR = parseMonitorLimit(data.options.MONITOR);
		syncMonitorList();
		updateIcon((irc.network.options as Record<string, unknown>)["DRAFT/ICON"]);
		sendOptions();
	});

	// The draft/ICON token is shown only from the server's own preview
	// storage, so browsers never contact a third party
	let iconSource: string | null = null;
	// Each new icon is a download and a stored file, so a server gets a few per connection
	let iconFetches = 0;

	irc.on("socket close", () => {
		iconFetches = 0;
	});

	function updateIcon(source: unknown) {
		const url = typeof source === "string" && source.length <= 512 ? source : null;

		if (url === iconSource) {
			return;
		}

		iconSource = url;

		if (network.serverOptions.icon) {
			storage.dereference(network.serverOptions.icon);
			network.serverOptions.icon = "";
		}

		if (url && iconFetches++ < MAX_ICON_FETCHES) {
			storeRemoteImage(url)
				.then((uri) => {
					if (!uri) {
						return;
					}

					if (iconSource !== url) {
						storage.dereference(uri);
						return;
					}

					network.serverOptions.icon = uri;
					sendOptions();
				})
				.catch(() => {
					// Unreachable or refused by the address checks: no icon
				});
		}
	}

	// cap-notify: features follow CAP NEW / CAP DEL while connected
	irc.on("cap ack", sendOptions);
	irc.on("cap del", sendOptions);

	irc.on("socket close", function () {
		network.serverOptions.chathistory = false;
		network.serverOptions.redaction = false;
	});

	function sendOptions() {
		network.serverOptions.chathistory = irc.network.cap.isEnabled("draft/chathistory");
		network.serverOptions.redaction = irc.network.cap.isEnabled("draft/message-redaction");

		client.emit("network:options", {
			network: network.uuid,
			serverOptions: network.serverOptions,
		});
	}

	function sendStatus() {
		const status = network.getNetworkStatus();
		const toSend = {
			...status,
			network: network.uuid,
		};

		client.emit("network:status", toSend);
	}
};
