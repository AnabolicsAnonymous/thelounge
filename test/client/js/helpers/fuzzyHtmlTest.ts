import {expect} from "vitest";
import {filter} from "fuzzy";
import {fuzzyMarkers, fuzzyToHtml} from "../../../../client/js/helpers/fuzzyHtml";

describe("fuzzyToHtml", function () {
	it("should escape markup in the source and keep the match tags", function () {
		const [result] = filter("im", ["<img src=x>"], fuzzyMarkers);

		expect(fuzzyToHtml(result.string)).to.equal("&lt;<b>i</b><b>m</b>g src=x&gt;");
	});

	it("should leave plain nicks untouched", function () {
		expect(fuzzyToHtml("alice")).to.equal("alice");
	});
});
