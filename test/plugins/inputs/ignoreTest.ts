import {expect} from "chai";

import ignoreInput from "../../../server/plugins/inputs/ignore";
import Helper from "../../../server/helper";
import Msg from "../../../server/models/msg";
import Network from "../../../server/models/network";

function setup() {
	const network = new Network({host: "irc.example.com", nick: "me"});
	const chan = network.getLobby();
	const pushed: string[] = [];

	chan.pushMessage = (_client: any, msg: Msg) => {
		pushed.push(msg.text);
	};

	const ignore = (target: string) =>
		ignoreInput.input.call({save() {}} as any, network as any, chan, "ignore", [target]);
	return {network, pushed, ignore};
}

describe("/ignore", function () {
	it("refuses a hostmask part longer than any real one", function () {
		const {network, pushed, ignore} = setup();

		ignore("*" + "a".repeat(40000) + "b");
		ignore("nick!" + "i".repeat(300) + "@host");
		ignore("nick!ident@" + "h".repeat(300));

		expect(network.ignoreList).to.be.empty;
		expect(pushed).to.have.lengthOf(3);
	});

	it("holds a limited number of entries", function () {
		const {network, ignore} = setup();

		for (let i = 0; i < 150; i++) {
			ignore(`spammer${i}`);
		}

		expect(network.ignoreList).to.have.lengthOf(100);
	});

	it("does not spend time matching names no server uses", function () {
		const started = Date.now();

		// Matching grows with the product of both lengths
		expect(Helper.compareWithWildcard("*" + "a".repeat(40000) + "b", "a".repeat(80000))).to.be
			.false;
		expect(Helper.compareWithWildcard("*", "a".repeat(80000))).to.be.true;
		expect(Date.now() - started).to.be.below(2000);
	});
});
