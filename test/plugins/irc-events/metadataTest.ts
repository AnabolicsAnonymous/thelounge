import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import metadata from "../../../server/plugins/irc-events/metadata";
import User from "../../../server/models/user";
import Config from "../../../server/config";
import {storeRemoteImage} from "../../../server/plugins/irc-events/link";

function setup(capValue = "before-connect,max-subs=3") {
	const sent: string[][] = [];
	const irc = Object.assign(new EventEmitter(), {
		connection: {registered: Date.now()},
		network: {
			cap: {
				isEnabled: (cap: string) => cap === "draft/metadata-2",
				available: new Map([["draft/metadata-2", capValue]]),
			},
		},
		raw: (...args: string[]) => sent.push(args),
	});
	const network = util.createNetwork();
	const client = {emit() {}};
	metadata.call(client as any, irc as any, network as any);
	const chan = network.channels[1];
	chan.setUser(new User({nick: "peer"}));
	return {irc, peer: chan.findUser("peer")!, sent};
}

const line = (command: string, ...params: any[]) => ({command, params});

describe("draft/metadata-2", function () {
	it("subscribes to the shown keys, within the server's limit", function () {
		const {irc, sent} = setup();
		irc.emit("registered");
		expect(sent).to.deep.equal([["METADATA", "*", "SUB", "display-name", "status", "bot"]]);

		const unlimited = setup("before-connect");
		unlimited.irc.emit("registered");
		expect(unlimited.sent[0].length).to.equal(8);
	});

	it("keeps allowed keys from replies and notifications", function () {
		const {irc, peer} = setup();
		irc.emit("unknown command", line("761", "me", "peer", "display-name", "*", "Peer Name"));
		irc.emit("unknown command", line("METADATA", "peer", "status", "*", "away for lunch"));
		irc.emit("unknown command", line("METADATA", "peer", "bot", "*", ""));
		irc.emit("unknown command", line("METADATA", "peer", "secret-key", "*", "x"));
		expect(peer.metadata).to.deep.equal({
			"display-name": "Peer Name",
			status: "away for lunch",
		});

		irc.emit("unknown command", line("METADATA", "peer", "status", "*"));
		irc.emit("unknown command", line("766", "me", "peer", "display-name", "not set"));
		expect(peer.metadata).to.deep.equal({});
	});

	it("ignores avatars unless previews are stored by the server", function () {
		const {irc, peer} = setup();
		const {prefetch, prefetchStorage} = Config.values;
		Config.values.prefetch = false;
		Config.values.prefetchStorage = false;

		try {
			irc.emit(
				"unknown command",
				line("METADATA", "peer", "avatar", "*", "http://x.test/a.png")
			);
		} finally {
			Config.values.prefetch = prefetch;
			Config.values.prefetchStorage = prefetchStorage;
		}

		expect(peer.metadata?.avatar).to.equal(undefined);
	});

	it("never fetches avatars from private addresses", async function () {
		const {prefetch, prefetchStorage} = Config.values;
		Config.values.prefetch = true;
		Config.values.prefetchStorage = true;

		try {
			for (const url of ["http://127.0.0.1/a.png", "http://[::1]/a.png", "file:///etc/x"]) {
				expect(await storeRemoteImage(url)).to.equal(null);
			}
		} finally {
			Config.values.prefetch = prefetch;
			Config.values.prefetchStorage = prefetchStorage;
		}
	});

	it("drops oversized and malformed values", function () {
		const {irc, peer} = setup();
		expect(() => {
			irc.emit("unknown command", line("METADATA", "peer", "status", "*", "x".repeat(513)));
			irc.emit("unknown command", line("METADATA"));
			irc.emit("unknown command", line("761", "me"));
			irc.emit("unknown command", line("METADATA", 1, 2, 3, 4));
			irc.emit("unknown command", line("METADATA", "nobody", "status", "*", "x"));
		}).to.not.throw();
		expect(peer.metadata).to.equal(undefined);
	});
});
