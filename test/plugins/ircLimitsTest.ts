import {expect} from "chai";
import sinon from "ts-sinon";
import Network from "../../server/models/network";
import {
	BoundedNetTransport,
	createLineGuard,
	newIrcBudget,
	parseWhoisHost,
} from "../../server/plugins/ircLimits";

const line = (command: string, params: string[], tags: Record<string, string> = {}) => ({
	command,
	params,
	tags,
});

function createNetwork(): any {
	const client = {idMsg: 1, emit() {}, config: {browser: {}}};
	const network: any = new Network({host: "irc.example.com"});
	network.createIrcFramework(client);
	return network;
}

describe("IRC limits", function () {
	describe("RPL_WHOISHOST", function () {
		it("finds the same host and address as irc-framework's expression", function () {
			const original = /.*@([^ ]+) ([^ ]+).*$/;

			for (const text of [
				"is connecting from *@host.example 192.0.2.1",
				"is connecting from ~user@2001:db8::1 2001:db8::1",
				"is connecting from user@host.example 192.0.2.1 extra",
				"nothing useful",
				"a@h1 1.2.3.4 b@c",
				"a@b@ c",
				"a@ b",
				"x@host  1.2.3.4",
				"@h i",
				"u@h i ",
			]) {
				const match = text.match(original);
				const expected = match ? {host: match[1], ip: match[2]} : null;
				expect(parseWhoisHost(text), text).to.deep.equal(expected);
			}
		});

		it("parses a long hostile line quickly through irc-framework", function () {
			const network = createNetwork();
			const whois: any[] = [];
			network.irc.on("whois", (event: any) => whois.push(event));

			const started = Date.now();
			network.irc.connection.addReadBuffer(
				":srv 378 me victim :is connecting from " + "a@".repeat(2000)
			);
			expect(Date.now() - started).to.be.below(1000);

			network.irc.connection.addReadBuffer(
				":srv 378 me victim :is connecting from *@host.example 192.0.2.1"
			);
			network.irc.connection.addReadBuffer(":srv 318 me victim :End of WHOIS");

			expect(whois).to.have.length(1);
			expect(whois[0]).to.include({
				actual_hostname: "host.example",
				actual_ip: "192.0.2.1",
			});
		});
	});

	describe("BoundedNetTransport", function () {
		function createTransport() {
			const transport: any = new BoundedNetTransport({});
			const lines: string[] = [];
			transport.incoming_buffer = Buffer.alloc(0);
			transport.encoding = "utf8";
			transport.socket = {
				destroyed: false,
				destroy() {
					this.destroyed = true;
				},
			};
			transport.on("line", (l: string) => lines.push(l));
			return {transport, lines};
		}

		it("is the transport every network connects with", function () {
			const network = createNetwork();
			expect(network.irc.options.transport).to.equal(BoundedNetTransport);
		});

		it("passes normal lines and closes on an unterminated long line", function () {
			const {transport, lines} = createTransport();

			transport.onSocketData(
				Buffer.from(":srv 001 me :hi\r\n:srv 002 me :x" + "y".repeat(8000))
			);
			transport.onSocketData(Buffer.from("\r\n"));
			expect(lines).to.have.length(2);
			expect(transport.socket.destroyed).to.equal(false);

			for (let i = 0; i < 3; i++) {
				transport.onSocketData(Buffer.alloc(8 * 1024, 0x61));
			}

			expect(transport.socket.destroyed).to.equal(true);
			expect(transport.incoming_buffer.length).to.equal(0);
		});

		it("closes on a long line that arrives in one chunk", function () {
			const {transport, lines} = createTransport();

			transport.onSocketData(
				Buffer.from(":srv PRIVMSG me :" + "a".repeat(20 * 1024) + "\r\n:srv PING x\r\n")
			);

			expect(lines).to.have.length(0);
			expect(transport.socket.destroyed).to.equal(true);
		});
	});

	describe("SASL SCRAM", function () {
		it("runs a few exchanges per connection, however often the server restarts one", function () {
			const client = {idMsg: 1, emit() {}, config: {browser: {}}};
			const network: any = new Network({
				host: "irc.example.com",
				sasl: "scram",
				saslAccount: "account",
				saslPassword: "password",
			});
			network.createIrcFramework(client);

			network.irc.raw = () => {};

			const created = sinon.spy(network, "createScram");

			const restart = () => {
				network.irc.connection.addReadBuffer(":srv CAP * ACK :sasl");
				network.irc.connection.addReadBuffer("AUTHENTICATE +");
			};

			for (let i = 0; i < 10; i++) {
				restart();
			}

			expect(created.callCount).to.equal(3);

			network.irc.emit("connecting");
			restart();
			expect(created.callCount).to.equal(4);
		});
	});

	describe("line guard", function () {
		const lower = (name: string) => name.toLowerCase();

		const quiet = () => {};

		const createAdmit = (warn: (text: string) => void = quiet) =>
			createLineGuard(lower, warn, newIrcBudget()).admit;

		// What irc-framework holds in batches and lists at the moment
		function holding(network: any) {
			const caches: Record<string, any> = network.irc.command_handler._caches;
			let batchBytes = 0;
			let bans = 0;
			let names = 0;

			for (const [key, cache] of Object.entries(caches)) {
				if (key.startsWith("batch.")) {
					for (const command of cache.commands ?? []) {
						batchBytes += JSON.stringify(command.params).length;
					}
				}

				bans += key.startsWith("banlist.") ? cache.bans?.length ?? 0 : 0;
				names += key.startsWith("names.") ? cache.members?.length ?? 0 : 0;
			}

			return {batchBytes, bans, names};
		}

		const feed = (network: any, lines: Iterable<string>) => {
			for (const raw of lines) {
				network.irc.connection.addReadBuffer(raw);
			}
		};

		const MiB = 1024 * 1024;
		const pad = "x".repeat(400);

		it("does not let a BATCH end held inside its own batch reset the byte count", function () {
			const network = createNetwork();
			feed(
				network,
				(function* () {
					yield ":srv BATCH +a chathistory #c";
					yield "@batch=a :srv BATCH -a";

					for (let i = 0; i < 45000; i++) {
						yield `@batch=a :n!u@h PRIVMSG #c :${pad}${i}`;
					}
				})()
			);

			expect(holding(network).batchBytes).to.be.below(16.2 * MiB);
		});

		it("counts a batch opened inside another batch once that batch has ended", function () {
			const network = createNetwork();
			feed(
				network,
				(function* () {
					yield ":srv BATCH +a netsplit";
					yield "@batch=a :srv BATCH +b chathistory #c";
					yield ":srv BATCH -a";

					for (let i = 0; i < 45000; i++) {
						yield `@batch=b :n!u@h PRIVMSG #c :${pad}${i}`;
					}
				})()
			);

			expect(holding(network).batchBytes).to.be.below(16.2 * MiB);
		});

		it("charges a multiline message joined inside history for its whole text", function () {
			const network = createNetwork();
			const part = "y".repeat(600);
			feed(
				network,
				(function* () {
					yield ":srv BATCH +a chathistory #c";

					for (let m = 0; m < 300; m++) {
						yield `@batch=a :n!u@h BATCH +m${m} draft/multiline #c`;

						for (let i = 0; i < 100; i++) {
							yield `@batch=m${m} :n!u@h PRIVMSG #c :${part}`;
						}

						yield `@batch=a :n!u@h BATCH -m${m}`;
					}
				})()
			);

			expect(holding(network).batchBytes).to.be.below(16.2 * MiB);
		});

		it("drops list entries that arrive inside a batch", function () {
			const network = createNetwork();
			feed(
				network,
				(function* () {
					for (let r = 0; r < 3; r++) {
						yield `:srv BATCH +b${r} x`;

						for (let i = 0; i < 1000; i++) {
							yield `@batch=b${r} :srv 367 me #d m${r}_${i}!*@* setter 1`;
						}

						yield `:srv BATCH -b${r}`;
					}
				})()
			);

			expect(holding(network).bans).to.equal(0);
		});

		it("drops replies inside a batch whose end comes outside it", function () {
			const network = createNetwork();
			feed(
				network,
				(function* () {
					for (let r = 0; r < 10; r++) {
						yield `:srv BATCH +b${r} x`;

						for (let i = 0; i < 200; i++) {
							yield `@batch=b${r} :srv 353 me = #e${r} :${"nick ".repeat(40)}`;
							yield `@batch=b${r} :srv 367 me #e${r} m${i}!*@* setter 1`;
						}

						yield `:srv 366 me #e${r} :End`;
						yield `:srv 368 me #e${r} :End`;
						yield `:srv BATCH -b${r}`;
					}
				})()
			);

			expect(holding(network)).to.deep.include({names: 0, bans: 0});
		});

		it("does not let an end inside a batch that never closes release a reply", function () {
			const network = createNetwork();
			feed(
				network,
				(function* () {
					yield ":srv BATCH +b x";

					for (let r = 0; r < 30; r++) {
						for (let i = 0; i < 1000; i++) {
							yield `:srv 353 me = #e :${"nick ".repeat(80)}`;
						}

						yield "@batch=b :srv 366 me #e :End";
					}
				})()
			);

			// 8 MiB of these lines hold about 1.6 million members; all 30 rounds are 2.4 million
			expect(holding(network).names).to.be.below(1.7e6);
		});

		it("keys WHOIS, WHOWAS and MONITOR replies as irc-framework does", function () {
			const network = createNetwork();
			const caches = () => Object.keys(network.irc.command_handler._caches).length;
			feed(
				network,
				(function* () {
					for (let i = 0; i < 1000; i++) {
						// "[" and "{" are one nick to the server, not to irc-framework's key
						yield `:srv 311 me n[${i} u h * :r`;
						yield `:srv 318 me n{${i} :End`;
						yield `:srv 732 t${i} :a,b`;
						yield ":srv 733 me :End";
						yield `:srv 406 me gone${i} :There was no such nickname`;
						yield `:srv 314 me was${i} u h * :r`;
						yield `:srv 318 me was${i} :End`;
					}
				})()
			);

			expect(caches()).to.be.at.most(64);
		});

		it("caps names, WHO and other replies a server never ends, and says so once", function () {
			const warnings: string[] = [];
			const admit = createAdmit((text) => warnings.push(text));
			const names = `:srv 353 me = #big :${"nick ".repeat(80)}`;
			let kept = 0;

			for (let i = 0; i < 40000; i++) {
				if (admit(line("353", ["me", "=", "#big", "nick ".repeat(80)]), names)) {
					kept++;
				}
			}

			expect(kept * names.length).to.be.within(7.9 * MiB, 8 * MiB);

			const who = line("352", ["me", "#c", "u", "h", "s", "n", "H", "0 r"]);
			expect(admit(who, "x".repeat(1000))).to.be.false;

			// An ended reply gives its room back
			expect(admit(line("366", ["me", "#big", "End"]), "x")).to.be.true;
			expect(admit(who, "x".repeat(1000))).to.be.true;

			for (let i = 0; i < 100; i++) {
				admit(line("311", ["me", `nick${i}`, "u", "h", "*", "r"]), "x");
			}

			expect(admit(line("311", ["me", "one-more", "u", "h", "*", "r"]), "x")).to.be.false;
			expect(warnings).to.have.lengthOf(1);
		});

		it("still completes ordinary NAMES, WHO, LIST, MOTD and WHOIS replies", function () {
			const network = createNetwork();
			const seen: string[] = [];
			const listed: any[] = [];
			network.irc.on("userlist", (e: any) => seen.push(`names ${e.users.length}`));
			network.irc.on("wholist", (e: any) => seen.push(`who ${e.users.length}`));
			network.irc.on("channel list", (e: any[]) => listed.push(...e));
			network.irc.on("motd", (e: any) =>
				seen.push(`motd ${String(e.motd).split("\n").length}`)
			);
			network.irc.on("whois", (e: any) => seen.push(`whois ${String(e.nick)}`));

			feed(
				network,
				(function* () {
					// A 30,000 member channel
					for (let i = 0; i < 1000; i++) {
						yield `:srv 353 me = #big :${Array.from(
							{length: 30},
							(_, n) => `u${i}_${n}`
						).join(" ")}`;
					}

					yield ":srv 366 me #big :End of /NAMES list.";

					for (let i = 0; i < 30000; i++) {
						yield `:srv 352 me #big ~u${i} host${i}.example.org irc.example.org u${i} H :0 Real Name`;
					}

					yield ":srv 315 me #big :End of /WHO list.";
					yield ":srv 321 me Channel :Users  Name";

					for (let i = 0; i < 50000; i++) {
						yield `:srv 322 me #c${i} 5 :topic ${i}`;
					}

					yield ":srv 323 me :End of /LIST";
					yield ":srv 375 me :- irc.example.org Message of the Day -";

					for (let i = 0; i < 500; i++) {
						yield `:srv 372 me :- line ${i}`;
					}

					yield ":srv 376 me :End of /MOTD command.";
					yield ":srv 311 me alice ~a host.example * :Alice";
					yield ":srv 319 me alice :#big #other";
					yield ":srv 318 me alice :End of /WHOIS list.";
				})()
			);

			expect(seen).to.deep.equal(["names 30000", "who 30000", "motd 501", "whois alice"]);
			expect(listed).to.have.lengthOf(50000);
		});

		it("warns once for a batch that went past its size, with the lines it dropped", function () {
			const warnings: string[] = [];
			const admit = createAdmit((text) => warnings.push(text));
			const raw = "x".repeat(1000);

			admit(line("BATCH", ["+big", "chathistory", "#chan"]), "BATCH");

			for (let i = 0; i < 20000; i++) {
				admit(line("PRIVMSG", ["#chan", "hi"], {batch: "big"}), raw);
			}

			admit(line("BATCH", ["-big"]), "BATCH");

			expect(warnings).to.have.lengthOf(1);
			expect(warnings[0]).to.include(
				`dropped ${20000 - Math.floor((16 * MiB) / 1000)} lines`
			);
			expect(warnings[0]).to.include("chathistory");
		});

		it("shares the byte budget among all of one user's networks", function () {
			const budget = newIrcBudget();
			const first = createLineGuard(lower, quiet, budget);
			const second = createLineGuard(lower, quiet, budget);
			const raw = "x".repeat(1000);
			let held = 0;

			for (const {admit} of [first, second]) {
				admit(line("BATCH", ["+big", "chathistory", "#chan"]), "BATCH");

				for (let i = 0; i < 10000; i++) {
					held += admit(line("PRIVMSG", ["#chan", "hi"], {batch: "big"}), raw) ? 1 : 0;
				}
			}

			expect(held).to.equal(Math.floor((16 * MiB) / 1000));

			first.release();
			second.release();
			expect(budget).to.deep.equal({batchBytes: 0, replyBytes: 0});
		});

		it("leaves every network room when another one has used the budget up", function () {
			const budget = newIrcBudget();
			const greedy = createLineGuard(lower, quiet, budget).admit;
			const honest = createLineGuard(lower, quiet, budget).admit;
			const raw = "x".repeat(1000);

			greedy(line("BATCH", ["+big", "chathistory", "#chan"]), "BATCH");

			for (let i = 0; i < 20000; i++) {
				greedy(line("PRIVMSG", ["#chan", "hi"], {batch: "big"}), raw);
				greedy(line("353", ["me", "=", "#big", "a b c"]), raw);
			}

			expect(budget.batchBytes).to.be.above(15 * MiB);
			expect(budget.replyBytes).to.be.above(7 * MiB);

			honest(line("BATCH", ["+page", "chathistory", "#chan"]), "BATCH");
			let held = 0;

			for (let i = 0; i < 2000; i++) {
				held += honest(line("PRIVMSG", ["#chan", "hi"], {batch: "page"}), raw) ? 1 : 0;
			}

			expect(held).to.equal(Math.floor(MiB / 1000));
			expect(honest(line("353", ["me", "=", "#chan", "a b c"]), raw)).to.be.true;
			expect(honest(line("311", ["me", "nick", "user", "host", "*", "real"]), raw)).to.be
				.true;
		});

		it("gives the budget back when a network disconnects or is removed", function () {
			const ircBudget = newIrcBudget();
			const client = {idMsg: 1, emit() {}, config: {browser: {}}, ircBudget};
			const networks: any[] = [0, 1].map(() => new Network({host: "irc.example.com"}));

			for (const network of networks) {
				network.createIrcFramework(client);
			}

			for (const network of networks) {
				feed(network, [
					":srv BATCH +a chathistory #c",
					`@batch=a :n!u@h PRIVMSG #c :${pad}`,
					`:srv 353 me = #c :${"nick ".repeat(40)}`,
				]);
			}

			expect(ircBudget.batchBytes).to.be.above(0);
			expect(ircBudget.replyBytes).to.be.above(0);

			networks[0].irc.emit("socket close");
			networks[1].destroy();

			expect(ircBudget).to.deep.equal({batchBytes: 0, replyBytes: 0});
			expect(Object.keys(networks[0].irc.command_handler._caches)).to.be.empty;
		});

		it("refuses batches past the open batch limit and frees them when they end", function () {
			const admit = createAdmit();
			const opened: boolean[] = [];

			for (let i = 0; i < 100; i++) {
				opened.push(admit(line("BATCH", [`+b${i}`, "t"]), "BATCH"));
			}

			expect(opened.filter(Boolean)).to.have.length(64);
			expect(admit(line("BATCH", ["-b0"]), "BATCH")).to.equal(true);
			expect(admit(line("BATCH", ["+again", "t"]), "BATCH")).to.equal(true);
			expect(admit(line("BATCH", ["+more", "t"]), "BATCH")).to.equal(false);
		});

		it("refuses batch lines past the held byte limit", function () {
			const admit = createAdmit();
			const raw = "x".repeat(1000);
			let held = 0;

			admit(line("BATCH", ["+big", "chathistory", "#chan"]), "BATCH");

			for (let i = 0; i < 20000; i++) {
				if (admit(line("PRIVMSG", ["#chan", "hi"], {batch: "big"}), raw)) {
					held++;
				}
			}

			expect(held).to.equal(Math.floor((16 * MiB) / 1000));

			// Ending the batch releases what it held
			admit(line("BATCH", ["-big"]), "BATCH");
			admit(line("BATCH", ["+next", "chathistory", "#chan"]), "BATCH");
			expect(admit(line("PRIVMSG", ["#chan", "hi"], {batch: "next"}), raw)).to.equal(true);
		});

		it("caps list entries held before the end of a list", function () {
			const admit = createAdmit();
			let kept = 0;

			for (let i = 0; i < 1500; i++) {
				if (admit(line("367", ["me", "#Chan", `m${i}!*@*`]), "")) {
					kept++;
				}
			}

			expect(kept).to.equal(1000);
			expect(admit(line("368", ["me", "#chan", "End"]), "")).to.equal(true);
			expect(admit(line("367", ["me", "#chan", "m!*@*"]), "")).to.equal(true);

			// A server cannot spread entries over endless lists either
			let lists = 0;

			for (let i = 0; i < 50; i++) {
				if (admit(line("346", ["me", `#c${i}`, "m!*@*"]), "")) {
					lists++;
				}
			}

			expect(lists).to.equal(19);
		});

		it("still delivers multiline messages, history and ban lists through irc-framework", function () {
			const network = createNetwork();
			const messages: any[] = [];
			const bans: any[] = [];
			network.irc.on("privmsg", (event: any) => messages.push(event));
			network.irc.on("banlist", (event: any) => bans.push(event));

			for (const raw of [
				":srv CAP * ACK :batch draft/multiline",
				":a!u@h BATCH +m1 draft/multiline #chan",
				"@batch=m1 :a!u@h PRIVMSG #chan :line one",
				"@batch=m1 :a!u@h PRIVMSG #chan :line two",
				":a!u@h BATCH -m1",
				":srv BATCH +h1 chathistory #chan",
				"@batch=h1 :b!u@h PRIVMSG #chan :old",
				":srv BATCH -h1",
			]) {
				network.irc.connection.addReadBuffer(raw);
			}

			for (let i = 0; i < 1200; i++) {
				network.irc.connection.addReadBuffer(`:srv 367 me #chan m${i}!*@* setter 1`);
			}

			network.irc.connection.addReadBuffer(":srv 368 me #chan :End of ban list");

			expect(messages.map((m) => String(m.message))).to.deep.equal([
				"line one\nline two",
				"old",
			]);
			expect(bans).to.have.length(1);
			expect(bans[0].bans).to.have.length(1000);
		});
	});
});
