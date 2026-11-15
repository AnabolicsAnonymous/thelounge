import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import redact from "../../../server/plugins/irc-events/redact";
import redactInput from "../../../server/plugins/inputs/redact";
import Msg from "../../../server/models/msg";
import Chan from "../../../server/models/chan";
import {MessageType} from "../../../shared/types/msg";
import {ChanType} from "../../../shared/types/chan";

function setup(caps = ["draft/message-redaction"]) {
	const sent: string[][] = [];
	const emitted: [string, any][] = [];
	const stored: string[] = [];
	const irc = Object.assign(new EventEmitter(), {
		user: {nick: "me"},
		network: {cap: {isEnabled: (cap: string) => caps.includes(cap)}},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	(network as any).irc = irc;
	network.channels.push(new Chan({name: "peer", type: ChanType.QUERY}));
	const client = {
		emit: (event: string, data: any) => emitted.push([event, data]),
		messageStorage: [
			{
				redactMessage: (_n: any, chan: Chan, msgid: string) =>
					stored.push(`${chan.name} ${msgid}`) && Promise.resolve(),
			},
			{}, // a store without redaction support
		],
	};
	redact.call(client as any, irc as any, network as any);
	const chan = network.channels[1];
	chan.messages.push(
		new Msg({
			type: MessageType.MESSAGE,
			msgid: "m1",
			text: "secret",
			previews: [{link: "x"} as any],
		})
	);
	network.channels[2].messages.push(
		new Msg({type: MessageType.MESSAGE, msgid: "q1", text: "dm"})
	);
	return {irc, network, client, chan, sent, emitted, stored};
}

describe("draft/message-redaction", function () {
	it("blanks a redacted channel message everywhere", function () {
		const {irc, chan, emitted, stored} = setup();
		irc.emit("unknown command", {
			command: "REDACT",
			nick: "op",
			params: ["#test-channel", "m1", "spam"],
		});
		expect(chan.messages[0]).to.include({text: "", redacted: true});
		expect(chan.messages[0].previews).to.be.empty;
		expect(emitted).to.deep.equal([["msg:redacted", {chan: chan.id, msgid: "m1"}]]);
		expect(stored).to.deep.equal(["#test-channel m1"]);
	});

	it("finds a private message under the sender's window", function () {
		const {irc, network} = setup();
		irc.emit("unknown command", {command: "REDACT", nick: "peer", params: ["me", "q1"]});
		expect((network.channels[2].messages[0] as any).redacted).to.equal(true);
	});

	for (const params of [
		[],
		["#test-channel"],
		["#test-channel", ""],
		["#nope", "m1"],
		["#test-channel", "x".repeat(300)],
	]) {
		it(`ignores REDACT ${JSON.stringify(params).slice(0, 40)}`, function () {
			const {irc, chan, emitted} = setup();
			expect(() =>
				irc.emit("unknown command", {command: "REDACT", nick: "x", params})
			).to.not.throw();
			expect(chan.messages[0].text).to.equal("secret");
			expect(emitted).to.be.empty;
		});
	}

	it("/redact sends REDACT for the current window", function () {
		const {network, client, chan, sent} = setup();
		redactInput.input.call(client as any, network as any, chan, "redact", [
			"m1",
			"typo",
			"here",
		]);
		redactInput.input.call(client as any, network as any, chan, "redact", ["m1"]);
		expect(sent).to.deep.equal([
			["REDACT", "#test-channel", "m1", "typo here"],
			["REDACT", "#test-channel", "m1"],
		]);
	});

	it("/redact refuses without the cap or a msgid", function () {
		for (const [caps, args] of [
			[[], ["m1"]],
			[["draft/message-redaction"], []],
		] as const) {
			const {network, client, chan, sent} = setup([...caps]);
			const pushed: Msg[] = [];

			chan.pushMessage = (_c: any, msg: Msg) => {
				pushed.push(msg);
			};

			redactInput.input.call(client as any, network as any, chan, "redact", [...args]);
			expect(sent).to.be.empty;
			expect(pushed[0].type).to.equal(MessageType.ERROR);
		}
	});
});
