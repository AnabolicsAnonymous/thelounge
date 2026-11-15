import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import registerInput from "../../../server/plugins/inputs/register";
import sasl from "../../../server/plugins/irc-events/sasl";
import Msg from "../../../server/models/msg";
import {MessageType} from "../../../shared/types/msg";

function setup(caps = ["draft/account-registration"]) {
	const sent: string[][] = [];
	const irc = Object.assign(new EventEmitter(), {
		user: {nick: "me"},
		network: {cap: {isEnabled: (cap: string) => caps.includes(cap)}},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	(network as any).irc = irc;
	const lobby = network.getLobby();
	const pushed: Msg[] = [];

	lobby.pushMessage = (_c: any, msg: Msg) => {
		pushed.push(msg);
	};

	const client = {};
	sasl.call(client as any, irc as any, network as any);
	const run = (cmd: string, args: string[]) =>
		registerInput.input.call(client as any, network as any, network.channels[1], cmd, args);
	return {irc, run, sent, pushed};
}

describe("draft/account-registration", function () {
	it("/register sends REGISTER for the current nick", function () {
		const {run, sent} = setup();
		run("register", ["hunter2"]);
		run("register", ["me@example.com", "hunter2"]);
		run("verify", ["me", "123456"]);
		expect(sent).to.deep.equal([
			["REGISTER", "*", "*", "hunter2"],
			["REGISTER", "*", "me@example.com", "hunter2"],
			["VERIFY", "me", "123456"],
		]);
	});

	it("refuses bad usage and servers without the cap", function () {
		for (const [caps, cmd, args] of [
			[[], "register", ["pw"]],
			[["draft/account-registration"], "register", []],
			[["draft/account-registration"], "register", ["a", "b", "c"]],
			[["draft/account-registration"], "verify", ["only-one"]],
		] as const) {
			const {run, sent, pushed} = setup([...caps]);
			run(cmd, [...args]);
			expect(sent).to.be.empty;
			expect(pushed[0].type).to.equal(MessageType.ERROR);
		}
	});

	it("shows the server's answer", function () {
		const {irc, pushed} = setup();
		irc.emit("unknown command", {
			command: "REGISTER",
			params: ["VERIFICATION_REQUIRED", "me", "Check your email"],
		});
		irc.emit("unknown command", {command: "VERIFY", params: ["SUCCESS", "me", "Done"]});
		irc.emit("unknown command", {command: "REGISTER", params: []});
		irc.emit("unknown command", {command: "REGISTER", params: ["SUCCESS"]});
		expect(pushed.map((m) => m.text)).to.deep.equal([
			"Account me needs verifying: use /verify me <code>: Check your email",
			"Account me verified: Done",
		]);
	});
});
