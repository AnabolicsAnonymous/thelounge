import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import chghost from "../../../server/plugins/irc-events/chghost";
import User from "../../../server/models/user";
import Msg from "../../../server/models/msg";
import {MessageType} from "../../../shared/types/msg";

function setup() {
	const irc = Object.assign(new EventEmitter(), {user: {nick: "me"}});
	const network = util.createNetwork();
	const chan = network.channels[1];
	const pushed: Msg[] = [];

	chan.setUser(new User({nick: "peer"}));

	chan.pushMessage = (_c: any, msg: Msg) => {
		pushed.push(msg);
	};

	chghost.call({} as any, irc as any, network as any);
	return {irc, pushed};
}

describe("chghost and setname", function () {
	it("shows a host change", function () {
		const {irc, pushed} = setup();
		irc.emit("user updated", {
			nick: "peer",
			ident: "u",
			hostname: "old",
			new_ident: "u",
			new_hostname: "new",
		});
		expect(pushed).to.have.lengthOf(1);
		expect(pushed[0]).to.include({type: MessageType.CHGHOST, new_host: "new", new_ident: ""});
	});

	it("does not show SETNAME or a CHGHOST without parameters as a host change", function () {
		const {irc, pushed} = setup();
		irc.emit("user updated", {nick: "peer", ident: "u", hostname: "h", new_gecos: "Real"});
		irc.emit("user updated", {nick: "peer", ident: "u", hostname: "h"});
		expect(pushed).to.be.empty;
	});
});
