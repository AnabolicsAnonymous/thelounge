import {expect} from "chai";
import {describe, it} from "vitest";

import Chan from "../../../server/models/chan";
import Msg from "../../../server/models/msg";

describe("Chan.applyReaction", function () {
	function channelWith(msgid: string) {
		const chan = new Chan({name: "#caps"});
		chan.messages = [new Msg({text: "hi", msgid} as any)];
		return chan;
	}

	it("tells a message it does not hold apart from a refused reaction", function () {
		const chan = channelWith("m");
		expect(chan.applyReaction("unknown", "bob", "+", false)).to.equal("unloaded");
		expect(chan.applyReaction("unknown", "bob", "+", true)).to.equal("unloaded");
	});

	it("accepts a reaction and treats a repeat in another case as the same one", function () {
		const chan = channelWith("m");
		expect(chan.applyReaction("m", "Bob", "+", false)).to.equal("applied");
		expect(chan.applyReaction("m", "bob", "+", false)).to.equal("applied");
		expect(chan.messages[0].reactions).to.have.lengthOf(1);
	});

	it("caps reactions per message and per nick", function () {
		const chan = channelWith("m");
		let accepted = 0;

		for (let i = 0; i < 100; i++) {
			if (chan.applyReaction("m", `n${i % 50}`, `r${i}`, false) === "applied") {
				accepted++;
			}
		}

		expect(accepted).to.equal(64);
		expect(chan.messages[0].reactions).to.have.lengthOf(64);

		const solo = channelWith("s");

		for (let i = 0; i < 20; i++) {
			solo.applyReaction("s", "spammer", `r${i}`, false);
		}

		expect(solo.messages[0].reactions).to.have.lengthOf(8);
	});

	it("always accepts a removal of a message it holds", function () {
		const chan = channelWith("m");
		chan.applyReaction("m", "bob", "+", false);
		expect(chan.applyReaction("m", "BOB", "+", true)).to.equal("applied");
		expect(chan.messages[0].reactions).to.have.lengthOf(0);
	});
});
