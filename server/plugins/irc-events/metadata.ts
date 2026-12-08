import type {IrcEventHandler} from "../../client";
import {storeRemoteImage} from "./link";
import {ChanState, ChanType} from "../../../shared/types/chan";

// https://ircv3.net/specs/extensions/metadata
// Only keys the interface shows are subscribed to and kept.
export const METADATA_KEYS = ["display-name", "status", "bot", "homepage", "avatar"];
const MAX_VALUE_LENGTH = 512;
// Stored avatars are never released while the network is up
const MAX_AVATARS = 200;

export default <IrcEventHandler>function (irc, network) {
	const client = this;
	// Remote avatar URL -> stored copy ("" while loading or when unusable)
	const avatars = new Map<string, string>();
	// Latest avatar URL per nick, so a slow fetch never overwrites a newer one
	const wanted = new Map<string, string>();
	let synced = false;

	function subscribe() {
		const value = String(irc.network.cap.available.get("draft/metadata-2") ?? "");
		const maxSubs = parseInt(/(?:^|,)max-subs=(\d+)/.exec(value)?.[1] ?? "", 10);
		const keys = METADATA_KEYS.slice(0, maxSubs >= 0 ? maxSubs : undefined);

		if (irc.network.cap.isEnabled("draft/metadata-2") && keys.length > 0) {
			irc.raw("METADATA", "*", "SUB", ...keys);
		}
	}

	function set(nick: string, key: string, value: string | undefined) {
		for (const chan of network.channels) {
			const user = chan.findUser(nick);

			if (!user || user.metadata?.[key] === value) {
				continue;
			}

			const metadata = {...user.metadata};

			if (value === undefined) {
				delete metadata[key];
			} else {
				metadata[key] = value;
			}

			user.metadata = metadata;
			user.isBot ||= key === "bot" && value !== undefined;
			client.emit("users", {chan: chan.id});
		}
	}

	function setAvatar(nick: string, url: string | undefined) {
		const lower = nick.toLowerCase();

		if (url === undefined) {
			wanted.delete(lower);
			return set(nick, "avatar", undefined);
		}

		// Avatars are shown in user lists only, so nobody else's is kept
		if (!network.channels.some((chan) => chan.findUser(nick))) {
			return;
		}

		const stored = avatars.get(url);

		if (stored !== undefined) {
			wanted.set(lower, url);
			return set(nick, "avatar", stored || undefined);
		}

		if (avatars.size >= MAX_AVATARS) {
			return;
		}

		wanted.set(lower, url);
		avatars.set(url, "");
		storeRemoteImage(url)
			.then((uri) => {
				avatars.set(url, uri ?? "");

				if (uri && wanted.get(lower) === url) {
					set(nick, "avatar", uri);
				}
			})
			.catch(() => {
				// Unreachable or refused by the address checks: no avatar
			});
	}

	function apply(nick: unknown, key: unknown, value: unknown) {
		if (
			typeof nick !== "string" ||
			typeof key !== "string" ||
			!METADATA_KEYS.includes(key) ||
			(value !== undefined && (typeof value !== "string" || value.length > MAX_VALUE_LENGTH))
		) {
			return;
		}

		if (key === "avatar") {
			return setAvatar(nick, value || undefined);
		}

		set(nick, key, value || undefined);
	}

	irc.on("registered", subscribe);

	// cap-notify can add the capability while connected
	irc.on("cap ack", (data) => {
		if (
			irc.connection?.registered &&
			data?.capabilities &&
			"draft/metadata-2" in data.capabilities
		) {
			subscribe();
		}
	});

	irc.on("unknown command", (command) => {
		const params = command.params;

		switch (command.command) {
			// RPL_METADATASUBOK: channels joined before subscribing (a bouncer or
			// always-on session) got no values on join, so ask for them
			case "770": {
				if (synced) {
					return;
				}

				synced = true;
				let delay = 0;

				for (const chan of network.channels) {
					if (chan.type === ChanType.CHANNEL && chan.state === ChanState.JOINED) {
						setTimeout(() => irc.raw("METADATA", chan.name, "SYNC"), (delay += 500));
					}
				}

				return;
			}

			// METADATA <target> <key> <visibility> [:<value>]; no value clears it
			case "METADATA":
				return apply(params[0], params[1], params[3]);
			// RPL_KEYVALUE <client> <target> <key> <visibility> :<value>
			case "761":
				return apply(params[1], params[2], params[4] ?? "");
			// RPL_KEYNOTSET <client> <target> <key>
			case "766":
				return apply(params[1], params[2], undefined);
		}
	});

	irc.on("socket close", () => {
		wanted.clear();
		synced = false;
	});
};
