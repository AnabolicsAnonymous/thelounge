import {expect} from "chai";
import {vi} from "vitest";

vi.mock("worker_threads", () => ({
	Worker: class {
		constructor() {
			throw new Error("EMFILE: too many open files");
		}
	},
}));

import {parseHtmlMeta} from "../../server/plugins/htmlMeta";

describe("parseHtmlMeta without workers", function () {
	it("ends the preview when no worker can be started", async function () {
		expect(await parseHtmlMeta(Buffer.from("<title>t</title>"))).to.equal(null);
	});
});
