import _ from "lodash";
import log from "../log";
import Config from "../config";
import User from "./user";
import Msg from "./msg";
import storage from "../plugins/storage";
import Client from "../client";
import Network from "./network";
import Prefix from "./prefix";
import {MessageType, SharedMsg} from "../../shared/types/msg";
import {ChanType, SpecialChanType, ChanState} from "../../shared/types/chan";
import {SharedNetworkChan} from "../../shared/types/network";

// Bounds what one message can accumulate, so a reaction flood from a peer
// cannot grow memory, storage or the browser's render without limit.
export const MAX_REACTIONS_PER_MESSAGE = 64;
export const MAX_REACTIONS_PER_NICK_PER_MESSAGE = 8;

export type ChanConfig = {
	name: string;
	key?: string;
	muted?: boolean;
	type?: string;
};

class Chan {
	// TODO: don't force existence, figure out how to make TS infer it.
	id!: number;
	messages!: Msg[];
	name!: string;
	key!: string;
	topic!: string;
	firstUnread!: number;
	unread!: number;
	highlight!: number;
	users!: Map<string, User>;
	muted!: boolean;
	type!: ChanType;
	state!: ChanState;

	isOnline?: boolean | null;
	userAway!: string | null;
	special?: SpecialChanType;
	data?: any;
	closed?: boolean;
	num_users?: number;

	constructor(attr?: Partial<Chan>) {
		_.defaults(this, attr, {
			id: 0,
			messages: [],
			name: "",
			key: "",
			topic: "",
			type: ChanType.CHANNEL,
			state: ChanState.PARTED,
			firstUnread: 0,
			unread: 0,
			highlight: 0,
			users: new Map(),
			muted: false,
			userAway: null,
		});

		if (this.type === ChanType.QUERY) {
			this.isOnline = this.isOnline ?? null;
		}
	}

	destroy() {
		this.dereferencePreviews(this.messages);
	}

	pushMessage(client: Client, msg: Msg, increasesUnread = false) {
		const chanId = this.id;
		msg.id = client.idMsg++;

		// If this channel is open in any of the clients, do not increase unread counter
		const isOpen = _.find(client.attachedClients, {openChannel: chanId}) !== undefined;

		if (msg.self) {
			// reset counters/markers when receiving self-/echo-message
			this.unread = 0;
			this.firstUnread = msg.id;
			this.highlight = 0;
		} else if (!isOpen) {
			if (!this.firstUnread) {
				this.firstUnread = msg.id;
			}

			if (increasesUnread || msg.highlight) {
				this.unread++;
			}

			if (msg.highlight) {
				this.highlight++;
			}
		}

		client.emit("msg", {chan: chanId, msg, unread: this.unread, highlight: this.highlight});

		// Never store messages in public mode as the session
		// is completely destroyed when the page gets closed
		if (Config.values.public) {
			return;
		}

		// showInActive is only processed on "msg", don't need it on page reload
		if (msg.showInActive) {
			delete msg.showInActive;
		}

		this.writeUserLog(client, msg);

		if (Config.values.maxHistory >= 0 && this.messages.length > Config.values.maxHistory) {
			const deleted = this.messages.splice(
				0,
				this.messages.length - Config.values.maxHistory
			);

			// If maxHistory is 0, image would be dereferenced before client had a chance to retrieve it,
			// so for now, just don't implement dereferencing for this edge case.
			if (Config.values.maxHistory > 0) {
				this.dereferencePreviews(deleted);
			}
		}
	}

	dereferencePreviews(messages: Msg[]) {
		if (!Config.values.prefetch || !Config.values.prefetchStorage) {
			return;
		}

		messages.forEach((message) => {
			if (message.previews) {
				message.previews.forEach((preview) => {
					if (preview.thumb) {
						storage.dereference(preview.thumb);
						preview.thumb = "";
					}
				});
			}
		});
	}

	getSortedUsers(irc?: Network["irc"]) {
		const users = Array.from(this.users.values());

		// a PREFIX token sent without a value leaves `true` here
		if (!Array.isArray(irc?.network?.options?.PREFIX)) {
			return users;
		}

		const userModeSortPriority = {};
		irc.network.options.PREFIX.forEach((prefix, index) => {
			userModeSortPriority[prefix.symbol] = index;
		});

		userModeSortPriority[""] = 99; // No mode is lowest

		return users.sort(function (a, b) {
			if (a.mode === b.mode) {
				return a.nick.toLowerCase() < b.nick.toLowerCase() ? -1 : 1;
			}

			return userModeSortPriority[a.mode] - userModeSortPriority[b.mode];
		});
	}

	findMessage(msgId: number) {
		return this.messages.find((message) => message.id === msgId);
	}

	findUser(nick: string) {
		return this.users.get(nick.toLowerCase());
	}

	getUser(nick: string) {
		return this.findUser(nick) || new User({nick}, new Prefix([]));
	}

	setUser(user: User) {
		this.users.set(user.nick.toLowerCase(), user);
	}

	removeUser(user: User) {
		this.users.delete(user.nick.toLowerCase());
	}

	/**
	 * Get a clean clone of this channel that will be sent to the client.
	 * This function performs manual cloning of channel object for
	 * better control of performance and memory usage.
	 *
	 * @param {(int|bool)} lastActiveChannel - Last known active user channel id (needed to control how many messages are sent)
	 *                                         If true, channel is assumed active.
	 * @param {int} lastMessage - Last message id seen by active client to avoid sending duplicates.
	 */
	getFilteredClone(
		lastActiveChannel?: number | boolean,
		lastMessage?: number
	): SharedNetworkChan {
		let msgs: SharedMsg[];

		// If client is reconnecting, only send new messages that client has not seen yet
		if (lastMessage && lastMessage > -1) {
			// When reconnecting, always send up to 100 messages to prevent message gaps on the client
			// See https://github.com/thelounge/thelounge/issues/1883
			msgs = this.messages.filter((m) => m.id > lastMessage).slice(-100);
		} else {
			// If channel is active, send up to 100 last messages, for all others send just 1
			// Client will automatically load more messages whenever needed based on last seen messages
			const messagesToSend =
				lastActiveChannel === true || this.id === lastActiveChannel ? 100 : 1;
			msgs = this.messages.slice(-messagesToSend);
		}

		return {
			id: this.id,
			messages: msgs,
			totalMessages: this.messages.length,
			name: this.name,
			key: this.key,
			topic: this.topic,
			firstUnread: this.firstUnread,
			unread: this.unread,
			highlight: this.highlight,
			muted: this.muted,
			type: this.type,
			state: this.state,

			isOnline: this.isOnline,
			userAway: this.userAway,
			special: this.special,
			data: this.data,
			closed: this.closed,
			num_users: this.num_users,
		};
		// TODO: funny array mutation below might need to be reproduced
		// static optionalProperties = ["userAway", "special", "data", "closed", "num_users"];
		// return Object.keys(this).reduce((newChannel, prop) => {
		// 	if (Chan.optionalProperties.includes(prop)) {
		// 		if (this[prop] !== undefined || (Array.isArray(this[prop]) && this[prop].length)) {
		// 			newChannel[prop] = this[prop];
		// 		}
		// 	}
	}

	writeUserLog(client: Client, msg: Msg) {
		this.messages.push(msg);

		// Are there any logs enabled
		if (client.messageStorage.length === 0) {
			return;
		}

		const targetChannel: Chan = this;

		// Is this particular message or channel loggable
		if (!msg.isLoggable() || !this.isLoggable()) {
			// Because notices are nasty and can be shown in active channel on the client
			// if there is no open query, we want to always log notices in the sender's name
			if (msg.type === MessageType.NOTICE && msg.showInActive) {
				targetChannel.name = msg.from.nick || ""; // TODO: check if || works
			} else {
				return;
			}
		}

		// Find the parent network where this channel is in
		const target = client.find(this.id);

		if (!target) {
			return;
		}

		for (const messageStorage of client.messageStorage) {
			messageStorage.index(target.network, targetChannel, msg).catch((e: any) => {
				// The message is shown but will be missing from history. Never log
				// the driver error object: it embeds the bound message text.
				log.error(
					`Failed to store a message in ${targetChannel.name} for ${client.name}, ` +
						`it will be missing from history: ${
							e?.sqlMessage ?? e?.message ?? String(e)
						}`
				);
			});
		}
	}

	async loadMessages(client: Client, network: Network) {
		if (!this.isLoggable()) {
			return;
		}

		if (!network.irc) {
			// Network created, but misconfigured
			log.warn(
				`Failed to load messages for ${client.name}, network ${network.name} is not initialized.`
			);
			return;
		}

		if (!client.messageProvider) {
			if (network.irc.network.cap.isEnabled("znc.in/playback")) {
				// if we do have a message provider we might be able to only fetch partial history,
				// so delay the cap in this case.
				requestZncPlayback(this, network, 0);
			}

			return;
		}

		try {
			// Ids order messages on the client, so history gets a block reserved
			// before the read: messages arriving meanwhile must sort after it.
			let nextId = client.idMsg;
			client.idMsg += Config.values.maxHistory < 0 ? 100000 : Config.values.maxHistory;

			const stored = await client.messageProvider.getMessages(network, this, () => nextId++);

			if (stored.length === 0) {
				if (network.irc!.network.cap.isEnabled("znc.in/playback")) {
					requestZncPlayback(this, network, 0);
				}

				return;
			}

			// History loaded from storage needs its reactions reattached. A failure
			// there is handled inside, so it cannot cost the channel its history.
			await attachReactions(client, network, this, stored);

			// A message that arrived while the store was being read may already be in
			// its answer.
			const key = (m: Msg) => `${m.time.getTime()} ${m.type} ${m.from?.nick} ${m.text}`;
			const live = new Set(this.messages.map(key));
			const messages = stored.filter((m) => !live.has(key(m)));

			if (messages.length === 0) {
				if (network.irc!.network.cap.isEnabled("znc.in/playback")) {
					const from = Math.floor(stored[stored.length - 1].time.getTime() / 1000);

					requestZncPlayback(this, network, from);
				}

				return;
			}

			this.messages = messages.concat(this.messages);

			if (!this.firstUnread) {
				this.firstUnread = messages[messages.length - 1].id;
			}

			client.emit("more", {
				chan: this.id,
				messages: messages.slice(-100),
				totalMessages: messages.length,
			});

			if (network.irc!.network.cap.isEnabled("znc.in/playback")) {
				const from = Math.floor(messages[messages.length - 1].time.getTime() / 1000);

				requestZncPlayback(this, network, from);
			}
		} catch (err: any) {
			// Same reason as index(): the stringified driver error carries the
			// statement and its bound parameters.
			log.error(
				`Failed to load messages for ${client.name}: ${err.sqlMessage ?? err.message}`
			);
		}
	}

	// Keep the in-memory copy of a message in step with a reaction; a browser that
	// reconnects is served this array, not storage. "refused" means over a cap:
	// not to be relayed or stored. "unloaded" means the message is not in memory;
	// storage enforces the caps for those itself.
	applyReaction(
		target: string,
		nick: string,
		reaction: string,
		removed: boolean
	): "applied" | "unloaded" | "refused" {
		const message = this.messages.find((m) => m.msgid === target);

		if (!message) {
			return "unloaded";
		}

		if (!message.reactions) {
			message.reactions = [];
		}

		// Folded the same way storage dedupes the nick, so a nick that comes back
		// in a different case is not counted twice.
		const folded = nick.toLowerCase();
		const index = message.reactions.findIndex(
			(r) => r.nick.toLowerCase() === folded && r.reaction === reaction
		);

		if (removed) {
			if (index !== -1) {
				message.reactions.splice(index, 1);
			}

			return "applied";
		}

		if (index !== -1) {
			return "applied";
		}

		if (
			message.reactions.length >= MAX_REACTIONS_PER_MESSAGE ||
			message.reactions.filter((r) => r.nick.toLowerCase() === folded).length >=
				MAX_REACTIONS_PER_NICK_PER_MESSAGE
		) {
			return "refused";
		}

		message.reactions.push({target, reaction, nick, time: Date.now()});
		return "applied";
	}

	isLoggable() {
		return this.type === ChanType.CHANNEL || this.type === ChanType.QUERY;
	}

	setMuteStatus(muted: boolean) {
		this.muted = !!muted;
	}
}

// Attach stored reactions to a freshly loaded batch of messages.
//
// Shared with the "jump to message" context loader: a message reached by jumping
// has to render identically to the same message in normal scrollback, and it
// would not if only loadMessages did this.
//
// Never throws — reactions are decoration and must not be able to take the
// messages down with them.
export async function attachReactions(
	client: Client,
	network: Network,
	channel: Chan,
	messages: Msg[]
) {
	if (!client.messageProvider?.isEnabled) {
		return;
	}

	try {
		const msgids = messages.map((m) => m.msgid).filter((id): id is string => Boolean(id));

		if (msgids.length === 0) {
			return;
		}

		const reactions = await client.messageProvider.getReactions(network, channel, msgids);

		for (const message of messages) {
			const forMessage = message.msgid ? reactions.get(message.msgid) : undefined;

			if (forMessage?.length) {
				message.reactions = forMessage;
			}
		}
	} catch (err: any) {
		// Driver errors quote the failing statement and its parameters.
		log.error(`Failed to load reactions for ${client.name}: ${err.sqlMessage ?? err.message}`);
	}
}

function requestZncPlayback(channel: Chan, network: Network, from: number) {
	if (!network.irc) {
		throw new Error(
			`requestZncPlayback: no irc field on network "${network.name}", this is a bug`
		);
	}

	network.irc.raw("ZNC", "*playback", "PLAY", channel.name, from.toString());
}

export default Chan;

export type Channel = Chan;
