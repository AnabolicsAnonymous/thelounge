import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import sasl from "../../../server/plugins/irc-events/sasl";

function setup(offered = "PLAIN,SCRAM-SHA-256", mechanism?: string) {
	const sent: string[][] = [];
	const irc = Object.assign(new EventEmitter(), {
		options: {sasl_mechanism: mechanism},
		connection: {registered: Date.now()},
		network: {cap: {available: new Map([["sasl", offered]])}},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	network.sasl = "plain";
	const client = {emit() {}};
	sasl.call(client as any, irc as any, network as any);
	return {irc, network, sent};
}

describe("SASL while connected", function () {
	it("logs in when services advertise sasl again", function () {
		const {irc, sent} = setup();
		irc.emit("cap ack", {capabilities: {sasl: ""}});
		expect(sent).to.deep.equal([["AUTHENTICATE", "PLAIN"]]);
	});

	it("uses the configured mechanism only when it is offered", function () {
		const scram = setup("PLAIN,SCRAM-SHA-256", "SCRAM-SHA-256");
		scram.irc.emit("cap ack", {capabilities: {sasl: ""}});
		expect(scram.sent).to.deep.equal([["AUTHENTICATE", "SCRAM-SHA-256"]]);

		const missing = setup("EXTERNAL");
		missing.irc.emit("cap ack", {capabilities: {sasl: ""}});
		expect(missing.sent).to.be.empty;
	});

	it("does nothing when logged in, unregistered, unconfigured or malformed", function () {
		const {irc, network, sent} = setup();
		irc.emit("loggedin", {account: "me"});
		irc.emit("cap ack", {capabilities: {sasl: ""}});

		irc.emit("loggedout");
		irc.connection.registered = 0;
		irc.emit("cap ack", {capabilities: {sasl: ""}});

		irc.connection.registered = Date.now();
		network.sasl = "";
		irc.emit("cap ack", {capabilities: {sasl: ""}});

		network.sasl = "plain";
		expect(() => {
			irc.emit("cap ack", {});
			irc.emit("cap ack", null);
			irc.emit("cap ack", {capabilities: {"echo-message": ""}});
		}).to.not.throw();
		expect(sent).to.be.empty;
	});
});
