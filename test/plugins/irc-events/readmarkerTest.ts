import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import readmarker, {markRead} from "../../../server/plugins/irc-events/readmarker";
import unhandled from "../../../server/plugins/irc-events/unhandled";
import Msg from "../../../server/models/msg";
import {MessageType} from "../../../shared/types/msg";

function setup(caps = ["draft/read-marker"]) {
	const sent: string[][] = [];
	const emitted: [string, any][] = [];
	const irc = Object.assign(new EventEmitter(), {
		user: {nick: "me"},
		connected: true,
		network: {cap: {isEnabled: (cap: string) => caps.includes(cap)}},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	(network as any).irc = irc;
	const client = {emit: (event: string, data: any) => emitted.push([event, data])};
	readmarker.call(client as any, irc as any, network as any);
	unhandled.call(client as any, irc as any, network as any);
	const chan = network.channels[1];
	chan.messages.push(
		new Msg({id: 7, type: MessageType.MESSAGE, time: new Date("2026-01-01T00:00:01.000Z")})
	);
	return {irc, network, chan, sent, emitted};
}

describe("draft/read-marker", function () {
	it("sends the newest server timestamp once", function () {
		const {network, chan, sent} = setup();
		markRead(network, chan);
		markRead(network, chan);
		expect(sent).to.deep.equal([
			["MARKREAD", "#test-channel", "timestamp=2026-01-01T00:00:01.000Z"],
		]);
	});

	it("sends nothing without the cap", function () {
		const {network, chan, sent} = setup([]);
		markRead(network, chan);
		expect(sent).to.be.empty;
	});

	it("clears the unread badge when read elsewhere", function () {
		const {irc, chan, emitted, network, sent} = setup();
		chan.unread = 3;
		irc.emit("unknown command", {
			command: "MARKREAD",
			params: ["#test-channel", "timestamp=2026-01-01T00:00:01.000Z"],
		});
		expect(chan.unread).to.equal(0);
		expect(chan.firstUnread).to.equal(7);
		expect(emitted).to.deep.equal([
			["channel:read", {chan: chan.id, unread: 0, highlight: 0, firstUnread: 7}],
		]);

		// The server already knows; do not echo it back
		markRead(network, chan);
		expect(sent).to.be.empty;
	});

	it("recounts from the read position when read partway", function () {
		const {irc, chan, emitted} = setup();
		const at = (s: number) => new Date(`2026-01-01T00:00:0${s}.000Z`);
		chan.messages.push(
			new Msg({id: 8, type: MessageType.MESSAGE, time: at(2), highlight: true}),
			new Msg({id: 9, type: MessageType.JOIN, time: at(3)}),
			new Msg({id: 10, type: MessageType.MESSAGE, time: at(4)}),
			new Msg({id: 11, type: MessageType.MESSAGE, time: at(5), highlight: true})
		);
		chan.unread = 4;
		chan.highlight = 2;
		irc.emit("unknown command", {
			command: "MARKREAD",
			params: ["#test-channel", "timestamp=2026-01-01T00:00:03.000Z"],
		});
		expect([chan.unread, chan.highlight, chan.firstUnread]).to.deep.equal([2, 1, 9]);
		expect(emitted[0][1]).to.deep.equal({
			chan: chan.id,
			unread: 2,
			highlight: 1,
			firstUnread: 9,
		});

		// An older position never raises the count again
		irc.emit("unknown command", {
			command: "MARKREAD",
			params: ["#test-channel", "timestamp=2026-01-01T00:00:01.000Z"],
		});
		expect([chan.unread, chan.highlight, chan.firstUnread]).to.deep.equal([2, 1, 9]);
	});

	it("keeps the badge when read before everything held", function () {
		const {irc, chan} = setup();
		chan.unread = 3;
		irc.emit("unknown command", {
			command: "MARKREAD",
			params: ["#test-channel", "timestamp=2025-01-01T00:00:00.000Z"],
		});
		expect(chan.unread).to.equal(3);
	});

	for (const params of [
		[],
		["#test-channel"],
		["#test-channel", "*"],
		["#nope", "timestamp=x"],
	]) {
		it(`ignores MARKREAD ${JSON.stringify(params)}`, function () {
			const {irc, chan, emitted, network} = setup();
			chan.unread = 1;
			expect(() => irc.emit("unknown command", {command: "MARKREAD", params})).to.not.throw();
			expect(chan.unread).to.equal(1);
			expect(emitted).to.be.empty;
			expect(network.getLobby().messages).to.be.empty;
		});
	}
});
