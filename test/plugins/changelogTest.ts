import {expect} from "chai";
import {vi} from "vitest";

const {requests} = vi.hoisted(() => ({requests: [] as (() => void)[]}));

vi.mock("got", () => ({
	default: () =>
		new Promise((resolve) =>
			requests.push(() => resolve({statusCode: 200, body: JSON.stringify([])}))
		),
}));

import changelog from "../../server/plugins/changelog";

describe("changelog", function () {
	it("asks GitHub once for callers that arrive while a request runs", async function () {
		const answers = [changelog.fetch(), changelog.fetch(), changelog.fetch()];

		expect(requests).to.have.lengthOf(1);
		requests[0]();

		const [first, ...rest] = await Promise.all(answers);
		rest.forEach((answer) => expect(answer).to.equal(first));

		// Served from the cache afterwards
		await changelog.fetch();
		expect(requests).to.have.lengthOf(1);
	});
});
