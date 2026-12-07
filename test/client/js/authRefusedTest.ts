// @vitest-environment jsdom
import {expect, vi} from "vitest";
import sinon from "ts-sinon";

// The router pulls in every window component, which this does not need
vi.mock("../../../client/js/router", () => ({router: {}, navigate() {}}));

describe("a tab refused for too many connections", function () {
	it("says why, tries again once after a minute and a half, then stays refused", async function () {
		// Read by the client's socket module when it loads
		document.body.dataset.transports = '["websocket"]';
		const socket = (await import("../../../client/js/socket")).default;
		const {store} = await import("../../../client/js/store");
		await import("../../../client/js/socket-events/auth");

		const clock = sinon.useFakeTimers({toFake: ["setTimeout"]});
		const disconnect = sinon.stub(socket, "disconnect");
		const connect = sinon.stub(socket, "connect");
		const refuse = () => socket.listeners("auth:refused").forEach((listener) => listener());

		try {
			refuse();
			expect(disconnect.calledOnce).to.be.true;
			expect(store.state.currentUserVisibleError).to.include("Too many tabs or devices");
			expect(store.state.currentUserVisibleError).to.include("Trying again");

			clock.tick(89 * 1000);
			expect(connect.called).to.be.false;
			clock.tick(2 * 1000);
			expect(connect.calledOnce).to.be.true;

			refuse();
			expect(store.state.currentUserVisibleError).to.not.include("Trying again");
			clock.tick(10 * 60 * 1000);
			expect(connect.calledOnce).to.be.true;
		} finally {
			clock.restore();
			disconnect.restore();
			connect.restore();
		}
	});
});
