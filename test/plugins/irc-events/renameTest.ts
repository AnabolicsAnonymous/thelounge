import {expect} from "chai";
import {EventEmitter} from "events";
import sinon from "ts-sinon";

import util from "../../util";
import rename from "../../../server/plugins/irc-events/rename";
import renameInput from "../../../server/plugins/inputs/rename";
import Chan from "../../../server/models/chan";
import Msg from "../../../server/models/msg";
import {MessageType} from "../../../shared/types/msg";

function setup(caps = ["draft/channel-rename"]) {
	const sent: string[][] = [];
	const emitted: [string, any][] = [];
	const renamed: string[] = [];
	let saved = 0;
	const irc = Object.assign(new EventEmitter(), {
		user: {nick: "me"},
		network: {cap: {isEnabled: (cap: string) => caps.includes(cap)}},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	(network as any).irc = irc;
	network.channels.push(new Chan({name: "#other"}));
	const chan = network.channels[1];

	chan.pushMessage = () => {};

	const client = {
		emit: (event: string, data: any) => emitted.push([event, data]),
		save: () => saved++,
		messageStorage: [
			{
				renameChannel(_n: any, c: Chan, oldName: string) {
					renamed.push(`${oldName} -> ${c.name}`);
					return Promise.resolve();
				},
			},
			{},
		],
	};
	rename.call(client as any, irc as any, network as any);
	return {irc, network, chan, client, sent, emitted, renamed, saved: () => saved};
}

describe("draft/channel-rename", function () {
	it("keeps the window and its history under the new name", function () {
		const {irc, network, chan, emitted, renamed, saved} = setup();
		const id = chan.id;
		irc.emit("unknown command", {
			command: "RENAME",
			nick: "op",
			params: ["#test-channel", "#renamed", "tidy up"],
		});
		expect(network.getChannel("#renamed")).to.equal(chan);
		expect(chan.id).to.equal(id);
		expect(emitted).to.deep.equal([["channel:rename", {chan: id, name: "#renamed"}]]);
		expect(renamed).to.deep.equal(["#test-channel -> #renamed"]);
		expect(saved()).to.equal(1);
	});

	it("moves stored history for a few renames, then one a minute", function () {
		const clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});

		try {
			const {irc, network, renamed} = setup();

			for (let i = 0; i < 10; i++) {
				const [from, to] = i % 2 ? ["#b", "#test-channel"] : ["#test-channel", "#b"];
				irc.emit("unknown command", {command: "RENAME", nick: "op", params: [from, to]});
			}

			expect(network.getChannel("#test-channel")).to.not.be.undefined;
			expect(renamed).to.have.lengthOf(3);

			clock.tick(60 * 1000);
			irc.emit("unknown command", {
				command: "RENAME",
				nick: "op",
				params: ["#test-channel", "#c"],
			});
			expect(renamed).to.have.lengthOf(4);
		} finally {
			clock.restore();
		}
	});

	for (const params of [
		[],
		["#test-channel"],
		["#nope", "#x"],
		["#test-channel", "nochantype"],
		["#test-channel", "#has space"],
		["#test-channel", "#other"],
		["#test-channel", "#" + "x".repeat(300)],
	]) {
		it(`ignores RENAME ${JSON.stringify(params).slice(0, 40)}`, function () {
			const {irc, chan, emitted} = setup();
			expect(() =>
				irc.emit("unknown command", {command: "RENAME", nick: "x", params})
			).to.not.throw();
			expect(chan.name).to.equal("#test-channel");
			expect(emitted).to.be.empty;
		});
	}

	it("/rename sends RENAME, and refuses without the cap", function () {
		const {network, client, chan, sent} = setup();
		renameInput.input.call(client as any, network as any, chan, "rename", ["#new", "a", "b"]);
		renameInput.input.call(client as any, network as any, chan, "rename", ["#new"]);
		expect(sent).to.deep.equal([
			["RENAME", "#test-channel", "#new", "a b"],
			["RENAME", "#test-channel", "#new"],
		]);

		const other = setup([]);
		const pushed: Msg[] = [];

		other.chan.pushMessage = (_c: any, msg: Msg) => {
			pushed.push(msg);
		};

		renameInput.input.call(other.client as any, other.network as any, other.chan, "rename", [
			"#new",
		]);
		expect(other.sent).to.be.empty;
		expect(pushed[0].type).to.equal(MessageType.ERROR);
	});
});
