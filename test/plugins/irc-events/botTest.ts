import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import message from "../../../server/plugins/irc-events/message";
import User from "../../../server/models/user";

describe("bot mode tag", function () {
	it("marks the sender as a bot once and refreshes the user list", function () {
		const irc = Object.assign(new EventEmitter(), {user: {nick: "me"}});
		const network = util.createNetwork();
		const chan = network.channels[1];
		const events: string[] = [];
		const client = {
			idMsg: 1,
			attachedClients: {},
			messageStorage: [],
			mentions: [],
			emit: (event: string) => events.push(event),
			manager: {webPush: {push() {}}},
		};

		chan.setUser(new User({nick: "robot"}));
		message.call(client as any, irc as any, network as any);

		const line = {nick: "robot", target: "#test-channel", message: "beep", tags: {bot: ""}};
		irc.emit("privmsg", line);
		irc.emit("privmsg", line);

		expect(chan.findUser("robot")!.isBot).to.equal(true);
		expect(events.filter((e) => e === "users")).to.have.lengthOf(1);
	});
});
