import {expect} from "vitest";
import withoutKnownMsgids from "../../../../client/js/helpers/withoutKnownMsgids";
import type {ClientMessage} from "../../../../client/js/types";

const msg = (id: number, msgid?: string) => ({id, msgid} as ClientMessage);

describe("withoutKnownMsgids", function () {
	it("should drop history that repeats a message already shown", function () {
		const live = [msg(10, "abc")];
		const history = [msg(11, "old"), msg(12, "abc")];

		expect(withoutKnownMsgids(live, history).map((m) => m.id)).to.deep.equal([11]);
	});

	it("should keep messages that have no msgid", function () {
		const live = [msg(10, "abc"), msg(13)];
		const history = [msg(11), msg(12)];

		expect(withoutKnownMsgids(live, history).map((m) => m.id)).to.deep.equal([11, 12]);
	});
});
