import {expect} from "chai";
import util from "../util";
import tagmsg from "../../server/plugins/irc-events/tagmsg";
import Chan from "../../server/models/chan";
import {ChanType} from "../../shared/types/chan";

describe("tagmsg handler", function () {
	let irc: any;
	let network: ReturnType<typeof util.createNetwork>;
	let client: any;

	beforeEach(function () {
		client = util.createClient();
		irc = Object.assign(util.createClient(), {
			user: {nick: "test-user"},
		});
		network = util.createNetwork();
		network.channels[0].type = ChanType.CHANNEL;

		tagmsg.call(client, irc, network as any);
	});

	function emitTagmsg(overrides: Record<string, any> = {}) {
		irc.emit("tagmsg", {
			nick: "other-user",
			ident: "ident",
			hostname: "example.com",
			target: "#test-channel",
			tags: {},
			...overrides,
		});
	}

	it("should ignore tagmsg from self", function () {
		let emitted = false;

		client.on("typing", () => {
			emitted = true;
		});

		emitTagmsg({nick: "test-user", tags: {"+typing": "active"}});
		expect(emitted).to.be.false;
	});

	it("should ignore tagmsg for unknown channels", function () {
		let emitted = false;

		client.on("typing", () => {
			emitted = true;
		});

		emitTagmsg({target: "#unknown-channel", tags: {"+typing": "active"}});
		expect(emitted).to.be.false;
	});

	it("should ignore ignored users", function () {
		network.ignoreList = [
			{
				nick: "ignored-*",
				ident: "*",
				hostname: "*",
				when: 0,
			},
		];

		let emitted = false;

		client.on("typing", () => {
			emitted = true;
		});

		emitTagmsg({nick: "ignored-user", tags: {"+typing": "active"}});
		expect(emitted).to.be.false;
	});

	it("should ignore non-channel and non-query types", function () {
		const special = new Chan({name: "#special", type: ChanType.SPECIAL});
		network.channels.push(special);

		let emitted = false;

		client.on("typing", () => {
			emitted = true;
		});

		emitTagmsg({target: "#special", tags: {"+typing": "active"}});
		expect(emitted).to.be.false;
	});

	it("should redirect PM target to sender nick", () =>
		new Promise<void>((resolve) => {
			const query = new Chan({name: "other-user", type: ChanType.QUERY});
			network.channels.push(query);

			client.on("typing", function (data: any) {
				expect(data.chan).to.equal(query.id);
				resolve();
			});

			emitTagmsg({target: "test-user", tags: {"+typing": "active"}});
		}));

	it("should ignore tagmsg without recognized tags", function () {
		let emitted = false;

		client.on("typing", () => {
			emitted = true;
		});

		emitTagmsg({tags: {"some-other-tag": "value"}});
		expect(emitted).to.be.false;
	});

	describe("reactions", function () {
		let stored: string[];

		beforeEach(function () {
			stored = [];
			client.messageProvider = {
				addReaction(_n: any, _c: any, r: any, requireMessage?: boolean) {
					stored.push(
						`add ${r.target} ${r.nick} ${r.reaction}${
							requireMessage ? " if stored" : ""
						}`
					);
					// Only "old-msg" is in storage
					return Promise.resolve(!requireMessage || r.target === "old-msg");
				},
				removeReaction(_n: any, _c: any, target: string, nick: string, r: string) {
					stored.push(`remove ${target} ${nick} ${r}`);
					return Promise.resolve();
				},
			};
		});

		const react = (tags: Record<string, string>) =>
			emitTagmsg({tags: {"+reply": "old-msg", ...tags}});

		it("stores and relays a reaction to a stored message that is no longer in memory", async function () {
			let relayed = 0;
			client.on("reaction", () => relayed++);

			react({"+draft/react": "👍"});
			react({"+draft/unreact": "👍"});
			await new Promise((resolve) => setImmediate(resolve));

			expect(stored).to.deep.equal([
				"add old-msg other-user 👍 if stored",
				"remove old-msg other-user 👍",
			]);
			expect(relayed).to.equal(2);
		});

		it("neither stores nor relays a reaction to a message that does not exist", async function () {
			let relayed = 0;
			client.on("reaction", () => relayed++);

			for (let i = 0; i < 100; i++) {
				emitTagmsg({tags: {"+reply": `invented${i}`, "+draft/react": "👍"}});
			}

			await new Promise((resolve) => setImmediate(resolve));

			expect(relayed).to.equal(0);
			expect(stored.every((entry) => entry.endsWith(" if stored"))).to.be.true;
		});

		it("drops a reaction over the per-nick cap", function () {
			network.getChannel("#test-channel")!.messages = [
				{msgid: "old-msg", reactions: []} as any,
			];

			for (let i = 0; i < 9; i++) {
				react({"+draft/react": `r${i}`});
			}

			expect(stored).to.have.lengthOf(8);
		});
	});

	describe("+typing", function () {
		it("should emit typing event for +typing tag", () =>
			new Promise<void>((resolve) => {
				client.on("typing", function (data: any) {
					expect(data.nick).to.equal("other-user");
					expect(data.status).to.equal("active");
					expect(data.chan).to.equal(network.channels[0].id);
					expect(data.network).to.equal(network.uuid);
					resolve();
				});

				emitTagmsg({tags: {"+typing": "active"}});
			}));

		it("should support all valid typing statuses", () =>
			new Promise<void>((resolve) => {
				const statuses: string[] = [];

				client.on("typing", function (data: any) {
					statuses.push(data.status);

					if (statuses.length === 3) {
						expect(statuses).to.deep.equal(["active", "paused", "done"]);
						resolve();
					}
				});

				emitTagmsg({tags: {"+typing": "active"}});
				emitTagmsg({tags: {"+typing": "paused"}});
				emitTagmsg({tags: {"+typing": "done"}});
			}));

		it("should ignore invalid typing statuses", function () {
			let emitted = false;

			client.on("typing", () => {
				emitted = true;
			});

			emitTagmsg({tags: {"+typing": "invalid"}});
			expect(emitted).to.be.false;
		});
	});
});
