import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import join from "../../../server/plugins/irc-events/join";
import kick from "../../../server/plugins/irc-events/kick";
import invite from "../../../server/plugins/irc-events/invite";
import nick from "../../../server/plugins/irc-events/nick";
import mode from "../../../server/plugins/irc-events/mode";
import topic from "../../../server/plugins/irc-events/topic";
import tagmsg from "../../../server/plugins/irc-events/tagmsg";
import cap from "../../../server/plugins/irc-events/cap";
import welcome from "../../../server/plugins/irc-events/welcome";
import modeInput from "../../../server/plugins/inputs/mode";
import Chan from "../../../server/models/chan";
import {ChanType} from "../../../shared/types/chan";

// irc-framework leaves a field undefined when the server omits its parameter
describe("IRC events with missing parameters", function () {
	let irc: any;
	let network: ReturnType<typeof util.createNetwork>;
	let client: any;

	beforeEach(function () {
		client = util.createClient();
		irc = Object.assign(new EventEmitter(), {user: {nick: "me"}});
		network = util.createNetwork();

		for (const plugin of [join, kick, invite, nick, mode, topic, tagmsg]) {
			plugin.call(client, irc, network as any);
		}
	});

	const lines: [string, Record<string, any>][] = [
		["join", {nick: "x"}],
		["kick", {nick: "x", channel: "#test-channel"}],
		["kick", {nick: "x"}],
		["invite", {nick: "x", channel: "#test-channel"}],
		["mode", {nick: "x", modes: []}],
		["channel info", {modes: [], raw_modes: "", raw_params: []}],
		["topic", {nick: "x"}],
		["topicsetby", {nick: "x"}],
		["tagmsg", {nick: "x", tags: {}}],
	];

	for (const [event, data] of lines) {
		it(`should ignore ${event} ${JSON.stringify(data)}`, function () {
			expect(() => {
				irc.emit(event, {time: Date.now(), ...data});
			}).to.not.throw();
			expect(network.channels).to.have.lengthOf(2);
		});
	}

	it("should apply a channel MODE after a PREFIX token without a value", function () {
		Object.assign(irc, {network: {options: {PREFIX: true}, cap: {isEnabled: () => false}}});
		(network as any).irc = irc;

		network.channels[1].pushMessage = () => {};

		client.save = () => {};

		expect(() => {
			irc.emit("mode", {
				nick: "op",
				target: "#test-channel",
				modes: [{mode: "+k", param: "secret"}],
				raw_modes: "+k",
				raw_params: ["secret"],
				time: Date.now(),
			});
		}).to.not.throw();
		expect(network.channels[1].key).to.equal("secret");
	});

	it("should not open a window for someone else joining an unknown channel", function () {
		irc.emit("join", {nick: "x", channel: "#elsewhere", time: Date.now()});
		expect(network.channels).to.have.lengthOf(2);
	});

	it("should not rename anything on NICK without a new nick", function () {
		network.setNick("me");
		irc.emit("nick", {nick: "me"});
		expect(network.nick).to.equal("me");
	});

	it("should keep the nick and not save on a welcome without a nick", function () {
		let saved = false;
		client.save = () => (saved = true);
		welcome.call(client, irc, network as any);
		network.setNick("me");
		irc.emit("registered", {});
		expect(network.nick).to.equal("me");
		expect(saved).to.be.false;
	});
});

describe("STS policy from a plaintext connection", function () {
	for (const port of ["99999999", "-1", "0", "65536"]) {
		it(`should ignore port=${port}`, function () {
			const client = util.createClient();
			const network = util.createNetwork();
			network.port = 6667;
			let reconnected = false;

			const irc = Object.assign(new EventEmitter(), {
				connection: {transport: {socket: {}}, end() {}},
				options: {},
				connect() {
					reconnected = true;
				},
			});

			cap.call(client as any, irc as any, network as any);
			irc.emit("cap ls", {capabilities: {sts: `port=${port}`}});

			expect(network.port).to.equal(6667);
			expect(network.tls).to.be.false;
			expect(reconnected).to.be.false;
		});
	}
});

describe("/op family with a negative MODES", function () {
	it("should send one MODE line instead of looping", function () {
		const sent: string[][] = [];
		const chan = new Chan({name: "#chan", type: ChanType.CHANNEL});
		const irc = {
			network: {supports: () => "-1"},
			raw(...args: string[]) {
				sent.push(args);

				if (sent.length > 10) {
					throw new Error("MODE loop did not terminate");
				}
			},
		};

		modeInput.input.call({} as any, {irc} as any, chan, "voice", ["alice", "bob"]);

		expect(sent).to.deep.equal([["MODE", "#chan", "+vv", "alice", "bob"]]);
	});
});
