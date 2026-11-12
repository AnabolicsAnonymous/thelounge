import {IrcEventHandler} from "../../client";
import Helper from "../../helper";
import log from "../../log";
import {ChanType} from "../../../shared/types/chan";
import {VALID_TYPING_STATUSES, TypingStatus} from "../../../shared/types/typing";
import {
	REACTION_TAG,
	UNREACTION_TAG,
	isValidReaction,
	isValidReactionTarget,
} from "../../../shared/types/reaction";

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("tagmsg", function (data) {
		// Our own reactions have to come back through here so they render like
		// everyone else's; only typing is uninteresting when it is our own.
		const isSelf = data.nick === irc.user.nick;

		const shouldIgnore = network.ignoreList.some(function (entry) {
			return Helper.compareHostmask(entry, data);
		});

		if (shouldIgnore) {
			return;
		}

		let target = data.target;

		if (typeof target !== "string") {
			return;
		}

		if (target.toLowerCase() === irc.user.nick.toLowerCase()) {
			target = data.nick;
		}

		const chan = network.getChannel(target);

		if (!chan) {
			return;
		}

		if (chan.type !== ChanType.CHANNEL && chan.type !== ChanType.QUERY) {
			return;
		}

		// https://ircv3.net/specs/client-tags/typing
		const typing = data.tags["+typing"];

		if (!isSelf && typing && VALID_TYPING_STATUSES.has(typing as TypingStatus)) {
			client.emit("typing", {
				network: network.uuid,
				chan: chan.id,
				nick: data.nick,
				status: typing as TypingStatus,
			});
		}

		// https://ircv3.net/specs/client-tags/react
		//
		// Which spelling arrives is chosen by the *sending* client, not by our own
		// ISUPPORT detection, so every spelling has to be accepted regardless of
		// what this network advertises. That reasoning was already applied to the
		// reply tag (and matches how message.ts reads it); react is a draft tag for
		// exactly the same reason, so it gets the same treatment. Only inbound
		// reactions depend on this: our own are applied optimistically in the
		// browser and recorded by the "reaction:send" handler without ever being
		// parsed here, so a spelling this misses is lost for other people only.
		const added = data.tags[REACTION_TAG] ?? data.tags["+react"];
		const removed = data.tags[UNREACTION_TAG] ?? data.tags["+unreact"];

		// The spec forbids both on one message; treat that as malformed.
		const reaction = added && removed ? undefined : added ?? removed;

		if (!isValidReaction(reaction)) {
			return;
		}

		// +reply is mandatory: without it there is no way to know which message a
		// reaction belongs to, so an unaccompanied react tag is dropped.
		const reactedTo = data.tags["+reply"] ?? data.tags["+draft/reply"];

		// The target is remote input that ends up as a storage key, so it is
		// bounded. Checked only once this is known to be a reaction, so the log
		// below is not drowned out by the +typing TAGMSGs that arrive per keystroke
		// and legitimately carry no reply tag. This drop used to be silent, which
		// is why a rejected target looked identical to reactions never arriving.
		if (!isValidReactionTarget(reactedTo)) {
			log.debug(
				`Dropped a reaction from ${data.nick}: unusable +reply target ` +
					`(${JSON.stringify(reactedTo)})`
			);
			return;
		}

		// Reactions to messages that are not loaded, or past the per-message
		// limit, are dropped so a peer cannot grow the store without bound.
		if (!chan.applyReaction(reactedTo, data.nick, reaction, Boolean(removed))) {
			return;
		}

		client.emit("reaction", {
			network: network.uuid,
			chan: chan.id,
			target: reactedTo,
			nick: data.nick,
			reaction,
			removed: Boolean(removed),
			time: Date.now(),
		});

		if (removed) {
			client.messageProvider
				?.removeReaction(network, chan, reactedTo, data.nick, reaction)
				.catch((e: any) => log.error(String(e)));
		} else {
			client.messageProvider
				?.addReaction(network, chan, {
					target: reactedTo,
					reaction,
					nick: data.nick,
					time: Date.now(),
				})
				.catch((e: any) => log.error(String(e)));
		}
	});
};
