import {expect} from "chai";
import {beforeAll, describe, it} from "vitest";

import Config from "../../../server/config";
import Msg from "../../../server/models/msg";
import Network from "../../../server/models/network";
import Chan from "../../../server/models/chan";
import {MessageType} from "../../../shared/types/msg";
import MariaDbMessageStorage, {useFullText} from "../../../server/plugins/messageStorage/mariadb";

// These tests need a live MariaDB. Point them at one with:
//   THELOUNGE_TEST_MARIADB=1 (plus the usual host/user/... env vars below)
// Without it the suite skips rather than failing, so it stays CI-safe.
const enabled = process.env.THELOUNGE_TEST_MARIADB === "1";

const testConfig = {
	host: process.env.MARIADB_HOST ?? "127.0.0.1",
	port: Number(process.env.MARIADB_PORT ?? 3306),
	user: process.env.MARIADB_USER ?? "thelounge",
	password: process.env.MARIADB_PASSWORD ?? "lounge-test-pw",
	database: process.env.MARIADB_DATABASE ?? "thelounge",
	connectionLimit: 4,
};

describe("useFullText", function () {
	it("uses fulltext once a token reaches the tokenizer minimum", function () {
		expect(useFullText("release")).to.be.true;
		expect(useFullText("abc")).to.be.true;
		// A long-enough word anywhere in the phrase is sufficient.
		expect(useFullText("a release")).to.be.true;
	});

	it("falls back to LIKE below innodb_ft_min_token_size", function () {
		expect(useFullText("hi")).to.be.false;
		expect(useFullText("a")).to.be.false;
		expect(useFullText("")).to.be.false;
	});
});

describe.skipIf(!enabled)("MariaDbMessageStorage", function () {
	const network = {uuid: "11111111-2222-3333-4444-555555555555"} as Network;
	const channel = {name: "#Test"} as Chan;
	let store: MariaDbMessageStorage;

	async function freshStore(user: string) {
		Config.values.mariadb = testConfig;
		const s = new MariaDbMessageStorage(user);
		s.enable();
		// deleteChannel awaits readiness internally, so this also serves as a
		// barrier for schema setup.
		await s.deleteChannel(network, channel);
		return s;
	}

	function message(text: string, time: number, type = MessageType.MESSAGE) {
		return new Msg({
			type,
			text,
			time: new Date(time),
			from: {nick: "bob", mode: ""},
		} as any);
	}

	beforeAll(async function () {
		store = await freshStore("alice");
	});

	it("stores and reads back a message", async function () {
		await store.index(network, channel, message("hello from mariadb", 1000));

		let id = 0;
		const messages = await store.getMessages(network, channel, () => id++);

		expect(messages).to.have.lengthOf(1);
		expect(messages[0].text).to.equal("hello from mariadb");
		expect(messages[0].type).to.equal(MessageType.MESSAGE);
		expect(messages[0].time.getTime()).to.equal(1000);
	});

	it("returns messages oldest first, honouring maxHistory", async function () {
		const original = Config.values.maxHistory;

		try {
			Config.values.maxHistory = 3;

			for (let i = 0; i < 10; i++) {
				await store.index(network, channel, message(`msg ${i}`, 2000 + i));
			}

			let id = 0;
			const messages = await store.getMessages(network, channel, () => id++);
			expect(messages.map((m) => m.text)).to.deep.equal(["msg 7", "msg 8", "msg 9"]);
		} finally {
			Config.values.maxHistory = original;
		}
	});

	it("finds messages with fulltext search", async function () {
		const res = await store.search({
			searchTerm: "mariadb",
			networkUuid: network.uuid,
			channelName: "",
			offset: 0,
		});

		expect(res.results.map((m) => m.text)).to.include("hello from mariadb");
	});

	it("returns a usable dbId so results can be jumped to", async function () {
		const res = await store.search({
			searchTerm: "mariadb",
			networkUuid: network.uuid,
			channelName: "",
			offset: 0,
		});

		const hit = res.results.find((m) => m.text === "hello from mariadb");
		expect(hit, "search hit").to.not.be.undefined;
		expect(hit!.dbId, "dbId on search result").to.be.a("number");
	});

	it("fetches the window of messages around a hit", async function () {
		const res = await store.search({
			searchTerm: "msg",
			networkUuid: network.uuid,
			channelName: "",
			offset: 0,
		});
		// pick a hit in the middle of the run so there is context on both sides
		const anchor = res.results.find((m) => m.text === "msg 5");
		expect(anchor, "anchor message").to.not.be.undefined;

		let id = 0;
		const around = await store.getMessagesAround(
			network,
			channel,
			{id: anchor!.dbId!},
			2,
			2,
			() => id++
		);

		expect(around.map((m) => m.text)).to.deep.equal([
			"msg 3",
			"msg 4",
			"msg 5",
			"msg 6",
			"msg 7",
		]);
	});

	it("clamps the context window at the start of a channel", async function () {
		const res = await store.search({
			searchTerm: "msg",
			networkUuid: network.uuid,
			channelName: "",
			offset: 0,
		});
		const anchor = res.results.find((m) => m.text === "msg 0");

		let id = 0;
		const around = await store.getMessagesAround(
			network,
			channel,
			{id: anchor!.dbId!},
			5,
			1,
			() => id++
		);

		// Nothing before "msg 0" in this channel except the very first message.
		expect(around.map((m) => m.text)).to.deep.equal(["hello from mariadb", "msg 0", "msg 1"]);
	});

	it("keeps users isolated even though they share one database", async function () {
		const other = await freshStore("mallory");

		try {
			await other.index(network, channel, message("mallory's secret", 9999));

			let id = 0;
			const mine = await store.getMessages(network, channel, () => id++);
			expect(mine.map((m) => m.text)).to.not.include("mallory's secret");

			id = 0;
			const theirs = await other.getMessages(network, channel, () => id++);
			expect(theirs.map((m) => m.text)).to.deep.equal(["mallory's secret"]);

			// Search must not leak across users either.
			const leaked = await store.search({
				searchTerm: "secret",
				networkUuid: network.uuid,
				channelName: "",
				offset: 0,
			});
			expect(leaked.results).to.be.empty;
		} finally {
			await other.deleteChannel(network, channel);
			await other.close();
		}
	});

	it("deletes a channel's messages", async function () {
		await store.deleteChannel(network, channel);

		let id = 0;
		const messages = await store.getMessages(network, channel, () => id++);
		expect(messages).to.be.empty;
	});

	it("closes cleanly", async function () {
		await store.close();
		expect(store.isEnabled).to.be.false;
	});
});
