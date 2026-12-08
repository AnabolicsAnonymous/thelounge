import {expect} from "chai";
import {EventEmitter} from "events";
import {vi} from "vitest";
import sinon from "ts-sinon";

import util from "../../util";
import User from "../../../server/models/user";
import storage from "../../../server/plugins/storage";
import metadata from "../../../server/plugins/irc-events/metadata";
import connection from "../../../server/plugins/irc-events/connection";

const {fetched} = vi.hoisted(() => ({fetched: [] as string[]}));

vi.mock("../../../server/plugins/irc-events/link", () => ({
	default() {},
	storeRemoteImage(url: string) {
		fetched.push(url);
		return Promise.resolve(`storage/${fetched.length}.png`);
	},
}));

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("images a server points at", function () {
	let dereference: sinon.SinonStub;

	beforeEach(function () {
		fetched.length = 0;
		dereference = sinon.stub(storage, "dereference");
	});

	afterEach(function () {
		dereference.restore();
	});

	it("keeps avatars of people in a shared channel only", async function () {
		const irc = Object.assign(new EventEmitter(), {
			network: {cap: {isEnabled: () => true, available: new Map()}},
			raw() {},
		});
		const network = util.createNetwork();
		metadata.call({emit() {}} as any, irc as any, network as any);
		network.channels[1].setUser(new User({nick: "peer"}));

		for (let i = 0; i < 300; i++) {
			irc.emit("unknown command", {
				command: "METADATA",
				params: [`stranger${i}`, "avatar", "*", `https://x.test/${i}.png`],
			});
		}

		irc.emit("unknown command", {
			command: "METADATA",
			params: ["peer", "avatar", "*", "https://x.test/peer.png"],
		});
		await settle();

		expect(fetched).to.deep.equal(["https://x.test/peer.png"]);
		expect(network.channels[1].findUser("peer")!.metadata!.avatar).to.equal("storage/1.png");
	});

	it("fetches a few network icons per connection and releases replaced ones", async function () {
		const options: Record<string, unknown> = {};
		const irc = Object.assign(new EventEmitter(), {
			network: {
				options,
				supportsTag: () => false,
				cap: {isEnabled: () => false, enabled: []},
			},
		});
		const network = util.createNetwork();
		const client = {idMsg: 1, attachedClients: {}, messageStorage: [], emit() {}};
		connection.call(client as any, irc as any, network as any);

		for (let i = 0; i < 10; i++) {
			options["DRAFT/ICON"] = `https://x.test/icon${i}.png`;
			irc.emit("server options", {options: {}});
			await settle();
		}

		expect(fetched).to.have.lengthOf(3);
		expect(dereference.args.map((args) => String(args[0]))).to.deep.equal([
			"storage/1.png",
			"storage/2.png",
			"storage/3.png",
		]);
		expect(network.serverOptions.icon).to.equal("");

		irc.emit("socket close");
		options["DRAFT/ICON"] = "https://x.test/again.png";
		irc.emit("server options", {options: {}});
		await settle();

		expect(fetched).to.have.lengthOf(4);
		expect(network.serverOptions.icon).to.equal("storage/4.png");
	});
});
