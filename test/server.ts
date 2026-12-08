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
import Chan from "../server/models/chan";
import Msg from "../server/models/msg";
import {ChanType} from "../shared/types/chan";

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

			if (args.length > 0 && args[0].startsWith("Disconnecting a socket")) {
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

		it("should not send a reaction over the per-nick cap", () =>
			new Promise<void>((resolve) => {
				const sent: Record<string, string>[] = [];
				const chan = new Chan({name: "#caps", type: ChanType.CHANNEL});
				chan.messages = [new Msg({text: "hi", msgid: "m"} as any)];
				const network = {
					uuid: "caps-net",
					channels: [chan],
					serverOptions: {},
					irc: {
						network: {cap: {isEnabled: () => true}},
						user: {nick: "me"},
						tagmsg: (_target: string, tags: Record<string, string>) => sent.push(tags),
					},
				};
				let events = 0;

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					probe!.networks.push(network as any);

					for (let i = 0; i < 9; i++) {
						socket.emit("reaction:send", {
							target: chan.id,
							msgid: "m",
							reaction: `r${i}`,
						});
					}
				});
				socket.on("reaction", (data) => {
					if (++events < 9) {
						return;
					}

					probe!.networks.splice(probe!.networks.indexOf(network as any), 1);
					expect(sent).to.have.lengthOf(8);
					expect(data.reaction).to.equal("r8");
					expect(data.removed).to.be.true;
					resolve();
				});
			}));

		function limitsNetwork() {
			const chan = new Chan({name: "#limits", type: ChanType.CHANNEL});
			chan.messages = [new Msg({text: "hi"} as any)];
			return {chan, network: {uuid: "limits-net", channels: [chan], serverOptions: {}}};
		}

		it("should refuse input past the allowance and say so once", () =>
			new Promise<void>((resolve) => {
				const {chan, network} = limitsNetwork();
				const input = sinon.stub(Client.prototype, "input");
				// The allowance refills with time, however slow the machine
				const clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});
				const notices: string[] = [];

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					probe!.networks.push(network as any);

					for (let i = 0; i < 400; i++) {
						socket.emit("input", {target: chan.id, text: `line ${i}`});
					}

					socket.emit("sessions:get");
				});
				socket.on("msg", (data) => notices.push(data.msg.text));
				socket.on("sessions:list", () => {
					probe!.networks.splice(probe!.networks.indexOf(network as any), 1);
					input.restore();
					clock.restore();
					expect(input.callCount).to.equal(300);
					expect(input.firstCall.args[0].text).to.equal("line 0");
					expect(notices).to.have.lengthOf(1);
					expect(notices[0]).to.include("too quickly");
					resolve();
				});
			}));

		it("should count a paste by its lines", () =>
			new Promise<void>((resolve) => {
				const input = sinon.stub(Client.prototype, "input");

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					socket.emit("input", {target: -1, text: Array(250).fill("x").join("\n")});
					socket.emit("input", {target: -1, text: Array(100).fill("y").join("\n")});
					socket.emit("sessions:get");
				});
				socket.on("sessions:list", () => {
					input.restore();
					expect(input.args.map((args) => String(args[0].text).length)).to.deep.equal([
						499,
					]);
					resolve();
				});
			}));

		it("should disconnect a socket that floods the server", () =>
			new Promise<void>((resolve) => {
				const input = sinon.stub(Client.prototype, "input");
				const clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					for (let i = 0; i < 1000; i++) {
						socket.emit("input", {target: -1, text: "flood"});
					}
				});
				socket.on("disconnect", (reason) => {
					input.restore();
					clock.restore();
					expect(reason).to.equal("io server disconnect");
					expect(input.callCount).to.be.below(310);
					resolve();
				});
			}));

		it("should answer a second search while one runs without starting it", () =>
			new Promise<void>((resolve) => {
				let finish!: (value: any) => void;
				const search = sinon
					.stub(Client.prototype, "search")
					.callsFake(() => new Promise((done) => (finish = done)));
				const answers: {searchTerm: string; partial?: boolean}[] = [];
				const query = (searchTerm: string) => ({
					searchTerm,
					networkUuid: "n",
					channelName: "#c",
					offset: 0,
				});

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					socket.emit("search", query("first"));
					socket.emit("search", query("second"));
				});
				socket.on("search:results", (response) => {
					answers.push(response);

					if (answers.length === 1) {
						expect(answers[0]).to.deep.include({searchTerm: "second", partial: true});
						finish({...query("first"), results: [], pageSize: 0});
						return;
					}

					search.restore();
					expect(search.callCount).to.equal(1);
					expect(answers[1].searchTerm).to.equal("first");
					resolve();
				});
			}));

		it("should answer a second context request while one runs without starting it", () =>
			new Promise<void>((resolve) => {
				const context = sinon
					.stub(Client.prototype, "getContext")
					.callsFake(() => new Promise(() => {}));

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					socket.emit("msg:context", {target: 1, requestId: 1, dbId: 5} as any);
					socket.emit("msg:context", {target: 1, requestId: 2, dbId: 6} as any);
				});
				socket.on("msg:context", (response: any) => {
					context.restore();
					expect(context.callCount).to.equal(1);
					expect(response.requestId).to.equal(2);
					expect(response.messages).to.be.empty;
					expect(response.error).to.include("still loading");
					resolve();
				});
			}));

		it("should answer older history requests past the in-flight cap at once", () =>
			new Promise<void>((resolve) => {
				const {chan, network} = limitsNetwork();
				const later: ((history: any) => void)[] = [];
				const more = sinon.stub(Client.prototype, "more").callsFake((_data, reply) => {
					later.push(reply!);
					return null;
				});
				const answers: any[] = [];

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", token: rawToken});
				});
				socket.on("init", () => {
					probe!.networks.push(network as any);

					for (let i = 0; i < 4; i++) {
						socket.emit("more", {target: chan.id, lastId: -1});
					}

					socket.emit("sessions:get");
				});
				socket.on("sessions:list", () => {
					expect(more.callCount).to.equal(2);
					expect(answers).to.have.lengthOf(2);
					expect(answers[0]).to.deep.equal({
						chan: chan.id,
						messages: [],
						totalMessages: 1,
					});
					later.forEach((reply) =>
						reply({
							chan: chan.id,
							messages: [],
							totalMessages: 1,
							serverHistoryExhausted: true,
						})
					);
				});
				socket.on("more", (data) => {
					answers.push(data);

					if (answers.length === 4) {
						probe!.networks.splice(probe!.networks.indexOf(network as any), 1);
						more.restore();
						expect(answers[3].serverHistoryExhausted).to.be.true;
						resolve();
					}
				});
			}));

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

		it("should not let parallel connections each get the free attempts", () =>
			new Promise<void>((resolve) => {
				const compareSpy = sinon.spy(Helper.password, "compare");
				// The wait after the free attempts must not run out on a slow machine
				const clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});
				const sockets = Array.from({length: 10}, () =>
					io(webURL, {
						path: "/socket.io/",
						reconnection: false,
						transports: ["websocket"],
					})
				);
				let failed = 0;
				let throttled = 0;

				for (const s of sockets) {
					s.on("auth:start", () => {
						s.emit("auth:perform", {user: "burst", password: "wrong"});
					});
					s.on("auth:failed", (data?: {throttled?: boolean}) => {
						if (data?.throttled) {
							throttled++;
						}

						if (++failed === sockets.length) {
							compareSpy.restore();
							clock.restore();
							sockets.forEach((other) => other.close());
							expect(compareSpy.callCount).to.equal(5);
							expect(throttled).to.equal(5);
							resolve();
						}
					});
				}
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
				const clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});
				let attempts = 0;

				socket.on("auth:start", () => {
					socket.emit("auth:perform", {user: "probe", password: "wrong"});
				});
				socket.on("auth:failed", () => {
					attempts++;

					// Earlier tests may already have failed from this address
					if (compareSpy.callCount < attempts) {
						compareSpy.restore();
						clock.restore();
						expect(attempts).to.be.at.most(6);
						resolve();
						return;
					}

					socket.emit("auth:perform", {user: "probe", password: "wrong"});
				});
			}));

		const signIn = () =>
			socket.on("auth:start", () => {
				socket.emit("auth:perform", {user: "probe", token: rawToken});
			});

		it("should keep settings few and small", () =>
			new Promise<void>((resolve) => {
				signIn();
				socket.on("init", () => {
					probe!.config.clientSettings = {};
					socket.emit("setting:set", {name: "big", value: "x".repeat(70000)});
					socket.emit("setting:set", {name: "bad name", value: 1});

					for (let i = 0; i < 150; i++) {
						socket.emit("setting:set", {name: `s${i}`, value: i});
					}

					socket.emit("setting:set", {name: "s0", value: "changed"});
					socket.emit("sessions:get");
				});
				socket.on("sessions:list", () => {
					const settings = probe!.config.clientSettings;
					expect(settings).to.not.have.any.keys("big", "bad name", "s100");
					expect(Object.keys(settings)).to.have.lengthOf(100);
					expect(settings.s0).to.equal("changed");
					resolve();
				});
			}));

		it("should tell the browser when its push service is refused", () =>
			new Promise<void>((resolve) => {
				signIn();
				socket.on("init", () => {
					socket.emit("push:register", {
						endpoint: "http://169.254.169.254/latest/meta-data/",
						keys: {p256dh: "key", auth: "auth"},
					});
				});
				socket.on("push:refused", () => resolve());
			}));

		it("should refuse a new password longer than 72 bytes", () =>
			new Promise<void>((resolve) => {
				const hash = probe?.config.password;
				signIn();
				socket.on("init", () => {
					socket.emit("change-password", {
						old_password: password,
						new_password: "a".repeat(73),
						verify_password: "a".repeat(73),
					});
				});
				socket.on("change-password", (result) => {
					expect(result).to.deep.equal({success: false, error: "password_too_long"});
					expect(probe!.config.password).to.equal(hash);
					resolve();
				});
			}));

		it("should limit the sockets one user has open", async () => {
			// Sockets of earlier tests are detached a moment after they close
			await new Promise((resolve) => setTimeout(resolve, 200));

			await new Promise<void>((resolve) => {
				const before = Object.keys(probe?.attachedClients ?? {}).length;
				// A socket that is already gone does not take a place
				probe!.attachedClients.gone = {token: "", openChannel: -1};
				let browser = probe!.config.browser;
				const sockets = Array.from({length: 25}, () =>
					io(webURL, {
						path: "/socket.io/",
						reconnection: false,
						transports: ["websocket"],
					})
				);
				let inits = 0;
				let refused = 0;

				const settled = () => {
					if (inits + refused < sockets.length) {
						return;
					}

					delete probe!.attachedClients.gone;
					expect(inits).to.equal(20 - before);
					expect(refused).to.equal(25 - inits);
					expect(Object.keys(probe!.attachedClients)).to.have.lengthOf(20);
					sockets.forEach((s) => s.close());
					resolve();
				};

				for (const s of sockets) {
					s.on("auth:start", () =>
						s.emit("auth:perform", {user: "probe", token: rawToken})
					);
					s.on("init", () => {
						inits++;
						browser = probe!.config.browser;
						settled();
					});
					s.on("auth:refused", () => {
						refused++;
						// A refused socket leaves the account's browser details alone
						expect(probe!.config.browser).to.equal(browser);
						settled();
					});
				}
			});
		});

		it("should sign in once however many token frames arrive while it looks up the address", () =>
			new Promise<void>((resolve) => {
				const webirc = Config.values.webirc;
				Config.values.webirc = {"irc.example.com": "secret"} as any;
				let successes = 0;

				socket.on("auth:start", () => {
					for (let i = 0; i < 5; i++) {
						socket.emit("auth:perform", {user: "probe", token: rawToken});
					}
				});
				socket.on("auth:success", () => successes++);
				socket.on("init", () => {
					setTimeout(() => {
						Config.values.webirc = webirc;
						expect(successes).to.equal(1);
						resolve();
					}, 300);
				});
			}));

		it("should not fill the log with sign-in attempts that have no password", () =>
			new Promise<void>((resolve) => {
				const logged = () =>
					logWarnStub
						.getCalls()
						.filter((call) => String(call.args[0]).startsWith("Authentication without"))
						.length;
				const before = logged();
				let failed = 0;

				socket.on("auth:start", () => {
					for (let i = 0; i < 30; i++) {
						socket.emit("auth:perform", {user: "probe"});
					}
				});
				socket.on("auth:failed", () => {
					if (++failed === 30) {
						expect(logged() - before).to.be.at.most(10);
						resolve();
					}
				});
			}));

		it("should name sessions without their stored key and sign one out by that name", () =>
			new Promise<void>((resolve) => {
				const otherKey = "c".repeat(128);
				let lists = 0;
				signIn();
				socket.on("init", () => {
					probe!.config.sessions[otherKey] = {lastUse: 1} as any;
					socket.emit("sessions:get");
				});
				socket.on("sessions:list", (sessions: {current: boolean; token: string}[]) => {
					const keys = Object.keys(probe!.config.sessions);
					expect(sessions.some((s) => keys.includes(s.token))).to.be.false;

					if (++lists === 1) {
						socket.emit("sign-out", sessions.find((s) => !s.current)!.token);
						return;
					}

					expect(keys).to.not.include(otherKey);
					expect(sessions).to.have.lengthOf(keys.length);
					resolve();
				});
			}));

		for (const [reverseProxy, header, expected] of [
			[true, "http, https", true],
			[true, "https, http", false],
			[2, "https, http", true],
			[false, "https", false],
		] as const) {
			it(`should read X-Forwarded-Proto "${header}" with reverseProxy ${reverseProxy}`, () =>
				new Promise<void>((resolve) => {
					Config.values.reverseProxy = reverseProxy;

					const proxied = io(webURL, {
						path: "/socket.io/",
						reconnection: false,
						transports: ["websocket"],
						extraHeaders: {"X-Forwarded-Proto": header},
					});

					proxied.on("auth:start", () => {
						proxied.emit("auth:perform", {user: "probe", token: rawToken});
					});
					proxied.on("init", () => {
						Config.values.reverseProxy = false;
						proxied.close();
						expect(probe!.config.browser!.isSecure).to.equal(expected);
						resolve();
					});
				}));
		}
	});

	it("should log a repeated uncaught exception once a minute", async function () {
		if (!server.listening) {
			await new Promise((resolve) => server.once("listening", resolve));
		}

		const clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});
		const errorStub = sinon.stub(log, "error");
		const handler = process
			.listeners("uncaughtException")
			.find((l) => String(l).includes("Uncaught exception"))!;

		try {
			for (let i = 0; i < 6; i++) {
				if (i === 5) {
					expect(errorStub.callCount).to.equal(1);
					clock.tick(61 * 1000);
				}

				handler(new Error(`hostile input ${i}`), "uncaughtException");
			}

			expect(errorStub.callCount).to.equal(2);
			expect(String(errorStub.lastCall.args[0])).to.include("4 more");
		} finally {
			errorStub.restore();
			clock.restore();
		}
	});

	describe("sign-in throttle", function () {
		let clock: sinon.SinonFakeTimers;
		let throttle: typeof import("../server/server");

		beforeAll(async function () {
			throttle = await import("../server/server");
		});

		beforeEach(function () {
			clock = sinon.useFakeTimers({now: Date.now(), toFake: ["Date"]});
		});

		afterEach(function () {
			clock.restore();
		});

		const attempts = (ip: string, user: string, n: number) =>
			Array.from({length: n}, () => throttle.reserveAuthAttempt(ip, user));

		// Waits out each delay until it reaches its 15 minute cap.
		function pushToCap(ip: string, user: string) {
			attempts(ip, user, 5);

			for (let i = 0; i < 15; i++) {
				clock.tick(15 * 60 * 1000);
				throttle.reserveAuthAttempt(ip, user);
			}

			clock.tick(15 * 60 * 1000);
		}

		it("does not hand out a fresh burst once the delay is at its cap", function () {
			pushToCap("192.0.2.10", "capped");
			expect(attempts("192.0.2.10", "capped", 3)).to.deep.equal([true, false, false]);
			clock.tick(15 * 60 * 1000);
			expect(attempts("192.0.2.10", "capped", 2)).to.deep.equal([true, false]);
		});

		it("forgets a bucket left alone long enough", function () {
			pushToCap("192.0.2.11", "idle");
			clock.tick(16 * 60 * 1000);
			expect(attempts("192.0.2.11", "idle", 6)).to.deep.equal([
				true,
				true,
				true,
				true,
				true,
				false,
			]);
		});

		it("throttles a user name per address, in any case", function () {
			expect(attempts("192.0.2.12", "Alice", 5)).to.not.include(false);
			expect(throttle.reserveAuthAttempt("192.0.2.12", "alice")).to.be.false;
			expect(throttle.reserveAuthAttempt("192.0.2.12", "bob")).to.be.true;
			expect(throttle.reserveAuthAttempt("192.0.2.13", "alice")).to.be.true;
		});

		it("gives a successful sign-in its attempt back", function () {
			attempts("192.0.2.14", "carol", 4);
			throttle.settleAuthAttempt("192.0.2.14", "carol", true);
			expect(attempts("192.0.2.14", "carol", 5)).to.not.include(false);
		});

		it("throttles a whole address after more attempts across users", function () {
			const results = Array.from({length: 31}, (_, i) =>
				throttle.reserveAuthAttempt("192.0.2.15", `user${i}`)
			);
			expect(results.slice(0, 30)).to.not.include(false);
			expect(results[30]).to.be.false;
			expect(throttle.reserveAuthAttempt("192.0.2.16", "user0")).to.be.true;
		});

		it("buckets IPv6 by /64 but keeps IPv4-mapped addresses apart", function () {
			attempts("2001:db8:1:2::1", "dave", 5);
			expect(throttle.reserveAuthAttempt("2001:db8:1:2:ffff::9", "dave")).to.be.false;
			expect(throttle.reserveAuthAttempt("2001:db8:1:3::1", "dave")).to.be.true;

			attempts("::ffff:198.51.100.1", "erin", 5);
			expect(throttle.reserveAuthAttempt("::ffff:198.51.100.2", "erin")).to.be.true;
		});
	});
});
