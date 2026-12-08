import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import message from "../../../server/plugins/irc-events/message";
import Chan from "../../../server/models/chan";
import User from "../../../server/models/user";

function setup() {
	const irc = Object.assign(new EventEmitter(), {user: {nick: "me"}});
	const network = util.createNetwork();
	const chan = network.channels[1];
	chan.id = 1;
	// window id -> texts shown there
	const shown = new Map<number, string[]>();
	const client = {
		idMsg: 1,
		attachedClients: {},
		messageStorage: [],
		mentions: [],
		emit(event: string, data: any) {
			if (event === "msg") {
				shown.set(data.chan, [...(shown.get(data.chan) ?? []), data.msg.text]);
			}
		},
		save() {},
		createChannel: (attr: any) => new Chan({...attr, id: 2}),
		manager: {webPush: {push() {}}},
	};

	message.call(client as any, irc as any, network as any);

	const whisper = (nick: string) =>
		irc.emit("privmsg", {
			nick,
			target: "me",
			message: "ship it",
			tags: {"+channel-context": "#test-channel"},
		});

	return {network, chan, whisper, shown};
}

describe("+channel-context", function () {
	it("shows a private message in the channel when the sender is in it", function () {
		const {network, chan, whisper, shown} = setup();
		chan.setUser(new User({nick: "me"}));
		chan.setUser(new User({nick: "friend"}));

		whisper("friend");

		expect(shown.get(chan.id)).to.deep.equal(["ship it"]);
		expect(network.getChannel("friend")).to.be.undefined;
	});

	it("keeps it a private message when the sender is not in the channel", function () {
		const {network, chan, whisper, shown} = setup();
		chan.setUser(new User({nick: "me"}));

		whisper("stranger");

		expect(shown.has(chan.id)).to.be.false;
		expect(shown.get(network.getChannel("stranger")!.id)).to.deep.equal(["ship it"]);
	});
});
