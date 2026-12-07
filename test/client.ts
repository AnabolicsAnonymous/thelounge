import {expect} from "vitest";
import Network, {NetworkConfig} from "../server/models/network";
import {ChanConfig} from "../server/models/chan";
import {ChanType} from "../shared/types/chan";
import ClientManager from "../server/clientManager";
import Client from "../server/client";
import log from "../server/log";
import WebPush from "../server/plugins/webpush";

import sinon from "ts-sinon";

describe("Client", function () {
	const commonNetworkConfig: NetworkConfig = {
		uuid: "67363f03-d903-498b-8e52-031ebb912791",
		awayMessage: "",
		name: "Super Nice Network",
		nick: "thelounge0001",
		host: "example.org",
		port: 6667,
		tls: false,
		userDisconnected: false,
		rejectUnauthorized: true,
		password: "",
		username: "thelounge",
		realname: "thelounge26",
		leaveMessage: "",
		sasl: "",
		saslAccount: "",
		saslPassword: "",
		commands: [],
		ignoreList: [],
		proxyHost: "",
		proxyPort: 1080,
		proxyUsername: "",
		proxyEnabled: false,
		proxyPassword: "",
		channels: [],
	};
	let logWarnStub: sinon.SinonStub<string[], void>;

	beforeAll(function () {
		logWarnStub = sinon.stub(log, "warn");
	});

	afterAll(function () {
		logWarnStub.restore();
	});

	it("should parse channel configuration", function () {
		const manager = new ClientManager();
		const channel: ChanConfig = {name: "AAAA!", type: "query"};
		const networkConfig: NetworkConfig = {
			...commonNetworkConfig,
			channels: [{name: "AAAA!", type: "query"}, {name: "#thelounge"}, {name: "&foobar"}],
		};
		const client = new Client(manager, "test", {
			log: false,
			password: "foo",
			sessions: {},
			clientSettings: {},
			networks: [networkConfig],
		});

		// The client would normally do it as part of client.connect();
		// but this avoids the need to mock the irc-framework connection
		const network = client.networkFromConfig(networkConfig);

		sinon.assert.notCalled(logWarnStub);

		expect(network.channels[0].name).to.equal("Super Nice Network");
		expect(network.channels[0].type).to.equal(ChanType.LOBBY);
		expect(network.channels[1].name).to.equal("AAAA!");
		expect(network.channels[1].type).to.equal(ChanType.QUERY);
		expect(network.channels[2].name).to.equal("#thelounge");
		expect(network.channels[2].type).to.equal(ChanType.CHANNEL);
		expect(network.channels[3].name).to.equal("&foobar");
		expect(network.channels[3].type).to.equal(ChanType.CHANNEL);
	});

	it("should ignore invalid channel types", function () {
		const manager = new ClientManager();
		const channel: ChanConfig = {name: "AAAA!", type: "query"};
		const networkConfig: NetworkConfig = {
			...commonNetworkConfig,
			channels: [
				{name: "AAAA!", type: "query"},
				{name: "#thelounge", type: "wrongtype"},
				{name: "&foobar"},
			],
		};
		const client = new Client(manager, "test", {
			log: false,
			password: "foo",
			sessions: {},
			clientSettings: {},
			networks: [networkConfig],
		});

		// The client would normally do it as part of client.connect();
		// but this avoids the need to mock the irc-framework connection
		const network = client.networkFromConfig(networkConfig);

		sinon.assert.calledOnce(logWarnStub);

		expect(network.channels[0].name).to.equal("Super Nice Network");
		expect(network.channels[0].type).to.equal(ChanType.LOBBY);
		expect(network.channels[1].name).to.equal("AAAA!");
		expect(network.channels[1].type).to.equal(ChanType.QUERY);
		expect(network.channels[2].name).to.equal("&foobar");
		expect(network.channels[2].type).to.equal(ChanType.CHANNEL);
	});

	function createClient(config: Record<string, any> = {}) {
		const client = new Client(new ClientManager(), "test", {
			log: false,
			password: "foo",
			sessions: {},
			clientSettings: {},
			...config,
		} as any);
		client.save = (() => {}) as any;
		return client;
	}

	// Text of the messages the client was told about, by window
	function shownMessages(client: Client) {
		const shown: {chan: number; text: string}[] = [];
		client.emit = ((event: string, data: any) => {
			if (event === "msg") {
				shown.push({chan: data.chan, text: data.msg.text});
			}
		}) as any;
		return shown;
	}

	it("should open at most the per-network window limit from a network's channel list", function () {
		const client = createClient();
		const shown = shownMessages(client);
		const names = Array.from({length: 2000}, (_, i) => `#c${i}`);

		const fromJoin = client.networkFromConfig({
			...commonNetworkConfig,
			channels: undefined,
			join: names.join(" "),
		});
		const fromList = client.networkFromConfig({
			...commonNetworkConfig,
			channels: names.map((name) => ({name})),
		});

		expect(fromJoin.channels).to.have.lengthOf(1000);
		expect(fromList.channels).to.have.lengthOf(1000);
		expect(fromJoin.canAddChannel()).to.be.false;
		expect(shown.map((m) => m.text)).to.deep.equal([
			"A network can have at most 1000 windows, so 1001 channels were not added.",
			"A network can have at most 1000 windows, so 1001 channels were not added.",
		]);
	});

	it("should not add a network past the per-user limit, and say so", function () {
		const client = createClient();
		const shown = shownMessages(client);
		client.networks = Array.from({length: 100}, () => new Network());
		client.networks[0].getLobby().id = 7;
		client.lastActiveChannel = 7;

		client.connectToNetwork({host: "irc.example.com"});

		expect(client.networks).to.have.lengthOf(100);
		expect(shown).to.deep.equal([
			{chan: 7, text: "You can have at most 100 networks, so this one was not added."},
		]);
	});

	it("should keep the most recently used sessions", function () {
		const sessions = Object.fromEntries(
			Array.from({length: 60}, (_, i) => [`token${i}`, {lastUse: i}])
		);
		const client = createClient({sessions});
		client.attachedClients = {socket: {token: "token0", openChannel: -1}};

		client.updateSession("new", "127.0.0.1", {headers: {}});

		const kept = Object.keys(client.config.sessions);
		expect(kept).to.have.lengthOf(50);
		// The new session and one still attached stay; the least recently used go
		expect(kept).to.include.members(["new", "token0", "token59", "token12"]);
		expect(kept).to.not.include("token1");
		expect(kept).to.not.include("token11");
	});

	describe("push subscriptions", function () {
		const keys = {p256dh: "key", auth: "auth"};

		it("should accept the browsers' push services only", function () {
			const client = createClient();

			for (const endpoint of [
				"https://fcm.googleapis.com/fcm/send/abc",
				"https://updates.push.services.mozilla.com/wpush/v2/abc",
				"https://web.push.apple.com/abc",
				"https://wns2-par02p.notify.windows.com/w/?token=abc",
				"https://fcm.googleapis.com:443/fcm/send/abc",
			]) {
				const session: any = {};
				expect(client.registerPushSubscription(session, {endpoint, keys}), endpoint).to
					.exist;
				expect(session.pushSubscription.endpoint).to.equal(endpoint);
			}

			for (const endpoint of [
				"http://169.254.169.254/latest/meta-data/",
				"https://127.0.0.1/push",
				"http://fcm.googleapis.com/fcm/send/abc",
				"https://fcm.googleapis.com:8443/fcm/send/abc",
				"https://fcm.googleapis.com.evil.example/abc",
				"https://user:pass@fcm.googleapis.com/abc",
				"https://notify.windows.com.evil.example/abc",
				"not a url",
			]) {
				const session: any = {};
				expect(client.registerPushSubscription(session, {endpoint, keys}), endpoint).to.be
					.undefined;
				expect(session.pushSubscription).to.equal(null);
			}
		});

		it("should drop a saved subscription to anything else, and say so once", function () {
			const warned = () =>
				logWarnStub
					.getCalls()
					.filter((call) => String(call.args[0]).startsWith("Dropped a saved push"))
					.length;
			const before = warned();
			const client = createClient({
				sessions: {
					a: {pushSubscription: {endpoint: "http://10.0.0.1/hook", keys}},
					b: {pushSubscription: {endpoint: "https://web.push.apple.com/x", keys}},
				},
			});

			expect(client.config.sessions.a.pushSubscription).to.equal(null);
			expect(warned() - before).to.equal(1);
			expect(client.config.sessions.b.pushSubscription.endpoint).to.equal(
				"https://web.push.apple.com/x"
			);
		});

		it("should not send to an endpoint it does not accept", async function () {
			const webPush = new WebPush();
			const load = sinon.stub(webPush as any, "loadWebPush").rejects(new Error("loaded"));
			const errorStub = sinon.stub(log, "error");

			try {
				await webPush.pushSingle(
					createClient(),
					{endpoint: "http://127.0.0.1:6379/", keys},
					{}
				);
				expect(load.called).to.be.false;

				await webPush.pushSingle(
					createClient(),
					{endpoint: "https://fcm.googleapis.com/fcm/send/x", keys},
					{}
				);
				expect(load.called).to.be.true;
			} finally {
				errorStub.restore();
			}
		});
	});
});
