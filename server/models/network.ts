import _ from "lodash";
import crypto from "crypto";
import IrcFramework, {Client as IRCClient} from "irc-framework";
import Chan, {ChanConfig, Channel} from "./chan";
import Msg from "./msg";
import Prefix from "./prefix";
import Helper, {Hostmask} from "../helper";
import Config, {WebIRC} from "../config";
import STSPolicies from "../plugins/sts";
import ClientCertificate, {ClientCertificateType} from "../plugins/clientCertificate";
import ScramSha256 from "../plugins/scram";
import createNestedBatches, {Line} from "../plugins/nestedBatches";
import {
	BoundedNetTransport,
	createLineGuard,
	newIrcBudget,
	whoisHostHandler,
} from "../plugins/ircLimits";
import Client from "../client";
import log from "../log";
import {MessageType} from "../../shared/types/msg";
import {ChanType} from "../../shared/types/chan";
import {SharedNetwork} from "../../shared/types/network";

export const MAX_CHANNELS = 1000;
const SCRAM = "SCRAM-SHA-256";
const MAX_SCRAM_EXCHANGES = 3;

type RawMiddleware = (
	command: string,
	message: unknown,
	rawLine: string,
	client: unknown,
	next: () => void
) => void;

type NetworkIrcOptions = {
	host: string;
	port: number;
	password: string;
	nick: string;
	username: string;
	gecos: string;
	tls: boolean;
	rejectUnauthorized: boolean;
	webirc: WebIRC | null;
	client_certificate: ClientCertificateType | null;
	socks?: {
		host: string;
		port: number;
		user: string;
		pass: string;
	};
	sasl_mechanism?: string;
	account?:
		| {
				account: string;
				password: string;
		  }
		| Record<string, never>;
};

type NetworkStatus = {
	connected: boolean;
	secure: boolean;
};

export type IgnoreListItem = Hostmask & {
	when: number;
};

type IgnoreList = IgnoreListItem[];

type NonNullableIRCWithOptions = NonNullable<IRCClient & {options: NetworkIrcOptions}>;

// eslint-disable-next-line no-use-before-define
export type NetworkWithIrcFramework = Network & {
	// eslint-disable-next-line no-use-before-define
	irc: NonNullable<Network["irc"]> & {
		options: NonNullableIRCWithOptions;
	};
};

export type NetworkConfig = {
	nick: string;
	name: string;
	host: string;
	port: number;
	tls: boolean;
	userDisconnected: boolean;
	rejectUnauthorized: boolean;
	password: string;
	awayMessage: string;
	commands: any[];
	username: string;
	realname: string;
	leaveMessage: string;
	sasl: string;
	saslAccount: string;
	saslPassword: string;
	channels: ChanConfig[];
	uuid: string;
	proxyHost: string;
	proxyPort: number;
	proxyUsername: string;
	proxyPassword: string;
	proxyEnabled: boolean;
	highlightRegex?: string;
	ignoreList: any[];
};

class Network {
	nick!: string;
	name!: string;
	host!: string;
	port!: number;
	tls!: boolean;
	userDisconnected!: boolean;
	rejectUnauthorized!: boolean;
	password!: string;
	awayMessage!: string;
	commands!: any[];
	username!: string;
	realname!: string;
	leaveMessage!: string;
	sasl!: string;
	saslAccount!: string;
	saslPassword!: string;
	channels!: Chan[];
	uuid!: string;
	proxyHost!: string;
	proxyPort!: number;
	proxyUsername!: string;
	proxyPassword!: string;
	proxyEnabled!: boolean;
	highlightRegex?: RegExp;

	irc?: IrcFramework.Client & {
		options?: NetworkIrcOptions;
	};

	chanCache!: Chan[];
	ignoreList!: IgnoreList;
	keepNick!: string | null;

	status!: NetworkStatus;

	serverOptions!: {
		CHANTYPES: string[];
		PREFIX: Prefix;
		NETWORK: string;
		supportsReply: boolean;
		// Which tag name this server actually accepts for replies. The ratified
		// name is "+reply", but servers that implemented it while it was still a
		// draft advertise "+draft/reply" instead, and a client that assumes one
		// name silently loses the tag on the other. Null when neither is relayed.
		replyTag: string | null;
		// Whether the server relays the +draft/react client tag. Servers advertise
		// what they strip via CLIENTTAGDENY; a server that allowlists only the tags
		// it has modules for will drop react if it has none.
		supportsReact: boolean;
		// Raw CLIENTTAGDENY as advertised, so /caps can explain the two above
		// instead of leaving them as unexplained booleans.
		clientTagDeny: string[];
		MONITOR: number | null;
		chathistory: boolean;
		redaction: boolean;
		// Stored copy of the draft/ICON image, "" when none
		icon: string;
	};

	monitorList!: string[];
	// gives back what this network's connection holds of the user's IRC budget
	releaseIrcBudget?: () => void;
	toBeMonitored!: string[];

	// TODO: this is only available on export
	hasSTSPolicy!: boolean;

	constructor(attr?: Partial<Network>) {
		_.defaults(this, attr, {
			name: "",
			nick: "",
			host: "",
			port: 6667,
			tls: false,
			userDisconnected: false,
			rejectUnauthorized: false,
			password: "",
			awayMessage: "",
			commands: [],
			username: "",
			realname: "",
			leaveMessage: "",
			sasl: "",
			saslAccount: "",
			saslPassword: "",
			channels: [],
			irc: null,
			serverOptions: {
				CHANTYPES: ["#", "&"],
				PREFIX: new Prefix([
					{symbol: "!", mode: "Y"},
					{symbol: "@", mode: "o"},
					{symbol: "%", mode: "h"},
					{symbol: "+", mode: "v"},
				]),
				NETWORK: "",
				supportsReply: false,
				replyTag: null,
				supportsReact: false,
				clientTagDeny: [],
				MONITOR: null,
				chathistory: false,
				redaction: false,
				icon: "",
			},

			proxyHost: "",
			proxyPort: 1080,
			proxyUsername: "",
			proxyPassword: "",
			proxyEnabled: false,

			chanCache: [],
			ignoreList: [],
			keepNick: null,
			monitorList: [],
			toBeMonitored: [],
		});

		if (!this.uuid) {
			this.uuid = crypto.randomUUID();
		}

		if (!this.name) {
			this.name = this.host;
		}

		this.channels.unshift(
			new Chan({
				name: this.name,
				type: ChanType.LOBBY,
				// The lobby only starts as muted if every channel (unless it's special) is muted.
				// This is A) easier to implement and B) stops some confusion on startup.
				muted:
					this.channels.length >= 1 &&
					this.channels.every((chan) => chan.muted || chan.type === ChanType.SPECIAL),
			})
		);
	}

	validate(this: Network, client: Client) {
		// Remove !, :, @ and whitespace characters from nicknames and usernames
		const cleanNick = (str: string) => str.replace(/[\x00\s:!@]/g, "_").substring(0, 100);

		// Remove new lines and limit length
		const cleanString = (str: string) => str.replace(/[\x00\r\n]/g, "").substring(0, 300);

		this.setNick(cleanNick(String(this.nick || Config.getDefaultNick())));

		if (!this.username) {
			// If username is empty, make one from the provided nick
			this.username = this.nick.replace(/[^a-zA-Z0-9]/g, "");
		}

		this.username = cleanString(this.username) || "thelounge";
		this.realname = cleanString(this.realname) || this.nick;
		this.leaveMessage = cleanString(this.leaveMessage);
		this.password = cleanString(this.password);
		this.host = cleanString(this.host).toLowerCase();
		this.name = cleanString(this.name);
		this.saslAccount = cleanString(this.saslAccount);
		this.saslPassword = cleanString(this.saslPassword);

		this.proxyHost = cleanString(this.proxyHost);
		this.proxyPort = this.proxyPort || 1080;
		this.proxyUsername = cleanString(this.proxyUsername);
		this.proxyPassword = cleanString(this.proxyPassword);
		this.proxyEnabled = !!this.proxyEnabled;

		const error = function (network: Network, text: string) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					type: MessageType.ERROR,
					text: text,
				}),
				true
			);
		};

		// net.connect throws synchronously on an out-of-range port
		if (!(this.port >= 1 && this.port <= 65535)) {
			this.port = this.tls ? 6697 : 6667;
		}

		if (!(this.proxyPort >= 1 && this.proxyPort <= 65535)) {
			this.proxyPort = 1080;
		}

		if (!["", "plain", "scram", "external"].includes(this.sasl)) {
			this.sasl = "";
		}

		if (Config.values.lockNetwork) {
			// This check is needed to prevent invalid user configurations
			if (
				!Config.values.public &&
				this.host &&
				this.host.length > 0 &&
				// hostnames are case-insensitive; this.host is lowercased above and
				// defaults.host is normalized to lowercase at config load (server/config.ts)
				this.host !== Config.values.defaults.host
			) {
				error(this, `The hostname you specified (${this.host}) is not allowed.`);
				return false;
			}

			if (Config.values.public) {
				this.name = Config.values.defaults.name;
				// Sync lobby channel name
				this.getLobby().name = Config.values.defaults.name;
			}

			this.host = Config.values.defaults.host;
			this.port = Config.values.defaults.port;
			this.tls = Config.values.defaults.tls;
			this.rejectUnauthorized = Config.values.defaults.rejectUnauthorized;

			// a proxy would let the connection go anywhere the proxy reaches
			this.proxyEnabled = false;
			this.proxyHost = "";
			this.proxyPort = 1080;
			this.proxyUsername = "";
			this.proxyPassword = "";
		}

		if (this.host.length === 0) {
			error(this, "You must specify a hostname to connect.");
			return false;
		}

		const stsPolicy = STSPolicies.get(this.host);

		if (stsPolicy && !this.tls) {
			error(
				this,
				`${this.host} has an active strict transport security policy, will connect to port ${stsPolicy.port} over a secure connection.`
			);

			this.port = stsPolicy.port;
			this.tls = true;
			this.rejectUnauthorized = true;
		}

		return true;
	}

	createIrcFramework(this: NetworkWithIrcFramework, client: Client) {
		this.irc = new IrcFramework.Client({
			version: false, // We handle it ourselves
			outgoing_addr: Config.values.bind,
			enable_chghost: true,
			enable_echomessage: true,
			enable_setname: true,
			enable_standardreplies: true,
			enable_multiline: true,
			auto_reconnect: true,

			// Exponential backoff maxes out at 300 seconds after 9 reconnects,
			// it will keep trying for well over an hour (plus the timeouts)
			auto_reconnect_max_retries: 30,

			transport: BoundedNetTransport,

			// TODO: this type should be set after setIrcFrameworkOptions
		}) as NetworkWithIrcFramework["irc"];

		this.setIrcFrameworkOptions(client);

		this.irc.command_handler.addHandler("RPL_WHOISHOST", whoisHostHandler);

		// Commands and events are dispatched synchronously from the socket's data
		// handler, so a line irc-framework or an event handler cannot cope with
		// would otherwise escape as an uncaught exception. Drop that line instead.
		let scram: ScramSha256 | null = null;
		let scramExchanges = 0;
		let unnest = createNestedBatches();
		// shared by all of the user's networks
		client.ircBudget ??= newIrcBudget();
		const newLineGuard = () =>
			createLineGuard(
				(name) => this.irc.caseLower(name),
				(text) => log.warn(`${String(client.name)} on ${this.host}: ${text}`),
				client.ircBudget
			);
		let guard = newLineGuard();

		const resetGuard = () => {
			guard.release();
			guard = newLineGuard();
		};

		this.releaseIrcBudget = () => guard.release();

		// a new connection starts with empty irc-framework caches and a fresh SASL allowance
		this.irc.on("connecting", () => {
			resetGuard();
			scramExchanges = 0;
		});

		// irc-framework keeps a closed connection's caches until it connects again
		this.irc.on("socket close", () => {
			this.irc.command_handler.resetCache();
			resetGuard();
		});

		this.irc.use((_irc: unknown, rawMiddleware: {use: (fn: RawMiddleware) => void}) => {
			rawMiddleware.use((command, message, rawLine, _client, next) => {
				// irc-framework only speaks PLAIN and EXTERNAL itself
				if (command === "AUTHENTICATE" && this.irc.options.sasl_mechanism === SCRAM) {
					const param = (message as {params?: unknown[]}).params?.[0];

					if (typeof param === "string") {
						// each exchange costs a key derivation the server picks the cost of
						if (!scram && scramExchanges++ >= MAX_SCRAM_EXCHANGES) {
							return;
						}

						scram ??= this.createScram(client);
						scram.receive(param);
					}

					return;
				}

				if (command === "CAP" && / LS /.test(rawLine)) {
					scram = null;
					unnest = createNestedBatches();
				}

				// sasl acknowledged again while connected starts a new exchange
				if (command === "CAP" && / ACK .*[\s:]sasl(?=\s|$)/.test(rawLine)) {
					scram = null;
				}

				// Servers offering both replay history the same way; prefer the
				// standard one, which can also page back further.
				if (
					command === "CAP" &&
					/ LS /.test(rawLine) &&
					/[\s:]draft\/chathistory(?=[\s=]|$)/.test(rawLine)
				) {
					this.irc.command_handler.request_extra_caps =
						this.irc.command_handler.request_extra_caps.filter(
							(cap: string) => cap !== "znc.in/playback"
						);
				}

				try {
					if (unnest(message as Line) && guard.admit(message as Line, rawLine)) {
						next();
					}
				} catch (e: any) {
					log.error(
						`Dropped a ${String(command)} line from ${
							this.host
						} that could not be handled: ${e?.stack ?? String(e)}`
					);
				}
			});
		});

		this.irc.requestCap([
			"znc.in/self-message", // Legacy echo-message for ZNC
			"znc.in/playback", // See http://wiki.znc.in/Playback
			"extended-monitor", // https://ircv3.net/specs/extensions/extended-monitor
			"draft/chathistory", // https://ircv3.net/specs/extensions/chathistory
			"draft/read-marker", // https://ircv3.net/specs/extensions/read-marker
			"draft/message-redaction", // https://ircv3.net/specs/extensions/message-redaction
			"draft/channel-rename", // https://ircv3.net/specs/extensions/channel-rename
			"draft/account-registration", // https://ircv3.net/specs/extensions/account-registration
			"draft/extended-isupport", // https://ircv3.net/specs/extensions/extended-isupport
			"draft/metadata-2", // https://ircv3.net/specs/extensions/metadata
		]);
	}

	createScram(this: NetworkWithIrcFramework, client: Client) {
		return new ScramSha256(
			this.saslAccount,
			this.saslPassword,
			(payload) => this.irc.raw("AUTHENTICATE", payload),
			(reason) =>
				this.getLobby().pushMessage(
					client,
					new Msg({
						type: MessageType.ERROR,
						text: `SASL authentication failed: ${reason}`,
					}),
					true
				)
		);
	}

	setIrcFrameworkOptions(this: NetworkWithIrcFramework, client: Client) {
		this.irc.options.host = this.host;
		this.irc.options.port = this.port;
		this.irc.options.password = this.password;
		this.irc.options.nick = this.nick;
		this.irc.options.username = Config.values.useHexIp
			? Helper.ip2hex(client.config.browser!.ip!)
			: this.username;
		this.irc.options.gecos = this.realname;
		this.irc.options.tls = this.tls;
		this.irc.options.rejectUnauthorized = this.rejectUnauthorized;
		this.irc.options.webirc = this.createWebIrc(client);
		this.irc.options.client_certificate = null;

		if (this.proxyEnabled) {
			this.irc.options.socks = {
				host: this.proxyHost,
				port: this.proxyPort,
				user: this.proxyUsername,
				pass: this.proxyPassword,
			};
		} else {
			delete this.irc.options.socks;
		}

		if (!this.sasl) {
			delete this.irc.options.sasl_mechanism;
			// irc-framework has a funny fallback where it uses nick + server pw
			// in the sasl handshake, if account is undefined, so we need an empty
			// object here to really turn it off
			this.irc.options.account = {};
		} else if (this.sasl === "external") {
			this.irc.options.sasl_mechanism = "EXTERNAL";
			this.irc.options.account = {};
			this.irc.options.client_certificate = ClientCertificate.get(this.uuid);
		} else if (this.sasl === "plain" || this.sasl === "scram") {
			if (this.sasl === "scram") {
				this.irc.options.sasl_mechanism = SCRAM;
			} else {
				delete this.irc.options.sasl_mechanism;
			}

			this.irc.options.account = {
				account: this.saslAccount,
				password: this.saslPassword,
			};
		}
	}

	createWebIrc(client: Client) {
		if (
			!Config.values.webirc ||
			!Object.prototype.hasOwnProperty.call(Config.values.webirc, this.host)
		) {
			return null;
		}

		const webircObject = {
			password: Config.values.webirc[this.host],
			username: "thelounge",
			address: client.config.browser?.ip,
			hostname: client.config.browser?.hostname,
			options: {},
		};

		// https://ircv3.net/specs/extensions/webirc#options
		if (client.config.browser?.isSecure) {
			webircObject.options = {
				secure: true,
			};
		}

		if (typeof Config.values.webirc[this.host] === "function") {
			webircObject.password = null;

			return Config.values.webirc[this.host](webircObject, this) as typeof webircObject;
		}

		return webircObject;
	}

	edit(this: NetworkWithIrcFramework, client: Client, args: any) {
		const oldNetworkName = this.name;
		const oldNick = this.nick;
		const oldRealname = this.realname;

		this.keepNick = null;
		this.nick = args.nick;
		this.host = String(args.host || "");
		this.name = String(args.name || "") || this.host;
		this.port = parseInt(args.port, 10);
		this.tls = !!args.tls;
		this.rejectUnauthorized = !!args.rejectUnauthorized;
		this.password = String(args.password || "");
		this.username = String(args.username || "");
		this.realname = String(args.realname || "");
		this.leaveMessage = String(args.leaveMessage || "");
		this.sasl = String(args.sasl || "");
		this.saslAccount = String(args.saslAccount || "");
		this.saslPassword = String(args.saslPassword || "");

		this.proxyHost = String(args.proxyHost || "");
		this.proxyPort = parseInt(args.proxyPort, 10);
		this.proxyUsername = String(args.proxyUsername || "");
		this.proxyPassword = String(args.proxyPassword || "");
		this.proxyEnabled = !!args.proxyEnabled;

		// Split commands into an array
		this.commands = String(args.commands || "")
			.replace(/\r\n|\r|\n/g, "\n")
			.split("\n")
			.filter((command) => command.length > 0);

		// Sync lobby channel name
		this.getLobby().name = this.name;

		if (!this.validate(client)) {
			return;
		}

		if (this.name !== oldNetworkName) {
			// Send updated network name to all connected clients
			client.emit("network:name", {
				uuid: this.uuid,
				name: this.name,
			});
		}

		if (this.irc) {
			if (this.nick !== oldNick) {
				if (this.irc.connected) {
					// Send new nick straight away
					this.irc.changeNick(this.nick);
				} else {
					this.irc.user.nick = this.nick;

					// Update UI nick straight away if IRC is not connected
					client.emit("nick", {
						network: this.uuid,
						nick: this.nick,
					});
				}
			}

			if (
				this.irc.connected &&
				this.realname !== oldRealname &&
				this.irc.network.cap.isEnabled("setname")
			) {
				this.irc.raw("SETNAME", this.realname);
			}

			this.setIrcFrameworkOptions(client);

			if (this.irc.options?.username) {
				this.irc.user.username = this.irc.options.username;
			}

			if (this.irc.options?.gecos) {
				this.irc.user.gecos = this.irc.options.gecos;
			}
		}

		client.save();
	}

	destroy() {
		this.releaseIrcBudget?.();
		this.channels.forEach((channel) => channel.destroy());
	}

	isIgnoredUser(data: Hostmask) {
		return this.ignoreList.some((entry) => Helper.compareHostmask(entry, data));
	}

	setNick(this: Network, nick: string) {
		this.nick = nick;
		this.highlightRegex = new RegExp(
			// Do not match letters and numbers (unless IRC color)
			"(?:^|[^\\p{Letter}\\p{Number}]|\x03[0-9]{1,2})" +
				// Escape nickname, as it may contain regex stuff
				_.escapeRegExp(nick) +
				// Do not match letters and numbers
				"(?:[^\\p{Letter}\\p{Number}]|$)",

			// Case insensitive Unicode search
			"iu"
		);

		if (this.keepNick === nick) {
			this.keepNick = null;
		}

		if (this.irc?.options) {
			this.irc.options.nick = nick;
		}
	}

	getFilteredClone(lastActiveChannel?: number, lastMessage?: number): SharedNetwork {
		return {
			uuid: this.uuid,
			name: this.name,
			nick: this.nick,
			serverOptions: this.serverOptions,
			status: this.getNetworkStatus(),
			channels: this.channels.map((channel) =>
				channel.getFilteredClone(lastActiveChannel, lastMessage)
			),
		};
	}

	getNetworkStatus() {
		const status = {
			connected: false,
			secure: false,
		};

		if (this.irc && this.irc.connection && this.irc.connection.transport) {
			const transport = this.irc.connection.transport;

			if (transport.socket) {
				const isLocalhost = ["127.0.0.1", "::1"].includes(transport.socket.remoteAddress);
				const isAuthorized = transport.socket.encrypted && transport.socket.authorized;

				status.connected = transport.isConnected();
				status.secure = isAuthorized || isLocalhost;
			}
		}

		return status;
	}

	addChannel(newChan: Chan) {
		let index = this.channels.length; // Default to putting as the last item in the array

		// Don't sort special channels in amongst channels/users.
		if (newChan.type === ChanType.CHANNEL || newChan.type === ChanType.QUERY) {
			// We start at 1 so we don't test against the lobby
			for (let i = 1; i < this.channels.length; i++) {
				const compareChan = this.channels[i];

				// Negative if the new chan is alphabetically before the next chan in the list, positive if after
				if (
					newChan.name.localeCompare(compareChan.name, undefined, {
						sensitivity: "base",
					}) <= 0 ||
					(compareChan.type !== ChanType.CHANNEL && compareChan.type !== ChanType.QUERY)
				) {
					index = i;
					break;
				}
			}
		}

		this.channels.splice(index, 0, newChan);

		if (newChan.type === ChanType.QUERY && this.irc?.connected) {
			this.monitor(newChan.name);
		}

		return index;
	}

	quit(quitMessage?: string) {
		if (!this.irc) {
			return;
		}

		// https://ircv3.net/specs/extensions/sts#rescheduling-expiry-on-disconnect
		STSPolicies.refreshExpiration(this.host);

		this.irc.quit(quitMessage || this.leaveMessage || Config.values.leaveMessage);
	}

	exportForEdit() {
		const fieldsToReturn = [
			"uuid",
			"name",
			"nick",
			"password",
			"username",
			"realname",
			"leaveMessage",
			"sasl",
			"saslAccount",
			"saslPassword",
			"commands",
		];

		if (!Config.values.lockNetwork) {
			fieldsToReturn.push("host");
			fieldsToReturn.push("port");
			fieldsToReturn.push("tls");
			fieldsToReturn.push("rejectUnauthorized");
			fieldsToReturn.push(
				"proxyEnabled",
				"proxyHost",
				"proxyPort",
				"proxyUsername",
				"proxyPassword"
			);
		}

		const data = _.pick(this, fieldsToReturn) as Network;

		data.hasSTSPolicy = !!STSPolicies.get(this.host);

		return data;
	}

	export() {
		const network = _.pick(this, [
			"uuid",
			"awayMessage",
			"nick",
			"name",
			"host",
			"port",
			"tls",
			"userDisconnected",
			"rejectUnauthorized",
			"password",
			"username",
			"realname",
			"leaveMessage",
			"sasl",
			"saslAccount",
			"saslPassword",
			"commands",
			"ignoreList",

			"proxyHost",
			"proxyPort",
			"proxyUsername",
			"proxyEnabled",
			"proxyPassword",
		]) as Network;

		network.channels = this.channels
			.filter(function (channel) {
				return channel.type === ChanType.CHANNEL || channel.type === ChanType.QUERY;
			})
			.map(function (chan) {
				const keys = ["name", "muted"];

				if (chan.type === ChanType.CHANNEL) {
					keys.push("key");
				} else if (chan.type === ChanType.QUERY) {
					keys.push("type");
				}

				return _.pick(chan, keys);
				// Override the type because we're omitting ID
			}) as Channel[];

		return network;
	}

	getChannel(name: string | undefined) {
		// IRC events carry undefined here when the server omits the parameter
		if (typeof name !== "string") {
			return undefined;
		}

		name = name.toLowerCase();

		return _.find(this.channels, function (that, i) {
			// Skip network lobby (it's always unshifted into first position)
			return i > 0 && that.name.toLowerCase() === name;
		});
	}

	// For windows the server opens on its own (joins, private messages, whois
	// and ban list replies), which a hostile server could otherwise open endlessly.
	canAddChannel() {
		return this.channels.length < MAX_CHANNELS;
	}

	monitor(target: string) {
		// https://ircv3.net/specs/extensions/monitor#monitor-command:
		//  > This token takes an optional parameter, of the maximum amount of targets a client may have in their monitor list.
		//  > If no parameter is specified, there is no limit
		const limit = this.serverOptions.MONITOR;

		if (!this.irc || limit === null) {
			return;
		}

		target = target.toLowerCase();

		if (this.monitorList.includes(target) || this.toBeMonitored.includes(target)) {
			return;
		}

		if (limit > 0 && this.monitorList.length >= limit) {
			this.toBeMonitored.push(target);
			return;
		}

		this.irc.addMonitor(target);
		this.monitorList.push(target);
	}

	monitorBatch(targets: string[]) {
		const limit = this.serverOptions.MONITOR;

		if (!this.irc || limit === null || targets.length === 0) {
			return;
		}

		const toAdd: string[] = [];

		for (let target of targets) {
			target = target.toLowerCase();

			if (
				this.monitorList.includes(target) ||
				this.toBeMonitored.includes(target) ||
				toAdd.includes(target)
			) {
				continue;
			}

			if (limit > 0 && this.monitorList.length + toAdd.length >= limit) {
				this.toBeMonitored.push(target);
				continue;
			}

			toAdd.push(target);
		}

		// 512-byte IRC line minus "MONITOR + \r\n" overhead, with headroom.
		const MAX_TARGETS_BYTES = 480;
		const irc = this.irc;
		let chunk: string[] = [];
		let chunkBytes = 0;

		const flush = () => {
			if (chunk.length === 0) {
				return;
			}

			irc.raw("MONITOR", "+", chunk.join(","));
			this.monitorList.push(...chunk);
			chunk = [];
			chunkBytes = 0;
		};

		for (const target of toAdd) {
			if (chunk.length > 0 && chunkBytes + 1 + target.length > MAX_TARGETS_BYTES) {
				flush();
			}

			chunkBytes += (chunk.length === 0 ? 0 : 1) + target.length;
			chunk.push(target);
		}

		flush();
	}

	// A monitored nick changing name keeps its slot: releasing it first would let
	// a queued target take it and leave the open query without status.
	renameMonitor(oldTarget: string, newTarget: string) {
		if (!this.irc) {
			return;
		}

		oldTarget = oldTarget.toLowerCase();
		newTarget = newTarget.toLowerCase();

		const index = this.monitorList.indexOf(oldTarget);

		if (index === -1) {
			this.removeMonitor(oldTarget);
			this.monitor(newTarget);
			return;
		}

		this.irc.removeMonitor(oldTarget);
		this.irc.addMonitor(newTarget);
		this.monitorList[index] = newTarget;
	}

	removeMonitor(target: string) {
		if (!this.irc) {
			return;
		}

		target = target.toLowerCase();

		const wasMonitored = this.monitorList.includes(target);

		this.monitorList = this.monitorList.filter((monitored) => monitored !== target);
		this.toBeMonitored = this.toBeMonitored.filter((pending) => pending !== target);

		if (!wasMonitored) {
			return;
		}

		this.irc.removeMonitor(target);

		const next = this.toBeMonitored[0];

		if (next !== undefined && this.serverOptions.MONITOR !== null) {
			this.toBeMonitored.shift();
			this.monitor(next);
		}
	}

	getLobby() {
		return this.channels[0];
	}
}

export default Network;
