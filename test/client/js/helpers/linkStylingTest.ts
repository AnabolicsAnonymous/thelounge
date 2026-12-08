// @vitest-environment jsdom
import {expect} from "vitest";

describe("link text", () => {
	it("shows the whole link however it is coloured", async () => {
		// Read by the client's socket module when the component tree loads
		document.body.dataset.transports = '["websocket"]';
		const {mount} = await import("@vue/test-utils");
		const ParsedMessage = (await import("../../../../client/components/ParsedMessage.vue"))
			.default;

		const wrapper = mount(ParsedMessage, {
			props: {text: "http://good.example\x04FFFFFF,FFFFFF.evil.test/\x0F and \x0300,00more"},
		});
		const link = wrapper.find("a").element;

		expect(link.getAttribute("href")).to.equal("http://good.example.evil.test/");
		expect(link.innerHTML).to.equal("http://good.example.evil.test/");
		// Styling outside links is kept
		expect(wrapper.find("span.irc-fg0.irc-bg0").text()).to.equal("more");
	});
});
