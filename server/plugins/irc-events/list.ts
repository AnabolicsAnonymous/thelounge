import {IrcEventHandler} from "../../client";

import Chan from "../../models/chan";
import {ChanType, SpecialChanType} from "../../../shared/types/chan";

export default <IrcEventHandler>function (irc, network) {
	const client = this;
	const MAX_CHANS = 500;
	let loaded = 0;

	const busiest = (channels: Chan[]) =>
		channels.sort((a, b) => b.num_users! - a.num_users!).slice(0, MAX_CHANS);

	irc.on("channel list start", function () {
		network.chanCache = [];
		loaded = 0;

		updateListStatus({
			text: "Loading channel list, this can take a moment...",
		});
	});

	irc.on("channel list", function (channels) {
		Array.prototype.push.apply(network.chanCache, channels);
		loaded += channels.length;

		// Trim as the list arrives; a server that never ends it would otherwise grow this forever
		if (network.chanCache.length > MAX_CHANS * 2) {
			network.chanCache = busiest(network.chanCache);
		}

		updateListStatus({
			text: `Loaded ${loaded} channels...`,
		});
	});

	irc.on("channel list end", function () {
		updateListStatus(busiest(network.chanCache));

		network.chanCache = [];
		loaded = 0;
	});

	function updateListStatus(
		msg:
			| {
					text: string;
			  }
			| Chan[]
	) {
		let chan = network.getChannel("Channel List");

		if (typeof chan === "undefined") {
			chan = client.createChannel({
				type: ChanType.SPECIAL,
				special: SpecialChanType.CHANNELLIST,
				name: "Channel List",
				data: msg,
			});

			client.emit("join", {
				network: network.uuid,
				chan: chan.getFilteredClone(true),
				shouldOpen: false,
				index: network.addChannel(chan),
			});
		} else {
			chan.data = msg;

			client.emit("msg:special", {
				chan: chan.id,
				data: msg,
			});
		}
	}
};
