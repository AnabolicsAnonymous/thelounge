import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import names from "../../../server/plugins/irc-events/names";
import User from "../../../server/models/user";

function setup() {
	const irc = new EventEmitter();
	const network = util.createNetwork();
	const emitted: string[] = [];
	const client = {emit: (event: string) => emitted.push(event)};
	names.call(client as any, irc as any, network as any);
	const chan = network.channels[1];
	chan.setUser(new User({nick: "peer"}));
	return {irc, chan, emitted};
}

describe("account names", function () {
	it("keeps the account from WHOX and account-notify", function () {
		const {irc, chan, emitted} = setup();
		const peer = chan.findUser("peer")!;

		irc.emit("wholist", {target: "#test-channel", users: [{nick: "peer", account: "acct"}]});
		expect(peer.account).to.equal("acct");
		expect(peer.toJSON().account).to.equal("acct");

		irc.emit("account", {nick: "peer", account: false});
		expect(peer.account).to.equal("");

		irc.emit("account", {nick: "peer", account: "other"});
		expect(peer.account).to.equal("other");
		expect(emitted).to.deep.equal(["users", "users", "users"]);
	});

	it("ignores malformed account data", function () {
		const {irc, chan} = setup();
		expect(() => {
			irc.emit("account", {});
			irc.emit("account", {nick: 42, account: "x"});
			irc.emit("wholist", {target: "#test-channel", users: [{nick: "peer", account: 7}]});
		}).to.not.throw();
		expect(chan.findUser("peer")!.account).to.equal("");
	});
});
