import {MessageType, UserInMessage} from "./msg";

export type SharedMention = {
	chanId: number;
	msgId: number;
	type: MessageType;
	time: Date;
	text: string;
	from: UserInMessage;
	// Anchor for "jump to this mention". msgId is only a per-session display id,
	// so it is useless once the message has scrolled out of memory. The storage
	// row id is not available here either — index() never reads back the inserted
	// id — which leaves the IRCv3 msgid as the only durable handle, and it is
	// absent on servers that do not send the tag.
	msgid?: string;
};
