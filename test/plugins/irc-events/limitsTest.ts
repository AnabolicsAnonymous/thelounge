import {expect} from "chai";
import {EventEmitter} from "events";

import util from "../../util";
import join from "../../../server/plugins/irc-events/join";
import list from "../../../server/plugins/irc-events/list";
import modelist from "../../../server/plugins/irc-events/modelist";
import Chan from "../../../server/models/chan";

// What a hostile server can make the server keep is bounded
describe("Limits on server-driven state", function () {
	let irc: any;
	let network: ReturnType<typeof util.createNetwork>;
	let client: any;
	let created: Chan[];

	beforeEach(function () {
		created = [];
		client = Object.assign(util.createClient(), {
			createChannel(attr: Partial<Chan>) {
				const chan = new Chan(attr);
				created.push(chan);
				return chan;
			},
			save() {},
		});
		irc = Object.assign(new EventEmitter(), {user: {nick: "me"}});
		network = util.createNetwork();

		for (const plugin of [join, list, modelist]) {
			plugin.call(client, irc, network as any);
		}
	});

	function fillChannels() {
		while (network.channels.length < 1000) {
			network.channels.push(new Chan({name: `#filler${network.channels.length}`}));
		}
	}

	it("should not open more windows for joins once at the limit", function () {
		fillChannels();
		expect(network.canAddChannel()).to.be.false;

		irc.emit("join", {nick: "me", channel: "#one-too-many", time: Date.now()});

		expect(created).to.be.empty;
		expect(network.channels).to.have.lengthOf(1000);
	});

	it("should not open ban list windows once at the limit", function () {
		fillChannels();
		irc.emit("banlist", {channel: "#x", bans: [{banned: "a!b@c", banned_at: 1}]});

		expect(created).to.be.empty;
	});

	it("should cap a ban list", function () {
		const bans = Array.from({length: 5000}, (_, i) => ({banned: `n${i}!u@h`, banned_at: 1}));
		irc.emit("banlist", {channel: "#x", bans});

		expect(created).to.have.lengthOf(1);
		expect(created[0].data).to.have.lengthOf(1000);
	});

	it("should keep the channel list bounded when it never ends", function () {
		for (let batch = 0; batch < 100; batch++) {
			irc.emit(
				"channel list",
				Array.from({length: 50}, (_, i) => ({
					channel: `#c${batch * 50 + i}`,
					num_users: batch * 50 + i,
				}))
			);

			expect(network.chanCache.length).to.be.at.most(1000);
		}

		irc.emit("channel list end");

		const shown = network.getChannel("Channel List")!.data;
		expect(shown).to.have.lengthOf(500);
		expect(shown[0].num_users).to.equal(4999);
		expect(shown[499].num_users).to.equal(4500);
	});
});
