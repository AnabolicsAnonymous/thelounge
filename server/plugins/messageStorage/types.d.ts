import {Channel} from "../../models/channel";
import {Message} from "../../models/message";
import {Network} from "../../models/network";
import Client from "../../client";
import {SearchQuery, SearchResponse} from "../../../shared/types/storage";
import type {MessageType} from "../../../shared/types/msg";
import type {Reaction} from "../../../shared/types/reaction";

export type DeletionRequest = {
	olderThanDays: number;
	messageTypes: MessageType[] | null; // null means no restriction
	limit: number; // -1 means unlimited
};

// Every data operation is async so a backend can talk to a real database server
// over a socket. The sqlite backend satisfies this trivially (node:sqlite is
// synchronous), but the contract has to allow for awaiting or a networked
// backend like mariadb cannot implement it.
//
// enable() deliberately stays synchronous: Client's constructor calls it, and
// making construction async would ripple through ClientManager and the auth
// plugins. A backend that needs to establish a connection should kick it off in
// enable() and have every other method await its own readiness.
interface MessageStorage {
	isEnabled: boolean;

	enable(): void;

	close(): Promise<void>;

	index(network: Network, channel: Channel, msg: Message): Promise<void>;

	deleteChannel(network: Network, channel: Channel): Promise<void>;

	getMessages(network: Network, channel: Channel, nextID: () => number): Promise<Message[]>;

	canProvideMessages(): boolean;

	// Clears the text of every stored message with this msgid in the channel
	// and marks it redacted. Optional: text logs cannot be rewritten.
	redactMessage?(network: Network, channel: Channel, msgid: string): Promise<void>;

	// Moves the channel's history from oldName to channel.name, merging into
	// anything already stored under the new name.
	renameChannel?(network: Network, channel: Channel, oldName: string): Promise<void>;
}

type SearchFunction = (query: SearchQuery) => Promise<SearchResponse>;

// How to identify the message to jump to.
//
// `msgid` is the IRCv3 message id and is what CHATHISTORY speaks, but it only
// exists for messages received after the msgid column was introduced — every
// older row has NULL there. `id` is the storage's own row id, which every stored
// message has, so it is the one that works against an existing archive.
export type MessageAnchor = {id: number} | {msgid: string};

export interface SearchableMessageStorage extends MessageStorage {
	search: SearchFunction;

	// Reactions arrive as their own TAGMSGs long after the message they point at,
	// so they are kept beside the messages rather than merged into the stored
	// blob, which would mean re-reading and rewriting a row per reaction.
	// With requireMessage, nothing is stored unless the message itself is. Resolves
	// to whether a row was added.
	addReaction(
		network: Network,
		channel: Channel,
		reaction: Reaction,
		requireMessage?: boolean
	): Promise<boolean>;

	removeReaction(
		network: Network,
		channel: Channel,
		target: string,
		nick: string,
		reaction: string
	): Promise<void>;

	// Reactions for a set of messages, keyed by the msgid they belong to.
	getReactions(
		network: Network,
		channel: Channel,
		msgids: string[]
	): Promise<Map<string, Reaction[]>>;

	// Bulk deletion for the retention policy. Returns the number of rows removed
	// so the caller can tell "hit the limit, run again immediately" from "caught
	// up, sleep". sqlite satisfies this synchronously; the union keeps it from
	// having to fake a promise, and awaiting a plain number is harmless.
	deleteMessages(req: DeletionRequest): Promise<number> | number;

	// Fetch a window of messages centred on a specific message, so the client can
	// jump from a search hit or a mention straight into its surrounding context.
	getMessagesAround(
		network: Network,
		channel: Channel,
		anchor: MessageAnchor,
		before: number,
		after: number,
		nextID: () => number
	): Promise<Message[]>;
}
