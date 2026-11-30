import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import message from "../../../server/plugins/irc-events/message";
import chathistory, {requestOlderHistory} from "../../../server/plugins/irc-events/chathistory";
import Msg from "../../../server/models/msg";
import Chan from "../../../server/models/chan";
import Config from "../../../server/config";
import {MessageType} from "../../../shared/types/msg";

function setup(caps = ["draft/chathistory"]) {
	const sent: string[][] = [];
	const irc = Object.assign(new EventEmitter(), {
		user: {nick: "me"},
		connected: true,
		network: {
			cap: {isEnabled: (cap: string) => caps.includes(cap)},
			options: {CHATHISTORY: "50"},
		},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	(network as any).irc = irc;
	const shown: string[] = [];
	const client = {
		idMsg: 1,
		attachedClients: {},
		messageStorage: [],
		mentions: [],
		emit(event: string, data: any) {
			if (event === "msg") {
				shown.push(data.msg.text);
			}
		},
		find: () => null,
		manager: {webPush: {push() {}}},
		createChannel: (attr: Partial<Chan>) => new Chan(attr),
		save() {},
	};

	for (const plugin of [message, chathistory]) {
		plugin.call(client as any, irc as any, network as any);
	}

	return {irc, network, chan: network.channels[1], sent, shown};
}

function historyLine(msgid: string, text: string, batchId = "b1") {
	return {
		nick: "peer",
		ident: "u",
		hostname: "h",
		target: "#test-channel",
		message: text,
		time: Date.parse("2026-01-01T00:00:00.000Z"),
		tags: {msgid},
		batch: {id: batchId, type: "chathistory", params: ["#test-channel"]},
	};
}

describe("draft/chathistory", function () {
	it("seeds an empty channel with the latest page on join", function () {
		const {irc, sent} = setup();
		irc.emit("join", {nick: "me", channel: "#test-channel"});
		expect(sent).to.deep.equal([["CHATHISTORY", "LATEST", "#test-channel", "*", "50"]]);
	});

	it("fills the gap after the newest message held", function () {
		const {irc, chan, sent} = setup();
		chan.messages.push(
			new Msg({
				type: MessageType.MESSAGE,
				text: "x",
				time: new Date("2026-01-02T03:04:05.678Z"),
			}),
			new Msg({type: MessageType.JOIN})
		);
		irc.emit("join", {nick: "me", channel: "#test-channel"});
		expect(sent[0]).to.deep.equal([
			"CHATHISTORY",
			"AFTER",
			"#test-channel",
			"timestamp=2026-01-02T03:04:05.678Z",
			"50",
		]);
	});

	it("leaves replay to a bouncer, and does nothing without the cap", function () {
		for (const caps of [["draft/chathistory", "znc.in/playback"], []]) {
			const {irc, sent} = setup(caps);
			irc.emit("join", {nick: "me", channel: "#test-channel"});
			expect(sent).to.be.empty;
		}
	});

	it("drops replayed messages that are already shown", function () {
		const {irc, chan, shown} = setup();
		chan.messages.push(new Msg({type: MessageType.MESSAGE, msgid: "a", text: "one"}));
		irc.emit("privmsg", historyLine("a", "one again"));
		irc.emit("privmsg", historyLine("b", "two"));
		irc.emit("privmsg", {...historyLine("b", "live"), batch: undefined});
		expect(shown).to.deep.equal(["two", "live"]);
	});

	it("prepends an older page and reports whether the server has more", function () {
		const {irc, network, chan, sent} = setup();
		chan.messages.push(
			new Msg({type: MessageType.MESSAGE, msgid: "new", text: "newest", time: new Date(0)})
		);

		let reply: {count: number; exhausted: boolean} | undefined;
		const asked = requestOlderHistory(network, chan, (messages, exhausted) => {
			reply = {count: messages.length, exhausted};
		});
		expect(asked).to.equal(true);
		expect(sent[0]).to.deep.equal([
			"CHATHISTORY",
			"BEFORE",
			"#test-channel",
			"timestamp=1970-01-01T00:00:00.000Z",
			"50",
		]);

		irc.emit("batch start chathistory", {id: "b1", params: ["#test-channel"]});
		irc.emit("privmsg", historyLine("o1", "old one"));
		irc.emit("privmsg", historyLine("o1", "repeated in the same page"));
		irc.emit("privmsg", historyLine("new", "duplicate"));
		irc.emit("batch end chathistory", {id: "b1", params: ["#test-channel"]});

		expect(chan.messages.map((m) => m.text)).to.deep.equal(["old one", "newest"]);
		expect(reply).to.deep.equal({count: 1, exhausted: true});
	});

	it("fetches private chats that had messages while away, once each", async function () {
		const {irc, network, chan, sent, shown} = setup();
		chan.messages.push(
			new Msg({type: MessageType.MESSAGE, text: "x", time: new Date("2026-01-01T00:00:00Z")})
		);
		irc.emit("registered");
		expect(sent[0].slice(0, 3)).to.deep.equal([
			"CHATHISTORY",
			"TARGETS",
			"timestamp=2026-01-01T00:00:00.000Z",
		]);

		const targetLine = (...params: any[]) => ({command: "CHATHISTORY", params});
		irc.emit("batch end draft/chathistory-targets", {
			commands: [
				targetLine("TARGETS", "friend", "timestamp=2026-01-02T00:00:00Z"),
				targetLine("TARGETS", "#test-channel", "timestamp=2026-01-02T00:00:00Z"),
				targetLine("TARGETS", "me", "timestamp=2026-01-02T00:00:00Z"),
				targetLine("TARGETS", "bad target"),
				targetLine("TARGETS", ":x", "y"),
				targetLine("TARGETS", 42, "y"),
				{command: "PRIVMSG", params: ["TARGETS", "other", "y"]},
				{},
			],
		});
		// An unsolicited second reply is ignored
		irc.emit("batch end draft/chathistory-targets", {
			commands: [targetLine("TARGETS", "other", "timestamp=2026-01-02T00:00:00Z")],
		});

		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(sent.slice(1)).to.deep.equal([
			["CHATHISTORY", "AFTER", "friend", "timestamp=2026-01-01T00:00:00.000Z", "50"],
		]);

		const line = (msgid: string, text: string) => ({
			nick: "friend",
			ident: "u",
			hostname: "h",
			target: "me",
			message: text,
			time: Date.parse("2026-01-01T01:00:00.000Z"),
			tags: {msgid},
			batch: {id: "b2", type: "chathistory", params: ["friend"]},
		});
		Config.values.public = false;

		try {
			irc.emit("batch start chathistory", {id: "b2", params: ["friend"]});
			irc.emit("privmsg", line("p1", "while away"));
			irc.emit("privmsg", line("p1", "while away"));
			irc.emit("batch end chathistory", {id: "b2", params: ["friend"]});
		} finally {
			Config.values.public = true;
		}

		expect(network.getChannel("friend")?.type).to.equal("query");
		expect(shown).to.deep.equal(["while away"]);
	});

	it("matches replies by label, so an unsolicited batch is not taken for one", function () {
		const {irc, network, chan, sent} = setup(["draft/chathistory", "labeled-response"]);
		let reply: number | undefined;
		requestOlderHistory(network, chan, (messages) => (reply = messages.length));

		const request = sent[0][0] as unknown as {tags: Record<string, string>; params: string[]};
		expect(request.params.slice(0, 2)).to.deep.equal(["LATEST", "#test-channel"]);
		const label = request.tags.label;
		expect(label).to.be.a("string");

		// On-join playback arrives first, without our label
		irc.emit("batch start chathistory", {id: "u", params: ["#test-channel"], label: null});
		irc.emit("batch end chathistory", {id: "u", params: ["#test-channel"]});
		irc.emit("batch start chathistory", {id: "w", params: ["#test-channel"], label: "other"});
		irc.emit("batch end chathistory", {id: "w", params: ["#test-channel"]});
		expect(reply).to.equal(undefined);

		irc.emit("batch start chathistory", {id: "b1", params: ["#test-channel"], label});
		irc.emit("privmsg", historyLine("o1", "old one"));
		irc.emit("batch end chathistory", {id: "b1", params: ["#test-channel"]});
		expect(reply).to.equal(1);
	});

	it("asks for no targets on a first connection", function () {
		const {irc, network, sent} = setup();
		network.getLobby().messages.push(new Msg({type: MessageType.MESSAGE, text: "local"}));
		irc.emit("registered");
		expect(sent).to.be.empty;
	});

	it("ignores malformed batches and answers pending pages on disconnect", function () {
		const {irc, network, chan} = setup();
		let exhausted: boolean | undefined;
		requestOlderHistory(network, chan, (_m, e) => (exhausted = e));

		expect(() => {
			irc.emit("batch start chathistory", {id: "x"});
			irc.emit("batch start chathistory", {id: "y", params: [42]});
			irc.emit("batch end chathistory", {id: "z"});
			irc.emit("standard reply", {type: "FAIL", command: "CHATHISTORY", context: []});
		}).to.not.throw();

		irc.emit("socket close");
		expect(exhausted).to.equal(true);
	});
});
