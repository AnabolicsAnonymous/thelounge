import {SharedChan} from "./chan";

export type SharedPrefixObject = {
	symbol: string;
	mode: string;
};

export type SharedNetworkChan = SharedChan & {
	totalMessages: number;
};

export type SharedPrefix = {
	prefix: SharedPrefixObject[];
	modeToSymbol: {[mode: string]: string};
	symbols: string[];
};

export type SharedServerOptions = {
	CHANTYPES: string[];
	PREFIX: SharedPrefix;
	NETWORK: string;
	supportsReply: boolean;
	// Whether the network relays the client-only tags reactions ride on. The
	// client hides the reaction affordances when it does not; inbound reactions
	// are still accepted either way, since the sending client picks the tag.
	supportsReact: boolean;
	MONITOR: number | null;
	// Server keeps channel history the client can page back through (draft/chathistory)
	chathistory: boolean;
	// Messages can be deleted (draft/message-redaction)
	redaction: boolean;
	// Network icon from the server's preview storage, "" when none
	icon?: string;
};

export type SharedNetworkStatus = {
	connected: boolean;
	secure: boolean;
};

export type SharedNetwork = {
	uuid: string;
	name: string;
	nick: string;
	serverOptions: SharedServerOptions;
	status: SharedNetworkStatus;
	channels: SharedNetworkChan[];
};
