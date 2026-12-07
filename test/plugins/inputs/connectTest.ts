import {expect} from "chai";

import connectInput from "../../../server/plugins/inputs/connect";
import Config from "../../../server/config";
import Network from "../../../server/models/network";

describe("/connect", function () {
	it("checks the certificate of a TLS network unless the defaults say otherwise", function () {
		const network = new Network({host: "irc.example.com"});
		const connected: Record<string, unknown>[] = [];
		const client = {connectToNetwork: (args: Record<string, unknown>) => connected.push(args)};
		const {rejectUnauthorized} = Config.values.defaults;

		try {
			Config.values.defaults.rejectUnauthorized = true;
			connectInput.input.call(client as any, network as any, network.getLobby(), "connect", [
				"127.0.0.1",
				"+7000",
			]);

			Config.values.defaults.rejectUnauthorized = false;
			connectInput.input.call(client as any, network as any, network.getLobby(), "connect", [
				"127.0.0.1",
				"+7000",
			]);
		} finally {
			Config.values.defaults.rejectUnauthorized = rejectUnauthorized;
		}

		expect(connected).to.deep.equal([
			{host: "127.0.0.1", port: "7000", tls: true, rejectUnauthorized: true},
			{host: "127.0.0.1", port: "7000", tls: true, rejectUnauthorized: false},
		]);
	});
});
