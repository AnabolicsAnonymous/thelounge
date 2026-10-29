import {expect} from "vitest";
import sinon from "ts-sinon";
import Helper from "../../../server/helper";
import localAuth from "../../../server/plugins/auth/local";

describe("local auth", function () {
	it("should spend a password comparison on an unknown user", async function () {
		const compareSpy = sinon.spy(Helper.password, "compare");

		try {
			const success = await new Promise<boolean>((resolve) => {
				localAuth.auth({} as any, undefined as any, "nobody", "password", resolve);
			});

			expect(success).to.be.false;
			expect(compareSpy.calledOnce).to.be.true;
		} finally {
			compareSpy.restore();
		}
	});
});
