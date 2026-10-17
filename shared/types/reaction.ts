// https://ircv3.net/specs/client-tags/react
//
// A reaction is a TAGMSG carrying +draft/react (or +draft/unreact to take one
// back) alongside a mandatory +reply naming the message being reacted to. The
// spec places no restriction on the value, so it is capped here rather than
// trusted.
export const REACTION_TAG = "+draft/react";
export const UNREACTION_TAG = "+draft/unreact";

// Long enough for any emoji sequence (including ZWJ families and flags) or a
// short text reaction like "lol", short enough that nobody can paste a wall.
export const MAX_REACTION_LENGTH = 32;

// +reply carries a msgid, and msgids are short: 22 characters for UnrealIRCd,
// and IRCv3 recommends no more than 64. The tag itself is client-only, which
// means servers relay it between clients untouched, so the value is entirely
// attacker-controlled and can be the better part of the 4k client-tag budget.
// Storage keys on it, so an unbounded value is an unbounded row.
// Matched to `reactions.target VARCHAR(128)` in the mariadb schema rather than
// to the 64 IRCv3 recommends: the bound exists to stop storage truncating a
// msgid into one that names nothing, so accepting anything storage would take
// and rejecting everything it would not is the property that matters. Both
// directions use it — an inbound bound tighter than the outbound one silently
// drops other people's reactions while your own keep working.
export const MAX_MSGID_LENGTH = 128;

export type Reaction = {
	// msgid of the message being reacted to
	target: string;
	reaction: string;
	nick: string;
	// milliseconds; reactions are shown in the order they were first added
	time: number;
};

// The target of a reaction. Rejected rather than truncated: a truncated msgid
// silently stops naming the message it points at, which is worse than dropping
// the reaction outright. irc-framework un-escapes \r and \n while decoding tag
// values, so real control characters can reach here and are excluded too.
export function isValidReactionTarget(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_MSGID_LENGTH &&
		// Control characters and spaces are forbidden in a msgid by the spec.
		!/[\u0000-\u001f\u007f ]/.test(value)
	);
}

export function isValidReaction(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_REACTION_LENGTH &&
		// Control characters would let a reaction forge message formatting.
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}
