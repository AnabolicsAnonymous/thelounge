import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import connection from "../../../server/plugins/irc-events/connection";
import Config from "../../../server/config";

function setup() {
	const options: Record<string, unknown> = {};
	const irc = Object.assign(new EventEmitter(), {
		network: {
			options,
			supportsTag: () => false,
			cap: {isEnabled: () => false, enabled: []},
		},
	});
	const network = util.createNetwork();
	(network as any).irc = irc;
	const emitted: any[] = [];
	const client = {
		idMsg: 1,
		attachedClients: {},
		messageStorage: [],
		emit: (event: string, data: any) => emitted.push([event, data]),
	};
	connection.call(client as any, irc as any, network as any);
	return {irc, network, options, emitted};
}

describe("ISUPPORT updates", function () {
	it("applies -TOKEN removals", function () {
		const {irc, network, options} = setup();
		options.MONITOR = "10";
		options.CHANTYPES = ["#"];
		irc.emit("server options", {options});
		expect(network.serverOptions.MONITOR).to.equal(10);
		expect(network.serverOptions.CHANTYPES).to.deep.equal(["#"]);

		options["-MONITOR"] = true;
		options["-CHANTYPES"] = true;
		options["-"] = true;
		irc.emit("server options", {options});
		expect(network.serverOptions.MONITOR).to.equal(null);
		expect(network.serverOptions.CHANTYPES).to.deep.equal(["#", "&"]);
		expect(Object.keys(options)).to.deep.equal(["PREFIX"]);
	});
});

describe("PREFIX without a value", function () {
	it("leaves the user list working", function () {
		const {irc, network, options} = setup();
		options.PREFIX = true;
		const chan = network.channels[1];

		expect(() => irc.emit("socket connected")).to.not.throw();
		expect(() => chan.getSortedUsers(irc as any)).to.not.throw();
	});
});

describe("network icon", function () {
	it("never shows an icon that cannot come from preview storage", async function () {
		const {irc, network, options} = setup();
		const {prefetch, prefetchStorage} = Config.values;
		Config.values.prefetch = true;
		Config.values.prefetchStorage = true;

		try {
			for (const icon of ["http://127.0.0.1/icon.png", 42, "x".repeat(600)]) {
				options["DRAFT/ICON"] = icon;
				expect(() => irc.emit("server options", {options: {}})).to.not.throw();
				await new Promise((resolve) => setTimeout(resolve, 50));
				expect(network.serverOptions.icon).to.equal("");
			}
		} finally {
			Config.values.prefetch = prefetch;
			Config.values.prefetchStorage = prefetchStorage;
		}
	});
});
