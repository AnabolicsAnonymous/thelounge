import fs from "fs";
import path from "path";
import {expect} from "vitest";
import sinon from "ts-sinon";
import util from "../util";
import log from "../../server/log";
import Msg from "../../server/models/msg";
import {MessageType} from "../../shared/types/msg";
import Config from "../../server/config";
import MessageStorage, {
	currentSchemaVersion,
	getMessagesQuery,
	migrations,
	necessaryMigrations,
	rollbacks,
} from "../../server/plugins/messageStorage/sqlite";
import {DatabaseSync} from "node:sqlite";
import {DeletionRequest} from "../../server/plugins/messageStorage/types";

const orig_schema = [
	// Schema version #1
	// DO NOT CHANGE THIS IN ANY WAY, it's needed to properly test migrations
	"CREATE TABLE IF NOT EXISTS options (name TEXT, value TEXT, CONSTRAINT name_unique UNIQUE (name))",
	"CREATE TABLE IF NOT EXISTS messages (network TEXT, channel TEXT, time INTEGER, type TEXT, msg TEXT)",
	"CREATE INDEX IF NOT EXISTS network_channel ON messages (network, channel)",
	"CREATE INDEX IF NOT EXISTS time ON messages (time)",
];

const v1_schema_version = 1520239200;

const v1_dummy_messages = [
	{
		network: "8f650427-79a2-4950-b8af-94088b61b37c",
		channel: "##linux",
		time: 1594845354280,
		type: "message",
		msg: '{"from":{"mode":"","nick":"rascul"},"text":"db on a flash drive doesn\'t sound very nice though","self":false,"highlight":false,"users":[]}',
	},
	{
		network: "8f650427-79a2-4950-b8af-94088b61b37c",
		channel: "##linux",
		time: 1594845357234,
		type: "message",
		msg: '{"from":{"mode":"","nick":"GrandPa-G"},"text":"that\'s the point of changing to make sure.","self":false,"highlight":false,"users":[]}',
	},
	{
		network: "8f650427-79a2-4950-b8af-94088b61b37c",
		channel: "#pleroma-dev",
		time: 1594845358464,
		type: "message",
		msg: '{"from":{"mode":"@","nick":"rinpatch"},"text":"it\'s complicated","self":false,"highlight":false,"users":[]}',
	},
];

describe("SQLite migrations", function () {
	let db: DatabaseSync;

	beforeAll(function () {
		db = new DatabaseSync(":memory:");

		for (const stmt of orig_schema) {
			db.exec(stmt);
		}

		const insert = db.prepare(
			"INSERT INTO messages(network, channel, time, type, msg) VALUES(?, ?, ?, ?, ?)"
		);

		for (const msg of v1_dummy_messages) {
			insert.run(msg.network, msg.channel, msg.time, msg.type, msg.msg);
		}
	});

	afterAll(function () {
		db.close();
	});

	it("has a down migration for every migration", function () {
		expect(migrations.length).to.eq(rollbacks.length);
		expect(migrations.map((m) => m.version)).to.have.ordered.members(
			rollbacks.map((r) => r.version)
		);
	});

	it("has working up-migrations", function () {
		const to_execute = necessaryMigrations(v1_schema_version);
		expect(to_execute.length).to.eq(migrations.length);
		db.exec("BEGIN EXCLUSIVE TRANSACTION");

		for (const stmt of to_execute.map((m) => m.stmts).flat()) {
			db.exec(stmt);
		}

		db.exec("COMMIT TRANSACTION");
	});

	it("migrated database serves getMessages from the index", function () {
		const plan = db
			.prepare(`EXPLAIN QUERY PLAN ${getMessagesQuery}`)
			.all("8f650427-79a2-4950-b8af-94088b61b37c", "##linux", 100) as {detail: string}[];

		const details = plan.map((row) => row.detail).join("\n");
		expect(details).to.include("USING INDEX network_channel_time");
		expect(details).to.not.include("TEMP B-TREE");
	});

	it("has working down-migrations", function () {
		db.exec("BEGIN EXCLUSIVE TRANSACTION");

		for (const rollback of rollbacks.slice().reverse()) {
			if (rollback.rollback_forbidden) {
				throw Error(
					"Try to write a down migration, if you really can't, flip this to a break"
				);
			}

			for (const stmt of rollback.stmts) {
				db.exec(stmt);
			}
		}

		db.exec("COMMIT TRANSACTION");
	});
});

describe("SQLite unit tests", function () {
	let store: MessageStorage;

	beforeEach(function () {
		store = new MessageStorage("testUser");
		store._enable(":memory:");
	});

	afterEach(async function () {
		await store.close();
	});

	it("deletes messages when asked to", async function () {
		const baseDate = new Date();

		const net = {uuid: "testnet"} as any;
		const chan = {name: "#channel"} as any;

		for (let i = 0; i < 14; ++i) {
			await store.index(
				net,
				chan,
				new Msg({
					time: dateAddDays(baseDate, -i),
					text: `msg ${i}`,
				})
			);
		}

		const limit = 1;
		const delReq: DeletionRequest = {
			messageTypes: [MessageType.MESSAGE],
			limit: limit,
			olderThanDays: 2,
		};

		let deleted = store.deleteMessages(delReq);
		expect(deleted).to.equal(limit, "number of deleted messages doesn't match");

		let id = 0;
		let messages = await store.getMessages(net, chan, () => id++);
		expect(messages.find((m) => m.text === "msg 13")).to.be.undefined; // oldest gets deleted first

		// let's test if it properly cleans now
		delReq.limit = 100;
		deleted = store.deleteMessages(delReq);
		expect(deleted).to.equal(11, "number of deleted messages doesn't match");
		messages = await store.getMessages(net, chan, () => id++);
		expect(messages.map((m) => m.text)).to.have.ordered.members(["msg 1", "msg 0"]);
	});

	it("deletes only the types it should", async function () {
		const baseDate = new Date();

		const net = {uuid: "testnet"} as any;
		const chan = {name: "#channel"} as any;

		for (let i = 0; i < 6; ++i) {
			await store.index(
				net,
				chan,
				new Msg({
					time: dateAddDays(baseDate, -i),
					text: `msg ${i}`,
					type: [
						MessageType.ACTION,
						MessageType.AWAY,
						MessageType.JOIN,
						MessageType.PART,
						MessageType.KICK,
						MessageType.MESSAGE,
					][i],
				})
			);
		}

		const delReq: DeletionRequest = {
			messageTypes: [MessageType.ACTION, MessageType.JOIN, MessageType.KICK],
			limit: 100, // effectively no limit
			olderThanDays: 0,
		};

		let deleted = store.deleteMessages(delReq);
		expect(deleted).to.equal(3, "number of deleted messages doesn't match");

		let id = 0;
		let messages = await store.getMessages(net, chan, () => id++);
		expect(messages.map((m) => m.type)).to.have.ordered.members([
			MessageType.MESSAGE,
			MessageType.PART,
			MessageType.AWAY,
		]);

		delReq.messageTypes = [
			MessageType.JOIN, // this is not in the remaining set, just here as a dummy
			MessageType.PART,
			MessageType.MESSAGE,
		];
		deleted = store.deleteMessages(delReq);
		expect(deleted).to.equal(2, "number of deleted messages doesn't match");
		messages = await store.getMessages(net, chan, () => id++);
		expect(messages.map((m) => m.type)).to.have.ordered.members([MessageType.AWAY]);
	});
});

describe("SQLite Message Storage", function () {
	const expectedPath = path.join(Config.getHomePath(), "logs", "testUser.sqlite3");
	let store: MessageStorage;

	beforeAll(function () {
		store = new MessageStorage("testUser");

		// Delete database file from previous test run
		if (fs.existsSync(expectedPath)) {
			fs.unlinkSync(expectedPath);
		}
	});

	afterAll(function () {
		// After tests run, remove the logs folder
		// so we return to the clean state
		fs.unlinkSync(expectedPath);
		fs.rmdirSync(path.join(Config.getHomePath(), "logs"));
	});

	it("should create database file", function () {
		expect(store.isEnabled).to.be.false;
		expect(fs.existsSync(expectedPath)).to.be.false;

		store.enable();
		expect(store.isEnabled).to.be.true;
	});

	it("should resolve an empty array when disabled", async function () {
		store.isEnabled = false;
		const messages = await store.getMessages(null as any, null as any, null as any);
		expect(messages).to.be.empty;
		store.isEnabled = true;
	});

	it("should insert schema version to options table", function () {
		const row = store.database
			.prepare("SELECT value FROM options WHERE name = 'schema_version'")
			.get() as {value: string};
		expect(row.value).to.equal(currentSchemaVersion.toString());
	});

	it("should insert migrations", function () {
		const row = store.database
			.prepare("SELECT id, version FROM migrations WHERE version = ?")
			.get(currentSchemaVersion) as {id: number; version: number} | undefined;
		expect(row).to.not.be.undefined;
	});

	it("should store a message", async function () {
		await store.index(
			{
				uuid: "this-is-a-network-guid",
			} as any,
			{
				name: "#thisISaCHANNEL",
			} as any,
			new Msg({
				time: 123456789,
				text: "Hello from sqlite world!",
			} as any)
		);
	});

	it("should retrieve previously stored message", async function () {
		let msgid = 0;
		const messages = await store.getMessages(
			{
				uuid: "this-is-a-network-guid",
			} as any,
			{
				name: "#thisisaCHANNEL",
			} as any,
			() => msgid++
		);
		expect(messages).to.have.lengthOf(1);
		const msg = messages[0];
		expect(msg.text).to.equal("Hello from sqlite world!");
		expect(msg.type).to.equal(MessageType.MESSAGE);
		expect(msg.time.getTime()).to.equal(123456789);
	});

	it("should retrieve latest LIMIT messages in order", async function () {
		const originalMaxHistory = Config.values.maxHistory;

		try {
			Config.values.maxHistory = 2;

			for (let i = 0; i < 200; ++i) {
				await store.index(
					{uuid: "retrieval-order-test-network"} as any,
					{name: "#channel"} as any,
					new Msg({
						time: 123456789 + i,
						text: `msg ${i}`,
					} as any)
				);
			}

			let msgId = 0;
			const messages = await store.getMessages(
				{uuid: "retrieval-order-test-network"} as any,
				{name: "#channel"} as any,
				() => msgId++
			);
			expect(messages).to.have.lengthOf(2);
			expect(messages.map((i_1) => i_1.text)).to.deep.equal(["msg 198", "msg 199"]);
		} finally {
			Config.values.maxHistory = originalMaxHistory;
		}
	});

	it("getMessages uses the index instead of sorting the whole channel", function () {
		// #5103
		const plan = store.database
			.prepare(`EXPLAIN QUERY PLAN ${getMessagesQuery}`)
			.all("retrieval-order-test-network", "#channel", 10000) as {detail: string}[];

		const details = plan.map((row) => row.detail).join("\n");
		expect(details).to.include("USING INDEX network_channel_time");
		expect(details).to.not.include("TEMP B-TREE");
	});

	it("should search messages", async function () {
		const originalMaxHistory = Config.values.maxHistory;

		try {
			Config.values.maxHistory = 2;

			const search = await store.search({
				searchTerm: "msg",
				networkUuid: "retrieval-order-test-network",
				channelName: "",
				offset: 0,
			});
			expect(search.results).to.have.lengthOf(100);
			const expectedMessages: string[] = [];

			for (let i = 100; i < 200; ++i) {
				expectedMessages.push(`msg ${i}`);
			}

			expect(search.results.map((i_1) => i_1.text)).to.deep.equal(expectedMessages);
		} finally {
			Config.values.maxHistory = originalMaxHistory;
		}
	});

	it("should search messages with escaped wildcards", async function () {
		async function assertResults(query: string, expected: string[]) {
			const search = await store.search({
				searchTerm: query,
				networkUuid: "this-is-a-network-guid2",
				channelName: "",
				offset: 0,
			});
			expect(search.results.map((i) => i.text)).to.deep.equal(expected);
		}

		const originalMaxHistory = Config.values.maxHistory;

		try {
			Config.values.maxHistory = 3;

			await store.index(
				{uuid: "this-is-a-network-guid2"} as any,
				{name: "#channel"} as any,
				new Msg({
					time: 123456790,
					text: `foo % bar _ baz`,
				} as any)
			);

			await store.index(
				{uuid: "this-is-a-network-guid2"} as any,
				{name: "#channel"} as any,
				new Msg({
					time: 123456791,
					text: `foo bar x baz`,
				} as any)
			);

			await store.index(
				{uuid: "this-is-a-network-guid2"} as any,
				{name: "#channel"} as any,
				new Msg({
					time: 123456792,
					text: `bar @ baz`,
				} as any)
			);

			await assertResults("foo", ["foo % bar _ baz", "foo bar x baz"]);

			// A query that is nothing but punctuation has no full-text tokens, so
			// nothing can match it, and it never turns into a scan of every row.
			await assertResults("%", []);
			await assertResults("_", []);
			await assertResults("@", []);
			await assertResults("%%", []);
			await assertResults("@%", []);

			// Full-text search tokenises on punctuation, so this is the phrase
			// "foo bar" and matches both messages. The old LIKE implementation
			// compared the '%' literally and matched only the first. Deliberate
			// change: word search is what makes this fast, and it is the same
			// behaviour the FTS-backed clients (soju, halloy) already give.
			await assertResults("foo % bar ", ["foo % bar _ baz", "foo bar x baz"]);

			// Adjacency still matters: "bar _ baz" is the phrase "bar baz". It
			// matches both messages where those tokens sit next to each other once
			// punctuation is dropped, but not "foo bar x baz", where "x" separates
			// them.
			await assertResults("bar _ baz", ["foo % bar _ baz", "bar @ baz"]);
		} finally {
			Config.values.maxHistory = originalMaxHistory;
		}
	});

	it("should answer an emoji search at once, with the page that shows no results", async function () {
		// The full-text index splits text on emoji, so it holds nothing to match them
		const prepare = sinon.spy(store.database, "prepare");

		try {
			const search = await store.search({
				searchTerm: "👍🎉",
				networkUuid: "retrieval-order-test-network",
				channelName: "",
				offset: 0,
			});

			expect(search.results).to.deep.equal([]);
			expect(search.pageSize).to.equal(0);
			expect(prepare.called).to.be.false;
		} finally {
			prepare.restore();
		}
	});

	it("should answer a search with a malformed network id with an empty page", async function () {
		const warn = sinon.stub(log, "warn");
		const prepare = sinon.spy(store.database, "prepare");

		try {
			for (const networkUuid of ['x"(', "a b", "a*", "retrieval-order-test-network)"]) {
				const search = await store.search({
					searchTerm: "msg",
					networkUuid,
					channelName: "",
					offset: 0,
				});
				expect(search.results).to.deep.equal([]);
				expect(search.pageSize).to.equal(0);
			}

			expect(warn.called).to.be.false;
			expect(prepare.called).to.be.false;
		} finally {
			warn.restore();
			prepare.restore();
		}
	});

	it("should be able to downgrade", function () {
		for (const rollback of rollbacks.slice().reverse()) {
			if (rollback.rollback_forbidden) {
				throw Error(
					"Try to write a down migration, if you really can't, flip this to a break"
				);
			}

			const new_version = store.downgrade_to(rollback.version);
			expect(new_version).to.equal(rollback.version);
		}
	});

	it("should close database", async function () {
		await store.close();
		expect(fs.existsSync(expectedPath)).to.be.true;
	});
});

describe("SQLite reactions", function () {
	let store: MessageStorage;
	const net = {uuid: "reaction-net"} as any;
	const chan = {name: "#Reactions"} as any;

	beforeEach(function () {
		store = new MessageStorage("testUser");
		store._enable(":memory:");
	});

	afterEach(async function () {
		await store.close();
	});

	it("stores a reaction and reads it back keyed by message", async function () {
		await store.addReaction(net, chan, {
			target: "msgid-1",
			reaction: "\u{1F525}",
			nick: "alice",
			time: 1000,
		});

		const byTarget = await store.getReactions(net, chan, ["msgid-1"]);
		expect(byTarget.get("msgid-1")).to.have.lengthOf(1);
		expect(byTarget.get("msgid-1")![0].nick).to.equal("alice");
		expect(byTarget.get("msgid-1")![0].reaction).to.equal("\u{1F525}");
	});

	it("is idempotent: reacting twice with the same emoji counts once", async function () {
		for (let i = 0; i < 3; i++) {
			await store.addReaction(net, chan, {
				target: "msgid-1",
				reaction: "\u{1F44D}",
				nick: "alice",
				time: 1000 + i,
			});
		}

		const byTarget = await store.getReactions(net, chan, ["msgid-1"]);
		expect(byTarget.get("msgid-1")).to.have.lengthOf(1);
	});

	it("keeps different nicks and different emoji apart", async function () {
		await store.addReaction(net, chan, {target: "m", reaction: "a", nick: "alice", time: 1});
		await store.addReaction(net, chan, {target: "m", reaction: "a", nick: "bob", time: 2});
		await store.addReaction(net, chan, {target: "m", reaction: "b", nick: "alice", time: 3});

		const byTarget = await store.getReactions(net, chan, ["m"]);
		expect(byTarget.get("m")).to.have.lengthOf(3);
	});

	it("returns reactions oldest first, which is the display order", async function () {
		await store.addReaction(net, chan, {target: "m", reaction: "b", nick: "bob", time: 200});
		await store.addReaction(net, chan, {target: "m", reaction: "a", nick: "alice", time: 100});

		const list = (await store.getReactions(net, chan, ["m"])).get("m")!;
		expect(list.map((r) => r.reaction)).to.deep.equal(["a", "b"]);
	});

	it("removes only the one reaction asked for", async function () {
		await store.addReaction(net, chan, {target: "m", reaction: "a", nick: "alice", time: 1});
		await store.addReaction(net, chan, {target: "m", reaction: "b", nick: "alice", time: 2});

		await store.removeReaction(net, chan, "m", "alice", "a");

		const list = (await store.getReactions(net, chan, ["m"])).get("m")!;
		expect(list.map((r) => r.reaction)).to.deep.equal(["b"]);
	});

	it("removing something that was never there is not an error", async function () {
		await store.removeReaction(net, chan, "nope", "nobody", "x");
		const byTarget = await store.getReactions(net, chan, ["nope"]);
		expect(byTarget.size).to.equal(0);
	});

	it("scopes reactions to a channel", async function () {
		await store.addReaction(net, chan, {target: "m", reaction: "a", nick: "alice", time: 1});

		const other = await store.getReactions(net, {name: "#elsewhere"} as any, ["m"]);
		expect(other.size).to.equal(0);
	});

	it("groups a large batch of ids without truncating", async function () {
		for (let i = 0; i < 50; i++) {
			await store.addReaction(net, chan, {
				target: "msg-" + i,
				reaction: "x",
				nick: "alice",
				time: i,
			});
		}

		const ids = Array.from({length: 50}, (_, i) => "msg-" + i);
		const byTarget = await store.getReactions(net, chan, ids);
		expect(byTarget.size).to.equal(50);
	});

	it("returns nothing for an empty id list rather than querying", async function () {
		const byTarget = await store.getReactions(net, chan, []);
		expect(byTarget.size).to.equal(0);
	});

	it("caps reactions per message and per nick", async function () {
		for (let i = 0; i < 80; i++) {
			await store.addReaction(net, chan, {
				target: "flood",
				reaction: `r${i}`,
				nick: `n${i % 40}`,
				time: i,
			});
		}

		for (let i = 0; i < 20; i++) {
			await store.addReaction(net, chan, {
				target: "solo",
				reaction: `r${i}`,
				nick: "spammer",
				time: i,
			});
		}

		const byTarget = await store.getReactions(net, chan, ["flood", "solo"]);
		expect(byTarget.get("flood")).to.have.lengthOf(64);
		expect(byTarget.get("solo")).to.have.lengthOf(8);
	});

	it("stores a reaction that must point at a stored message only when it does", async function () {
		await store.index(net, chan, new Msg({time: new Date(), text: "hi", msgid: "real"} as any));
		const react = (target: string) =>
			store.addReaction(net, chan, {target, reaction: "+", nick: "bob", time: 1}, true);

		expect(await react("real")).to.be.true;
		expect(await react("real")).to.be.false;
		expect(await react("invented")).to.be.false;

		const byTarget = await store.getReactions(net, chan, ["real", "invented"]);
		expect(byTarget.get("real")).to.have.lengthOf(1);
		expect(byTarget.has("invented")).to.be.false;
	});

	it("keeps reactions whose msgid a surviving message still carries", async function () {
		const old = new Date(Date.now() - 5 * 24 * 3600 * 1000);

		await store.index(net, chan, new Msg({time: old, text: "old copy", msgid: "dup"} as any));
		await store.index(
			net,
			chan,
			new Msg({time: new Date(), text: "new copy", msgid: "dup"} as any)
		);
		await store.addReaction(net, chan, {target: "dup", reaction: "+", nick: "bob", time: 1});

		const purge: DeletionRequest = {messageTypes: null, limit: -1, olderThanDays: 1};
		expect(store.deleteMessages(purge)).to.equal(1);
		expect((await store.getReactions(net, chan, ["dup"])).get("dup")).to.have.lengthOf(1);

		purge.olderThanDays = -1;
		expect(store.deleteMessages(purge)).to.equal(1);
		expect((await store.getReactions(net, chan, ["dup"])).size).to.equal(0);
	});
});

describe("SQLite redaction and rename", function () {
	let store: MessageStorage;
	const net = {uuid: "edit-net"} as any;
	let id = 0;
	const nextID = () => id++;

	const message = (text: string, time: number, msgid?: string) =>
		new Msg({type: MessageType.MESSAGE, text, time: new Date(time), msgid} as any);

	const search = async (searchTerm: string, channelName = "") =>
		(await store.search({searchTerm, networkUuid: net.uuid, channelName, offset: 0})).results;

	beforeEach(function () {
		store = new MessageStorage("testUser");
		store._enable(":memory:");
	});

	afterEach(async function () {
		await store.close();
	});

	it("clears a redacted message everywhere it is read", async function () {
		const chan = {name: "#Redact"} as any;
		await store.index(net, chan, message("keep this", 1, "a"));
		await store.index(net, chan, message("secret words", 2, "b"));
		await store.index(net, {name: "#other"} as any, message("secret elsewhere", 3, "b"));

		await store.redactMessage(net, chan, "b");

		const rows = await store.getMessages(net, chan, nextID);
		expect(rows.map((m) => [m.text, m.redacted])).to.deep.equal([
			["keep this", undefined],
			["", true],
		]);
		expect((await search("secret")).map((m) => m.text)).to.deep.equal(["secret elsewhere"]);
		const around = await store.getMessagesAround(net, chan, {msgid: "b"}, 1, 1, nextID);
		expect(around.map((m) => m.redacted)).to.deep.equal([undefined, true]);
	});

	it("moves history and reactions to the new name, merging", async function () {
		const oldChan = {name: "#Old"} as any;
		const newChan = {name: "#New"} as any;
		await store.index(net, oldChan, message("before rename", 1, "a"));
		await store.index(net, newChan, message("already there", 2, "b"));
		await store.addReaction(net, oldChan, {target: "a", reaction: "+", nick: "x", time: 1});
		await store.addReaction(net, newChan, {target: "a", reaction: "+", nick: "x", time: 2});
		await store.addReaction(net, oldChan, {target: "a", reaction: "-", nick: "x", time: 3});

		await store.renameChannel(net, newChan, "#Old");

		expect((await store.getMessages(net, newChan, nextID)).map((m) => m.text)).to.deep.equal([
			"before rename",
			"already there",
		]);
		expect(await store.getMessages(net, oldChan, nextID)).to.be.empty;
		expect((await store.getReactions(net, newChan, ["a"])).get("a")).to.have.lengthOf(2);
		expect((await store.getReactions(net, oldChan, ["a"])).size).to.equal(0);
		expect((await search("rename", "#new")).map((m) => m.text)).to.deep.equal([
			"before rename",
		]);
		expect(await search("rename", "#old")).to.be.empty;
	});
});

function dateAddDays(date: Date, days: number) {
	const ret = new Date(date.valueOf());
	ret.setDate(date.getDate() + days);
	return ret;
}
