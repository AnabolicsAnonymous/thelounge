import log from "../server/log";
import Config from "../server/config";
import {expect, vi} from "vitest";
import got from "got";
import io from "socket.io-client";
import util from "./util";
import changelog from "../server/plugins/changelog";

import sinon from "ts-sinon";
import ClientManager from "../server/clientManager";
import Client from "../server/client";
import Helper from "../server/helper";

describe("Server", function () {
	let server: import("http").Server;
	let logInfoStub: sinon.SinonStub<string[], void>;
	let logWarnStub: sinon.SinonStub<string[], void>;
	let checkForUpdatesStub: sinon.SinonStub<[manager: ClientManager], void>;

	beforeAll(async function () {
		logInfoStub = sinon.stub(log, "info");
		logWarnStub = sinon.stub(log, "warn").callsFake((...args: string[]) => {
			// vapid.json permissions do not survive in git
			if (args.length > 1 && args[1] === "is world readable.") {
				return;
			}

			if (args.length > 0 && args[0].startsWith("run `chmod")) {
				return;
			}

			if (args.length > 0 && args[0].startsWith("Authentication")) {
				return;
			}

			// eslint-disable-next-line no-console
			console.error(`Unhandled log.warn in server tests: ${args.join(" ")}`);
		});

		checkForUpdatesStub = sinon.stub(changelog, "checkForUpdates");
		server = await (await import("../server/server")).default({} as any);
	});

	afterAll(async function () {
		logInfoStub.restore();
		logWarnStub.restore();
		checkForUpdatesStub.restore();
		await new Promise<void>((resolve) => server.close(() => resolve()));

		await vi.dynamicImportSettled();
	});

	const webURL = `http://${Config.values.host}:${Config.values.port}/`;

	describe("Express", () => {
		it("should run a web server on " + webURL, async () => {
			const response = await got(webURL);
			expect(response.statusCode).to.equal(200);
			expect(response.body).to.include("<title>The Lounge</title>");
			expect(response.body).to.include('type="module"');
		});

		it("should serve static content correctly", async () => {
			const response = await got(webURL + "thelounge.webmanifest");
			const body = JSON.parse(response.body);

			expect(response.statusCode).to.equal(200);
			expect(body.name).to.equal("The Lounge");
			expect(response.headers["content-type"]).to.equal("application/manifest+json");
		});

		it("should not allow the client to be framed", async () => {
			const response = await got(webURL);
			expect(response.headers["x-frame-options"]).to.equal("DENY");
			expect(response.headers["content-security-policy"]).to.include(
				"frame-ancestors 'none'"
			);
		});
	});

	describe("WebSockets", function () {
		let client: ReturnType<typeof io>;

		beforeEach(() => {
			client = io(webURL, {
				path: "/socket.io/",
				autoConnect: false,
				reconnection: false,
				timeout: 1000,
				transports: ["websocket"],
			});

			// Server emits events faster than the test can bind them
			setTimeout(() => {
				client.open();
			}, 1);
		});

		afterEach(() => {
			client.close();
		});

		it("should emit authorized message", () =>
			new Promise<void>((resolve) => {
				client.on("auth:success", () => resolve());
			}));

		it("should create network", () =>
			new Promise<void>((resolve) => {
				client.on("init", () => {
					client.emit("network:new", {
						username: "test-user",
						realname: "The Lounge Test",
						nick: "test-user",
						join: "#thelounge, #spam",
						name: "Test Network",
						host: Config.values.host,
						port: 6667,
					});
				});

				client.on("network", (data) => {
					expect(data.network).to.exist;
					expect(data.network.nick).to.equal("test-user");
					expect(data.network.name).to.equal("Test Network");
					expect(data.network.channels).to.have.lengthOf(3);
					expect(data.network.channels[0].name).to.equal("Test Network");
					expect(data.network.channels[1].name).to.equal("#thelounge");
					expect(data.network.channels[2].name).to.equal("#spam");
					resolve();
				});
			}));

		it("should emit configuration message", () =>
			new Promise<void>((resolve) => {
				client.on("configuration", (data) => {
					// Private key defined in vapid.json is "01020304050607080910111213141516" for this public key.
					expect(data.applicationServerKey).to.equal(
						"BM0eTDpvDnH7ewlHuXWcPTE1NjlJ06XWIS1cQeBTZmsg4EDx5sOpY7kdX1pniTo8RakL3UdfFuIbC8_zog_BWIM"
					);

					expect(data.public).to.equal(true);
					expect(data.defaultTheme).to.equal("default");
					expect(data.themes).to.be.an("array");
					expect(data.lockNetwork).to.equal(false);
					expect(data.useHexIp).to.equal(false);

					resolve();
				});
			}));

		it("should emit push subscription state message", () =>
			new Promise<void>((resolve) => {
				client.on("push:issubscribed", (data) => {
					expect(data).to.be.false;

					resolve();
				});
			}));

		it("should emit init message", () =>
			new Promise<void>((resolve) => {
				client.on("init", (data) => {
					expect(data.active).to.equal(-1);
					expect(data.networks).to.be.an("array");
					expect(data.networks).to.be.empty;
					expect(data.token).to.be.undefined;

					resolve();
				});
			}));
	});

	describe("WebSockets in private mode", function () {
		const rawToken = "a".repeat(128);
		const otherRawToken = "b".repeat(128);
		const password = "probe password";
		let probe: Client | undefined;
		let findClientStub: sinon.SinonStub;
		let saveUserStub: sinon.SinonStub;
		let errorStub: sinon.SinonStub;
		let socket: ReturnType<typeof io>;

		beforeAll(function () {
			Config.values.public = false;
			findClientStub = sinon
				.stub(ClientManager.prototype, "findClient")
				.callsFake(function (this: ClientManager, name: string) {
					if (name !== "probe") {
						return undefined;
					}

					if (!probe) {
						probe = new Client(this, "probe", {
							log: false,
							password: Helper.password.hash(password),
							sessions: {
								[Client.prototype.calculateTokenHash(rawToken)]: {},
								[Client.prototype.calculateTokenHash(otherRawToken)]: {},
							},
						} as any);
						probe.save = (() => {}) as any;
					}

					return probe;
				});
		});

		beforeAll(function () {
			saveUserStub = sinon
				.stub(ClientManager.prototype, "saveUser")
				.callsFake((_client, callback) => callback?.());
		});

		afterAll(function () {
			findClientStub.restore();
			saveUserStub.restore();
			Config.values.public = true;
		});

		beforeEach(function () {
			errorStub = sinon.stub(log, "error");
			socket = io(webURL, {
				path: "/socket.io/",
				autoConnect: false,
				reconnection: false,
				timeout: 1000,
				transports: ["websocket"],
			});
			setTimeout(() => socket.open(), 1);
		});

		afterEach(function () {
			socket.close();
			errorStub.restore();
		});

		for (const token of [1, true, [], {}, ["a"]]) {
			it(`should fail authentication for token ${JSON.stringify(token)}`, () =>
				new Promise<void>((resolve) => {
					socket.on("auth:start", () => {
						socket.emit("auth:perform", {user: "probe", token});
					});
					socket.on("auth:failed", () => {
						expect(errorStub.called).to.be.false;
						resolve();
					});
				}));
		}

		it("should ignore malformed payloads", () =>
			new Promise<void>((resolve) => {
				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					probe!.mentions = [{msgId: 1} as any];

					socket.emit("input", {target: 1});
					socket.emit("input", {target: 1, text: ["/quit"]});
					socket.emit("mute:change");
					socket.emit("mute:change", null);
					socket.emit("network:new", {channels: [null], userDisconnected: true});
					socket.emit("network:new", {channels: [{type: 1}], userDisconnected: true});
					socket.emit("network:new", {join: 1, userDisconnected: true});
					socket.emit("search", {searchTerm: "a", channelName: 1, offset: 0});
					socket.emit("change-password", {new_password: 1, verify_password: 1});
					socket.emit("mentions:dismiss", 999);
					socket.emit("mentions:get");
				});
				socket.on("mentions:list", (mentions) => {
					expect(mentions).to.have.lengthOf(1);
					expect(errorStub.called).to.be.false;
					resolve();
				});
			}));

		for (const [reverseProxy, expected] of [
			[true, "198.51.100.7"],
			[2, "203.0.113.9"],
		] as const) {
			it(`should take the client address from X-Forwarded-For with reverseProxy ${reverseProxy}`, () =>
				new Promise<void>((resolve) => {
					Config.values.reverseProxy = reverseProxy;

					const proxied = io(webURL, {
						path: "/socket.io/",
						reconnection: false,
						transports: ["websocket"],
						extraHeaders: {
							"X-Forwarded-For": "192.0.2.1, 203.0.113.9, 198.51.100.7",
						},
					});

					proxied.on("auth:start", () => {
						proxied.emit("auth:perform", {user: "probe", token: rawToken});
					});
					proxied.on("init", () => proxied.emit("sessions:get"));
					proxied.on("sessions:list", (sessions: {current: boolean; ip: string}[]) => {
						Config.values.reverseProxy = false;
						proxied.close();
						expect(sessions.find((s) => s.current)?.ip).to.equal(expected);
						resolve();
					});
				}));
		}

		it("should sign other sessions out on a password change", () =>
			new Promise<void>((resolve) => {
				const other = io(webURL, {
					path: "/socket.io/",
					reconnection: false,
					transports: ["websocket"],
				});
				let signedOut = false;
				let pending = 2;

				const done = () => {
					if (--pending === 0) {
						expect(signedOut).to.be.true;
						resolve();
					}
				};

				other.on("auth:start", () => {
					other.emit("auth:perform", {user: "probe", token: otherRawToken});
				});
				other.on("sign-out", () => {
					signedOut = true;
				});
				other.on("disconnect", done);
				other.on("init", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});

				socket.on("init", () => {
					socket.emit("change-password", {
						old_password: password,
						new_password: password,
						verify_password: password,
					});
				});
				socket.on("change-password", (result) => {
					expect(result.success).to.be.true;
					expect(Object.keys(probe!.config.sessions)).to.deep.equal([
						Client.prototype.calculateTokenHash(rawToken),
					]);
					done();
				});
			}));

		it("should check one password at a time per connection", () =>
			new Promise<void>((resolve) => {
				const compareSpy = sinon.spy(Helper.password, "compare");

				socket.on("auth:start", () => {
					for (let i = 0; i < 3; i++) {
						socket.emit("auth:perform", {user: "probe", password: "wrong"});
					}
				});
				socket.on("auth:failed", () => {
					setTimeout(() => {
						compareSpy.restore();
						expect(compareSpy.callCount).to.equal(1);
						resolve();
					}, 300);
				});
			}));

		it("should stop checking passwords after repeated failures", () =>
			new Promise<void>((resolve) => {
				const compareSpy = sinon.spy(Helper.password, "compare");
				let attempts = 0;

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", password: "wrong"});
				});
				socket.on("auth:failed", () => {
					attempts++;

					// Earlier tests may already have failed from this address
					if (compareSpy.callCount < attempts) {
						compareSpy.restore();
						expect(attempts).to.be.at.most(6);
						resolve();
						return;
					}

					socket.emit("auth:perform", {user: "probe", password: "wrong"});
				});
			}));
	});
});
