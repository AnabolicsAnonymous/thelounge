import {SharedMsg} from "./msg";

// Where to resume a search from. Keyset rather than OFFSET: the store walks the
// (user, network, channel, time) index backwards and stops as soon as it has a
// page, so paging back through a long history costs the same as the first page.
// `id` is the storage row id (SharedMsg.dbId) and breaks ties within a
// millisecond, which matters because imported history collides heavily there.
export type SearchCursor = {
	time: number;
	id: number;
};

export type SearchQuery = {
	searchTerm: string;
	networkUuid: string;
	channelName: string;
	// Seed for the per-session display ids handed to the resulting messages. It
	// is no longer a SQL OFFSET; `before` does the paging.
	offset: number;
	before?: SearchCursor;
};

export type SearchResponse = SearchQuery & {
	results: SharedMsg[];
	// How many rows the store actually returned, before the client reverses and
	// merges them. The client cannot infer "there is more" from the accumulated
	// length, because a zero-row page leaves that length unchanged.
	pageSize: number;
	// Set when the store gave up rather than finished — currently a statement
	// timeout. The results are then a partial answer, not an empty one.
	partial?: boolean;
};

// Which message a context window is centred on. `dbId` is the storage row id and
// works for every stored message; `msgid` is the IRCv3 id and is NULL for
// anything imported or predating the column, so it is only usable as a fallback.
export type MessageContextRequest = {
	target: number;
	dbId?: number;
	msgid?: string;
	before?: number;
	after?: number;
	// Echoed back untouched. Two jumps in the same channel are otherwise
	// indistinguishable, and a slow first response would overwrite a fast second.
	requestId: number;
};

// A window of messages centred on the anchor, oldest first.
export type MessageContextResponse = {
	chan: number;
	requestId: number;
	// null when the anchor could not be resolved — the row was pruned, or the
	// msgid was never stored. The client renders an empty state rather than
	// hanging on a spinner, which is what silence used to produce.
	anchorDbId: number | null;
	anchorMsgid?: string;
	messages: SharedMsg[];
};
