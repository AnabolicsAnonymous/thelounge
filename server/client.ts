import _ from "lodash";
import UAParser from "ua-parser-js";
import escapeRegExp from "lodash/escapeRegExp";
import crypto from "crypto";
import colors from "./colors";

import log from "./log";
import Chan, {ChanConfig, attachReactions} from "./models/chan";
import Msg from "./models/msg";
import Config from "./config";
import {condensedTypes} from "../shared/irc";
import {MessageType} from "../shared/types/msg";
import {SharedMention} from "../shared/types/mention";

import inputs from "./plugins/inputs";
import PublicClient from "./plugins/packages/publicClient";
import SqliteMessageStorage from "./plugins/messageStorage/sqlite";
import MariaDbMessageStorage from "./plugins/messageStorage/mariadb";
import TextFileMessageStorage from "./plugins/messageStorage/text";
import Network, {
	IgnoreListItem,
	MAX_CHANNELS,
	NetworkConfig,
	NetworkWithIrcFramework,
} from "./models/network";
import ClientManager from "./clientManager";
import {
	MessageAnchor,
	MessageStorage,
	SearchableMessageStorage,
} from "./plugins/messageStorage/types";
import {StorageCleaner} from "./storageCleaner";
import {
	SearchQuery,
	SearchResponse,
	MessageContextRequest,
	MessageContextResponse,
} from "../shared/types/storage";
import {SharedChan, ChanType} from "../shared/types/chan";
import {SharedNetwork} from "../shared/types/network";
import {ServerToClientEvents} from "../shared/types/socket-events";
import {requestOlderHistory} from "./plugins/irc-events/chathistory";
import {markRead} from "./plugins/irc-events/readmarker";
import {isPushEndpoint} from "./plugins/webpush";
import {IrcBudget, newIrcBudget} from "./plugins/ircLimits";

const events = [
	"away",
	"cap",
	"connection",
	"unhandled",
	"ctcp",
	"chghost",
	"error",
	"help",
	"info",
	"invite",
	"join",
	"kick",
	"list",
	"mode",
	"modelist",
	"monitor",
	"motd",
	"message",
	"names",
	"nick",
	"part",
	"quit",
	"sasl",
	"tagmsg",
	"topic",
	"welcome",
	"whois",
	"standard-reply",
	"chathistory",
	"readmarker",
	"redact",
	"rename",
	"metadata",
];

// Each network and session costs memory and a share of every save
const MAX_NETWORKS = 100;
const MAX_SESSIONS = 50;

type MoreResponse = {
	chan: number;
	messages: Msg[];
	totalMessages: number;
	serverHistoryExhausted?: boolean;
};

type ClientPushSubscription = {
	endpoint: string;
	keys: {
		p256dh: string;
		auth: string;
	};
};

// Why a context window came back empty. MessageContextResponse has no field for
// it yet (see the note on getContext), so it rides along as an extra property
// the client reads defensively. Without it every failure — a pruned row, a
// database that is down, a channel that has since closed — reaches the user as
// the same blank screen, which is what "I cannot jump and nothing tells me why"
// looks like from the browser.
export type MessageContextResponseWithError = MessageContextResponse & {error?: string};

export type UserConfig = {
	log: boolean;
	password: string;
	sessions: {
		[token: string]: {
			lastUse: number;
			ip: string;
			agent: string;
			pushSubscription?: ClientPushSubscription;
		};
	};
	clientSettings: {
		[key: string]: any;
	};
	browser?: {
		language?: string;
		ip?: string;
		hostname?: string;
		isSecure?: boolean;
	};
	networks?: NetworkConfig[];
};

class Client {
	awayMessage!: string;
	lastActiveChannel!: number;
	attachedClients!: {
		[socketId: string]: {token: string; openChannel: number};
	};
	config!: UserConfig;
	id: string;
	idMsg!: number;
	idChan!: number;
	name!: string;
	networks!: Network[];
	mentions!: SharedMention[];
	manager!: ClientManager;
	messageStorage!: MessageStorage[];
	highlightRegex!: RegExp | null;
	highlightExceptionRegex!: RegExp | null;
	messageProvider?: SearchableMessageStorage;
	// what all of this user's networks may make the IRC library hold
	ircBudget: IrcBudget = newIrcBudget();

	fileHash!: string;

	constructor(manager: ClientManager, name?: string, config = {} as UserConfig) {
		this.id = crypto.randomUUID();
		_.merge(this, {
			awayMessage: "",
			lastActiveChannel: -1,
			attachedClients: {},
			config: config,
			idChan: 1,
			idMsg: 1,
			name: name,
			networks: [],
			mentions: [],
			manager: manager,
			messageStorage: [],
			highlightRegex: null,
			highlightExceptionRegex: null,
			messageProvider: undefined,
		});

		const client = this;

		client.config.log = Boolean(client.config.log);
		client.config.password = String(client.config.password);

		if (!Config.values.public && client.config.log) {
			const wantsSqlite = Config.values.messageStorage.includes("sqlite");
			const wantsMariaDb = Config.values.messageStorage.includes("mariadb");

			// Both want to be the messageProvider, and there is only one of those.
			// Rather than silently letting whichever is constructed last win, refuse
			// the ambiguous configuration outright.
			if (wantsSqlite && wantsMariaDb) {
				throw new Error(
					"messageStorage cannot contain both 'sqlite' and 'mariadb'; pick one message provider"
				);
			}

			if (wantsSqlite) {
				// Kept concretely typed: the CLI tools reach for sqlite-only methods
				// like vacuum(), while messageProvider is only the generic interface.
				const sqliteProvider = new SqliteMessageStorage(client.name);
				client.messageProvider = sqliteProvider;
				client.messageStorage.push(sqliteProvider);
			}

			if (wantsMariaDb) {
				const mariaProvider = new MariaDbMessageStorage(client.name);
				client.messageProvider = mariaProvider;
				client.messageStorage.push(mariaProvider);
			}

			// Retention applies to whichever backend is the message provider. It
			// used to be started only for sqlite, which meant a mariadb deployment
			// silently retained everything for ever with no warning either way.
			if (client.messageProvider && Config.values.storagePolicy.enabled) {
				log.info(
					`Activating storage cleaner. Policy: ${Config.values.storagePolicy.deletionPolicy}. MaxAge: ${Config.values.storagePolicy.maxAgeDays} days`
				);
				const cleaner = new StorageCleaner(client.messageProvider);
				cleaner.start();
			}

			if (Config.values.messageStorage.includes("text")) {
				client.messageStorage.push(new TextFileMessageStorage(client.name));
			}

			for (const messageStorage of client.messageStorage) {
				try {
					messageStorage.enable();
				} catch (e: any) {
					log.error(e);
				}
			}
		}

		if (!_.isPlainObject(client.config.sessions)) {
			client.config.sessions = {};
		}

		if (!_.isPlainObject(client.config.clientSettings)) {
			client.config.clientSettings = {};
		}

		if (!_.isPlainObject(client.config.browser)) {
			client.config.browser = {};
		}

		if (client.config.clientSettings.awayMessage) {
			client.awayMessage = client.config.clientSettings.awayMessage;
		}

		client.config.clientSettings.searchEnabled = client.messageProvider !== undefined;

		client.compileCustomHighlights();

		_.forOwn(client.config.sessions, (session) => {
			if (session.pushSubscription) {
				this.registerPushSubscription(session, session.pushSubscription, true);
			}
		});
	}

	connect() {
		const client = this;

		if (client.networks.length !== 0) {
			throw new Error(`${client.name} is already connected`);
		}

		(client.config.networks || []).forEach((network) => client.connectToNetwork(network, true));

		// Networks are stored directly in the client object
		// We don't need to keep it in the config object
		delete client.config.networks;

		if (client.name) {
			log.info(`User ${colors.bold(client.name)} loaded`);

			// Networks are created instantly, but to reduce server load on startup
			// We randomize the IRC connections and channel log loading
			let delay = client.manager.clients.length * 500;
			client.networks.forEach((network) => {
				setTimeout(() => {
					network.channels.forEach((channel) => {
						void channel.loadMessages(client, network);
					});

					if (!network.userDisconnected && network.irc) {
						network.irc.connect();
					}
				}, delay);

				delay += 1000 + Math.floor(Math.random() * 1000);
			});

			client.fileHash = client.manager.getDataToSave(client).newHash;
		}
	}

	createChannel(attr: Partial<Chan>) {
		const chan = new Chan(attr);
		chan.id = this.idChan++;

		return chan;
	}

	emit<Ev extends keyof ServerToClientEvents>(
		event: Ev,
		...args: Parameters<ServerToClientEvents[Ev]>
	) {
		if (this.manager !== null) {
			this.manager.sockets.in(this.id).emit(event, ...args);
		}
	}

	find(channelId: number) {
		let network: Network | null = null;
		let chan: Chan | null | undefined = null;

		for (const n of this.networks) {
			chan = _.find(n.channels, {id: channelId});

			if (chan) {
				network = n;
				break;
			}
		}

		if (network && chan) {
			return {network, chan};
		}

		return false;
	}

	networkFromConfig(args: Record<string, any>): Network {
		const client = this;

		let channels: Chan[] = [];

		// The lobby takes one of the network's windows
		let skipped = 0;

		if (Array.isArray(args.channels)) {
			let badChanConf = false;
			skipped = Math.max(0, args.channels.length - (MAX_CHANNELS - 1));

			args.channels.slice(0, MAX_CHANNELS - 1).forEach((chan: ChanConfig) => {
				if (
					!_.isPlainObject(chan) ||
					typeof chan.name !== "string" ||
					(chan.type && typeof chan.type !== "string")
				) {
					badChanConf = true;
					return;
				}

				const type = ChanType[(chan.type || "channel").toUpperCase()];

				if (!chan.name || !type) {
					badChanConf = true;
					return;
				}

				channels.push(
					client.createChannel({
						name: chan.name,
						key: typeof chan.key === "string" ? chan.key : "",
						type: type,
						muted: chan.muted,
					})
				);
			});

			if (badChanConf && client.name) {
				log.warn(
					"User '" +
						client.name +
						"' on network '" +
						String(args.name) +
						"' has an invalid channel which has been ignored"
				);
			}

			// `join` is kept for backwards compatibility when updating from versions <2.0
			// also used by the "connect" window
		} else if (typeof args.join === "string" && args.join) {
			const names = args.join.replace(/,/g, " ").split(/\s+/g);
			skipped = Math.max(0, names.length - (MAX_CHANNELS - 1));
			channels = names.slice(0, MAX_CHANNELS - 1).map((chan: string) => {
				if (!chan.match(/^[#&!+]/)) {
					chan = `#${chan}`;
				}

				return client.createChannel({
					name: chan,
				});
			});
		}

		// TODO; better typing for args
		const network = new Network({
			uuid: args.uuid,
			name: String(
				args.name || (Config.values.lockNetwork ? Config.values.defaults.name : "") || ""
			),
			host: String(args.host || ""),
			port: parseInt(String(args.port), 10),
			tls: !!args.tls,
			userDisconnected: !!args.userDisconnected,
			rejectUnauthorized: !!args.rejectUnauthorized,
			password: String(args.password || ""),
			nick: String(args.nick || ""),
			username: String(args.username || ""),
			realname: String(args.realname || ""),
			leaveMessage: String(args.leaveMessage || ""),
			sasl: String(args.sasl || ""),
			saslAccount: String(args.saslAccount || ""),
			saslPassword: String(args.saslPassword || ""),
			commands: (args.commands as string[]) || [],
			channels: channels,
			ignoreList: args.ignoreList ? (args.ignoreList as IgnoreListItem[]) : [],

			proxyEnabled: !!args.proxyEnabled,
			proxyHost: String(args.proxyHost || ""),
			proxyPort: parseInt(args.proxyPort, 10),
			proxyUsername: String(args.proxyUsername || ""),
			proxyPassword: String(args.proxyPassword || ""),
		});

		if (skipped > 0) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					type: MessageType.ERROR,
					text: `A network can have at most ${MAX_CHANNELS} windows, so ${skipped} channels were not added.`,
				}),
				true
			);
		}

		return network;
	}

	connectToNetwork(args: Record<string, any>, isStartup = false) {
		const client = this;

		if (!isStartup && client.networks.length >= MAX_NETWORKS) {
			// The window the user is looking at is where they will see why
			const target = client.find(client.lastActiveChannel);

			if (target) {
				target.chan.pushMessage(
					client,
					new Msg({
						type: MessageType.ERROR,
						text: `You can have at most ${MAX_NETWORKS} networks, so this one was not added.`,
					})
				);
			}

			return;
		}

		// Get channel id for lobby before creating other channels for nicer ids
		const lobbyChannelId = client.idChan++;

		const network = this.networkFromConfig(args);

		// Set network lobby channel id
		network.getLobby().id = lobbyChannelId;

		client.networks.push(network);
		client.emit("network", {
			network: network.getFilteredClone(this.lastActiveChannel, -1),
		});

		if (!network.validate(client)) {
			return;
		}

		(network as NetworkWithIrcFramework).createIrcFramework(client);

		// TODO
		// eslint-disable-next-line @typescript-eslint/no-misused-promises
		events.forEach(async (plugin) => {
			(await import(`./plugins/irc-events/${plugin}`)).default.apply(client, [
				network.irc,
				network,
			]);
		});

		if (network.userDisconnected) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					text: "You have manually disconnected from this network before, use the /connect command to connect again.",
				}),
				true
			);
		} else if (!isStartup) {
			// irc is created in createIrcFramework
			// TODO; fix type
			network.irc!.connect();
		}

		if (!isStartup) {
			client.save();
			network.channels.forEach((channel) => {
				void channel.loadMessages(client, network);
			});
		}
	}

	generateToken(callback: (token: string) => void) {
		crypto.randomBytes(64, (err, buf) => {
			if (err) {
				throw err;
			}

			callback(buf.toString("hex"));
		});
	}

	calculateTokenHash(token: string) {
		return crypto.createHash("sha512").update(token).digest("hex");
	}

	updateSession(token: string, ip: string, request: any) {
		const client = this;
		const agent = UAParser(request.headers["user-agent"] || "");
		let friendlyAgent = "";

		if (agent.browser.name) {
			friendlyAgent = `${agent.browser.name} ${agent.browser.major || ""}`;
		} else {
			friendlyAgent = "Unknown browser";
		}

		if (agent.os.name) {
			friendlyAgent += ` on ${agent.os.name}`;

			if (agent.os.version) {
				friendlyAgent += ` ${agent.os.version}`;
			}
		}

		client.config.sessions[token] = _.assign(client.config.sessions[token], {
			lastUse: Date.now(),
			ip: ip,
			agent: friendlyAgent,
		});

		// Every password sign-in adds a session, so the least recently used go first
		const attached = new Set(_.map(client.attachedClients, "token"));
		const stale = Object.keys(client.config.sessions)
			.filter((key) => key !== token && !attached.has(key))
			.sort(
				(a, b) =>
					(client.config.sessions[a].lastUse || 0) -
					(client.config.sessions[b].lastUse || 0)
			);

		for (const key of stale.slice(
			0,
			Math.max(0, _.size(client.config.sessions) - MAX_SESSIONS)
		)) {
			delete client.config.sessions[key];
		}

		client.save();
	}

	setPassword(hash: string, callback: (success: boolean) => void) {
		const client = this;

		const oldHash = client.config.password;
		client.config.password = hash;
		client.manager.saveUser(client, function (err) {
			if (err) {
				// If user file fails to write, reset it back
				client.config.password = oldHash;
				return callback(false);
			}

			return callback(true);
		});
	}

	input(data) {
		const client = this;
		const text: string = data.text;

		// This is either a normal message or a command escaped with a leading '/'
		const isMessage = text.charAt(0) !== "/" || text.charAt(1) === "/";

		// Networks supporting draft/multiline take the whole message as a single
		// batch, everything else has to be sent one line at a time.
		if (isMessage && text.includes("\n")) {
			const target = client.find(data.target);

			if (target && target.network.irc?.network.cap.isEnabled("draft/multiline")) {
				client.inputLine(data);
				return;
			}
		}

		text.split("\n").forEach((line) => {
			data.text = line;
			client.inputLine(data);
		});
	}

	inputLine(data) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return;
		}

		// Sending a message to a channel is higher priority than merely opening one
		// so that reloading the page will open this channel
		this.lastActiveChannel = target.chan.id;

		let text: string = data.text;

		// This is either a normal message or a command escaped with a leading '/'
		if (text.charAt(0) !== "/" || text.charAt(1) === "/") {
			if (target.chan.type === ChanType.LOBBY) {
				target.chan.pushMessage(
					this,
					new Msg({
						type: MessageType.ERROR,
						text: "Messages can not be sent to lobbies.",
					})
				);
				return;
			}

			text = "say " + text.replace(/^\//, "");
		} else {
			text = text.substring(1);
		}

		const args = text.split(" ");
		const cmd = args?.shift()?.toLowerCase() || "";

		const irc = target.network.irc;
		const connected = irc?.connected;

		const emitFailureDisconnected = () => {
			target.chan.pushMessage(
				this,
				new Msg({
					type: MessageType.ERROR,
					text: "You are not connected to the IRC network, unable to send your command.",
				})
			);
		};

		const plugin = inputs.userInputs.get(cmd);

		if (plugin) {
			if (!connected && !plugin.allowDisconnected) {
				emitFailureDisconnected();
				return;
			}

			plugin.input.apply(client, [
				target.network,
				target.chan,
				cmd,
				args,
				{replyTo: data.replyTo},
			]);
			return;
		}

		const extPlugin = inputs.pluginCommands.get(cmd);

		if (extPlugin) {
			if (!connected && !extPlugin.allowDisconnected) {
				emitFailureDisconnected();
				return;
			}

			extPlugin.input(
				new PublicClient(client, extPlugin.packageInfo),
				{network: target.network, chan: target.chan},
				cmd,
				args
			);
			return;
		}

		if (!connected) {
			emitFailureDisconnected();
			return;
		}

		// TODO: fix
		irc!.raw(text);
	}

	compileCustomHighlights() {
		function compileHighlightRegex(customHighlightString: string) {
			if (typeof customHighlightString !== "string") {
				return null;
			}

			// Ensure we don't have empty strings in the list of highlights
			const highlightsTokens = customHighlightString
				.split(",")
				.map((highlight) => escapeRegExp(highlight.trim()))
				.filter((highlight) => highlight.length > 0);

			if (highlightsTokens.length === 0) {
				return null;
			}

			return new RegExp(
				`(?:^|[ .,+!?|/:<>(){}'"@&~-])(?:${highlightsTokens.join(
					"|"
				)})(?:$|[ .,+!?|/:<>(){}'"-])`,
				"i"
			);
		}

		this.highlightRegex = compileHighlightRegex(this.config.clientSettings.highlights);
		this.highlightExceptionRegex = compileHighlightRegex(
			this.config.clientSettings.highlightExceptions
		);
	}

	// Returns null when there is nothing to send now; a page fetched from the IRC
	// server's history is handed to `later` once it arrives.
	more(data, later?: (history: MoreResponse) => void) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return null;
		}

		const chan = target.chan;
		let messages: Msg[] = [];
		let index = 0;

		// If client requests -1, send last 100 messages
		if (data.lastId < 0) {
			index = chan.messages.length;
		} else {
			index = chan.messages.findIndex((val) => val.id === data.lastId);
		}

		// Everything we hold is already shown, so page back on the server
		if (
			index === 0 &&
			later &&
			requestOlderHistory(target.network, chan, (older, exhausted) =>
				later({
					chan: chan.id,
					messages: older,
					totalMessages: chan.messages.length,
					serverHistoryExhausted: exhausted,
				})
			)
		) {
			return null;
		}

		// If requested id is not found, an empty array will be sent
		if (index > 0) {
			let startIndex = index;

			if (data.condensed) {
				// Limit to 1000 messages (that's 10x normal limit)
				const indexToStop = Math.max(0, index - 1000);
				let realMessagesLeft = 100;

				for (let i = index - 1; i >= indexToStop; i--) {
					startIndex--;

					// Do not count condensed messages towards the 100 messages
					if (condensedTypes.has(chan.messages[i].type)) {
						continue;
					}

					// Count up actual 100 visible messages
					if (--realMessagesLeft === 0) {
						break;
					}
				}
			} else {
				startIndex = Math.max(0, index - 100);
			}

			messages = chan.messages.slice(startIndex, index);
		}

		return {
			chan: chan.id,
			messages: messages,
			totalMessages: chan.messages.length,
		};
	}

	clearHistory(data) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return;
		}

		target.chan.messages = [];
		target.chan.unread = 0;
		target.chan.highlight = 0;
		target.chan.firstUnread = 0;

		client.emit("history:clear", {
			target: target.chan.id,
		});

		if (!target.chan.isLoggable()) {
			return;
		}

		for (const messageStorage of this.messageStorage) {
			messageStorage.deleteChannel(target.network, target.chan).catch((e: any) => {
				log.error(e);
			});
		}
	}

	async search(query: SearchQuery): Promise<SearchResponse> {
		// The payload is whatever the socket sent, so it is bounded here rather
		// than in the store: a multi-megabyte searchTerm becomes a LIKE pattern
		// the server has to drag across every row, and a huge offset used to be
		// pasted straight into SQL.
		const searchTerm =
			typeof query.searchTerm === "string" ? query.searchTerm.slice(0, 512) : "";
		const offset =
			Number.isFinite(query.offset) && query.offset > 0
				? Math.min(Math.floor(query.offset), 1_000_000)
				: 0;

		// A cursor with a NaN or Infinity in it silently matches nothing (or
		// everything, depending on the driver's coercion), so drop it rather than
		// pass it on — the caller then gets the first page instead of a wrong one.
		const before =
			query.before && Number.isFinite(query.before.time) && Number.isFinite(query.before.id)
				? {time: Math.floor(query.before.time), id: Math.floor(query.before.id)}
				: undefined;

		const sanitized: SearchQuery = {
			...query,
			networkUuid: typeof query.networkUuid === "string" ? query.networkUuid : "",
			channelName: typeof query.channelName === "string" ? query.channelName : "",
			searchTerm,
			offset,
			before,
		};

		// The client drops any response whose echoed query differs from the one it
		// is waiting on, and never clears its spinner if it does. So sanitisation
		// applies to what the store is asked for, never to what goes back out: the
		// caller's own searchTerm, offset and cursor are echoed verbatim.
		if (!this.messageProvider?.isEnabled) {
			return {
				...sanitized,
				searchTerm: query.searchTerm,
				offset: query.offset,
				before: query.before,
				results: [],
				pageSize: 0,
			};
		}

		const response = await this.messageProvider.search(sanitized);

		return {
			...response,
			searchTerm: query.searchTerm,
			offset: query.offset,
			before: query.before,
		};
	}

	// Backs "jump to this message": given a row the client already knows about
	// (a search hit or a mention), return that message with the conversation
	// around it, so it can be shown in context rather than in isolation.
	//
	// Never returns null and never throws its way out silently: every outcome,
	// including "that channel is gone" and "storage is off", comes back as a
	// response carrying `error`. The client shows a spinner until something
	// arrives, so any path that answers with nothing hangs it for ever, and a
	// blank screen with no reason on it is indistinguishable from the feature
	// being broken.
	async getContext(data: MessageContextRequest): Promise<MessageContextResponseWithError> {
		const requestId = toFiniteNumber(data.requestId) ?? 0;
		const chanId = toFiniteNumber(data.target) ?? -1;
		const msgid =
			typeof data.msgid === "string" && data.msgid.length > 0 ? data.msgid : undefined;

		const empty = (error?: string): MessageContextResponseWithError => ({
			chan: chanId,
			requestId,
			anchorDbId: null,
			anchorMsgid: msgid,
			messages: [],
			error,
		});

		const target = this.find(chanId);

		if (!target) {
			return empty("That channel is no longer open, so its history cannot be shown.");
		}

		// dbId wins: it exists for every stored row, whereas msgid is NULL for
		// anything imported or older than the column.
		//
		// Coerced rather than type-checked: this value starts life as a route
		// query parameter, i.e. the string "12345". Number.isFinite("12345") is
		// false, so demanding a number here would have discarded a perfectly good
		// anchor and answered "no such message" to every jump made from a link.
		const dbId = toFiniteNumber(data.dbId);
		const anchor: MessageAnchor | null =
			dbId !== undefined && dbId > 0 ? {id: Math.floor(dbId)} : msgid ? {msgid} : null;

		if (!anchor) {
			return empty("That message has no storage id, so there is nothing to look up.");
		}

		if (!this.messageProvider?.isEnabled) {
			return empty("Message storage is not available on this server right now.");
		}

		// Bounded so a client cannot ask the store for an arbitrarily large window.
		const clamp = (value: number | undefined, fallback: number, max: number) => {
			const num = toFiniteNumber(value);
			return num === undefined ? fallback : Math.max(0, Math.min(Math.floor(num), max));
		};

		const before = clamp(data.before, 100, 500);
		const after = clamp(data.after, 100, 500);

		const messages = await this.messageProvider.getMessagesAround(
			target.network,
			target.chan,
			anchor,
			before,
			after,
			() => this.idMsg++
		);

		if (messages.length === 0) {
			return empty(
				"That message is no longer stored, so there is nothing to show around it."
			);
		}

		// Same treatment normal history gets, otherwise a jumped-to message
		// renders without the reactions it has everywhere else.
		await attachReactions(this, target.network, target.chan, messages);

		// Both stores select their row id, so the window's own rows are what
		// locate the anchor inside it. The msgid path can still miss — a row whose
		// msgid was dropped at insert time, for instance — and when it does, the
		// window is still worth showing, so this reports "here it is, I just
		// cannot point at the exact line" rather than throwing the messages away.
		const anchorDbId =
			"id" in anchor
				? messages.find((m) => m.dbId === anchor.id)?.dbId ?? anchor.id
				: messages.find((m) => m.msgid === anchor.msgid)?.dbId ?? null;

		return {
			chan: target.chan.id,
			requestId,
			anchorDbId,
			anchorMsgid: msgid,
			messages,
		};
	}

	open(socketId: string, target: number) {
		// Due to how socket.io works internally, normal events may arrive later than
		// the disconnect event, and because we can't control this timing precisely,
		// process this event normally even if there is no attached client anymore.
		const attachedClient =
			this.attachedClients[socketId] ||
			({} as Record<string, typeof this.attachedClients[0]>);

		// The window being left was read up to now
		const previous = this.find(attachedClient.openChannel);

		if (previous) {
			markRead(previous.network, previous.chan);
		}

		// Opening a window like settings
		if (target === null) {
			attachedClient.openChannel = -1;
			return;
		}

		const targetNetChan = this.find(target);

		if (!targetNetChan) {
			return;
		}

		markRead(targetNetChan.network, targetNetChan.chan);
		targetNetChan.chan.unread = 0;
		targetNetChan.chan.highlight = 0;

		if (targetNetChan.chan.messages.length > 0) {
			targetNetChan.chan.firstUnread =
				targetNetChan.chan.messages[targetNetChan.chan.messages.length - 1].id;
		}

		attachedClient.openChannel = targetNetChan.chan.id;
		this.lastActiveChannel = targetNetChan.chan.id;

		this.emit("open", targetNetChan.chan.id);
	}

	sortChannels(netid: SharedNetwork["uuid"], order: SharedChan["id"][]) {
		const network = _.find(this.networks, {uuid: netid});

		if (!network) {
			return;
		}

		network.channels.sort((a, b) => {
			// Always sort lobby to the top regardless of what the client has sent
			// Because there's a lot of code that presumes channels[0] is the lobby
			if (a.type === ChanType.LOBBY) {
				return -1;
			} else if (b.type === ChanType.LOBBY) {
				return 1;
			}

			return order.indexOf(a.id) - order.indexOf(b.id);
		});
		this.save();
		// Sync order to connected clients
		this.emit("sync_sort:channels", {
			network: network.uuid,
			order: network.channels.map((obj) => obj.id),
		});
	}

	sortNetworks(order: SharedNetwork["uuid"][]) {
		this.networks.sort((a, b) => order.indexOf(a.uuid) - order.indexOf(b.uuid));
		this.save();
		// Sync order to connected clients
		this.emit("sync_sort:networks", {
			order: this.networks.map((obj) => obj.uuid),
		});
	}

	names(data: {target: number}) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return;
		}

		client.emit("names", {
			id: target.chan.id,
			users: target.chan.getSortedUsers(target.network.irc),
		});
	}

	part(network: Network, chan: Chan) {
		const client = this;

		if (chan.type === ChanType.QUERY) {
			network.removeMonitor(chan.name);
		}

		network.channels = _.without(network.channels, chan);
		client.mentions = client.mentions.filter((msg) => !(msg.chanId === chan.id));
		chan.destroy();
		client.save();
		client.emit("part", {
			chan: chan.id,
		});
	}

	async quit(signOut?: boolean) {
		const sockets = this.manager.sockets.sockets;
		const room = sockets.adapter.rooms.get(this.id);

		if (room) {
			for (const user of room) {
				const socket = sockets.sockets.get(user);

				if (socket) {
					if (signOut) {
						socket.emit("sign-out");
					}

					socket.disconnect();
				}
			}
		}

		this.networks.forEach((network) => {
			network.quit();
			network.destroy();
		});

		// Awaited so buffered writes reach disk before the process goes away.
		const closes = await Promise.allSettled(
			this.messageStorage.map((messageStorage) => messageStorage.close())
		);

		for (const result of closes) {
			if (result.status === "rejected") {
				log.error(result.reason);
			}
		}
	}

	clientAttach(socketId: string, token: string) {
		const client = this;

		if (client.awayMessage && _.size(client.attachedClients) === 0) {
			client.networks.forEach(function (network) {
				// Only remove away on client attachment if
				// there is no away message on this network
				if (network.irc && !network.awayMessage) {
					network.irc.raw("AWAY");
				}
			});
		}

		const openChannel = client.lastActiveChannel;
		client.attachedClients[socketId] = {token, openChannel};
	}

	clientDetach(socketId: string) {
		const client = this;

		delete this.attachedClients[socketId];

		if (client.awayMessage && _.size(client.attachedClients) === 0) {
			client.networks.forEach(function (network) {
				// Only set away on client deattachment if
				// there is no away message on this network
				if (network.irc && !network.awayMessage) {
					network.irc.raw("AWAY", client.awayMessage);
				}
			});
		}
	}

	// TODO: type session to this.attachedClients
	registerPushSubscription(session: any, subscription: PushSubscriptionJSON, noSave = false) {
		if (
			!_.isPlainObject(subscription) ||
			!isPushEndpoint(subscription.endpoint) ||
			!_.isPlainObject(subscription.keys) ||
			!subscription.keys || // TS compiler doesn't understand isPlainObject
			typeof subscription.keys.p256dh !== "string" ||
			typeof subscription.keys.auth !== "string"
		) {
			// noSave is set while loading the user, so this is said once per saved subscription
			if (noSave) {
				log.warn(
					`Dropped a saved push subscription of ${String(
						this.name
					)}: it is not for a browser push service this server sends to`
				);
			}

			session.pushSubscription = null;
			return;
		}

		const data = {
			endpoint: subscription.endpoint,
			keys: {
				p256dh: subscription.keys.p256dh,
				auth: subscription.keys.auth,
			},
		};

		session.pushSubscription = data;

		if (!noSave) {
			this.save();
		}

		return data;
	}

	unregisterPushSubscription(token: string) {
		this.config.sessions[token].pushSubscription = undefined;
		this.save();
	}

	save = _.debounce(
		function SaveClient(this: Client) {
			if (Config.values.public) {
				return;
			}

			const client = this;
			client.manager.saveUser(client);
		},
		5000,
		{maxWait: 20000}
	);
}

export default Client;

// Anything that reaches the server through a URL arrives as a string, so a
// socket payload assembled from route query parameters carries "12345" where the
// type says 12345. Coercing is the difference between honouring such a request
// and dropping it without a word, which is the failure mode that looks exactly
// like the feature not being there. Booleans, arrays and objects are rejected
// outright: Number([]) is 0 and Number(true) is 1, and neither is a message id.
function toFiniteNumber(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}

	if (typeof value === "string" && value.trim().length > 0) {
		const num = Number(value);
		return Number.isFinite(num) ? num : undefined;
	}

	return undefined;
}

// TODO: this should exist elsewhere?
export type IrcEventHandler = (
	this: Client,
	irc: NetworkWithIrcFramework["irc"],
	network: NetworkWithIrcFramework
) => void;
