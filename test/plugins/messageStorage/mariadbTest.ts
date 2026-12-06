import fs from "fs";
import os from "os";
import path from "path";
import {spawn} from "child_process";
import {DatabaseSync} from "node:sqlite";
import {expect} from "chai";
import {afterAll, beforeAll, describe, it} from "vitest";
import mariadb, {type Connection, type Pool, type PoolConnection} from "mariadb";
import sinon from "ts-sinon";

import log from "../../../server/log";
import Config from "../../../server/config";
import Msg from "../../../server/models/msg";
import Network from "../../../server/models/network";
import Chan from "../../../server/models/chan";
import {MessageType} from "../../../shared/types/msg";
import SqliteMessageStorage from "../../../server/plugins/messageStorage/sqlite";
import MariaDbMessageStorage, {useFullText} from "../../../server/plugins/messageStorage/mariadb";
import {channelKey} from "../../../server/plugins/messageStorage/mariadbSchema";
import {MessageWriter} from "../../../server/plugins/messageStorage/mariadbWriter";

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

// Shared by the version 1 and version 2 layouts.
async function checkRedactAndRename(s: MariaDbMessageStorage, n: Network) {
	let id = 0;
	const nextID = () => id++;
	const msg = (text: string, time: number, msgid: string) =>
		new Msg({type: MessageType.MESSAGE, text, time: new Date(time), msgid} as any);
	const search = async (searchTerm: string, channelName = "") =>
		(await s.search({searchTerm, networkUuid: n.uuid, channelName, offset: 0})).results.map(
			(m) => m.text
		);
	const redact = {name: "#Redact"} as Chan;
	const oldChan = {name: "#OldName"} as Chan;
	const newChan = {name: "#NewName"} as Chan;
	const long = {name: "#" + "r".repeat(250)} as Chan;

	try {
		await s.index(n, redact, msg("keep this", 1, "ra"));
		await s.index(n, redact, msg("classified words", 2, "rb"));
		await s.redactMessage(n, redact, "rb");

		expect(
			(await s.getMessages(n, redact, nextID)).map((m) => [m.text, m.redacted])
		).to.deep.equal([
			["keep this", undefined],
			["", true],
		]);
		expect(await search("classified")).to.be.empty;
		expect(await search("classified", "#redact")).to.be.empty;
		expect(
			(await s.getMessagesAround(n, redact, {msgid: "rb"}, 1, 0, nextID)).map(
				(m) => m.redacted
			)
		).to.deep.equal([undefined, true]);

		await s.index(n, oldChan, msg("before rename", 3, "na"));
		await s.index(n, newChan, msg("already there", 4, "nb"));
		await s.addReaction(n, oldChan, {target: "na", reaction: "+", nick: "x", time: 1});
		await s.addReaction(n, newChan, {target: "na", reaction: "+", nick: "x", time: 2});
		await s.addReaction(n, oldChan, {target: "na", reaction: "-", nick: "x", time: 3});
		await s.renameChannel(n, newChan, oldChan.name);

		expect((await s.getMessages(n, newChan, nextID)).map((m) => m.text)).to.deep.equal([
			"before rename",
			"already there",
		]);
		expect(await s.getMessages(n, oldChan, nextID)).to.be.empty;
		expect((await s.getReactions(n, newChan, ["na"])).get("na")).to.have.lengthOf(2);
		expect((await s.getReactions(n, oldChan, ["na"])).size).to.equal(0);

		await s.renameChannel(n, long, newChan.name);
		expect((await s.getMessages(n, long, nextID)).map((m) => m.text)).to.deep.equal([
			"before rename",
			"already there",
		]);
	} finally {
		for (const chan of [redact, oldChan, newChan, long]) {
			await s.deleteChannel(n, chan);
		}
	}
}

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

// Runs first: it rebuilds the tables in the version 1 layout and lets a fresh
// storage upgrade them.
describe.skipIf(!enabled)("MariaDB schema upgrade", function () {
	const v1 = [
		"DROP TABLE IF EXISTS messages",
		"DROP TABLE IF EXISTS reactions",
		"DROP TABLE IF EXISTS options",
		`CREATE TABLE options (name VARCHAR(191) NOT NULL PRIMARY KEY, value TEXT NOT NULL)
			ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE messages (
			id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
			user VARCHAR(191) NOT NULL, network CHAR(36) NOT NULL, channel VARCHAR(191) NOT NULL,
			time BIGINT NOT NULL, type VARCHAR(32) NOT NULL, msg LONGTEXT NOT NULL,
			msgid VARCHAR(191) NULL, text MEDIUMTEXT NULL,
			KEY user_network_channel_time (user, network, channel, time),
			KEY user_time (user, time), KEY user_type (user, type), KEY user_msgid (user, msgid),
			FULLTEXT KEY text_ft (text)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE reactions (
			user VARCHAR(64) NOT NULL, network CHAR(36) NOT NULL, channel VARCHAR(128) NOT NULL,
			target VARCHAR(128) NOT NULL, nick VARCHAR(64) NOT NULL,
			reaction VARCHAR(32) COLLATE utf8mb4_bin NOT NULL, time BIGINT NOT NULL,
			PRIMARY KEY (user, network, channel, target, nick, reaction),
			KEY user_network_channel_target (user, network, channel, target)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		"INSERT INTO options VALUES ('schema_version', '1')",
	];
	const net = "33333333-4444-5555-6666-777777777777";

	it("upgrades a version 1 schema in place without losing rows", async function () {
		const conn = await mariadb.createConnection(testConfig);

		try {
			for (const stmt of v1) {
				await conn.query(stmt);
			}

			for (const [channel, text] of [
				["#cafe", "plain"],
				["#café", "accented"],
				["#cafe ", "spaced"],
			]) {
				await conn.query(
					"INSERT INTO messages (user, network, channel, time, type, msg, text) VALUES (?, ?, ?, 1, 'message', ?, ?)",
					["upgrader", net, channel, JSON.stringify({text}), text]
				);
			}

			await conn.query(
				"INSERT INTO reactions VALUES ('upgrader', ?, '#cafe', 'm', 'bob', '+', 1)",
				[net]
			);

			Config.values.mariadb = testConfig;
			const s = new MariaDbMessageStorage("upgrader");
			s.enable();
			let id = 0;
			const read = async (name: string) =>
				(await s.getMessages({uuid: net} as Network, {name} as Chan, () => id++)).map(
					(m) => m.text
				);

			try {
				expect(await read("#cafe")).to.deep.equal(["plain"]);
				expect(await read("#café")).to.deep.equal(["accented"]);
				expect(await read("#cafe ")).to.deep.equal(["spaced"]);
				const reactions = await s.getReactions(
					{uuid: net} as Network,
					{name: "#cafe"} as Chan,
					["m"]
				);
				expect(reactions.get("m")).to.have.lengthOf(1);

				// A delete then an insert straight after the rebuild must still be
				// found by the full-text index.
				await s.deleteChannel({uuid: net} as Network, {name: "#cafe "} as Chan);
				await s.index(
					{uuid: net} as Network,
					{name: "#after"} as Chan,
					new Msg({
						type: MessageType.MESSAGE,
						text: "written after upgrade",
						time: new Date(9),
					} as any)
				);
				const found = await s.search({
					searchTerm: "upgrade",
					networkUuid: net,
					channelName: "",
					offset: 0,
				});
				expect(found.results.map((m) => m.text)).to.deep.equal(["written after upgrade"]);
			} finally {
				await s.close();
			}

			const version = (await conn.query(
				"SELECT value FROM options WHERE name = 'schema_version'"
			)) as {value: string}[];
			expect(version[0].value).to.equal("2");
			const count = (await conn.query(
				"SELECT COUNT(*) AS c FROM messages WHERE user = 'upgrader'"
			)) as {c: bigint}[];
			expect(Number(count[0].c)).to.equal(3);
		} finally {
			await conn.query("DELETE FROM messages WHERE user = 'upgrader'");
			await conn.query("DELETE FROM reactions WHERE user = 'upgrader'");
			await conn.end();
		}
	});

	async function identityColumns(conn: Connection) {
		return (await conn.query(
			"SELECT CONCAT(table_name, '.', column_name, ' ', collation_name, ' ', " +
				"character_maximum_length) AS c FROM information_schema.columns " +
				"WHERE table_schema = DATABASE() AND table_name IN ('messages', 'reactions') " +
				"AND column_name IN ('user', 'channel', 'nick') ORDER BY 1"
		)) as {c: string}[];
	}

	it("finishes an upgrade that was stopped between the two tables", async function () {
		const conn = await mariadb.createConnection(testConfig);

		try {
			for (const stmt of v1) {
				await conn.query(stmt);
			}

			// What a process killed right after the first ALTER leaves behind.
			await conn.query(
				"ALTER TABLE messages MODIFY user VARCHAR(191) COLLATE utf8mb4_nopad_bin NOT NULL, " +
					"MODIFY network CHAR(36) COLLATE utf8mb4_nopad_bin NOT NULL, " +
					"MODIFY channel VARCHAR(191) COLLATE utf8mb4_nopad_bin NOT NULL, " +
					"MODIFY msgid VARCHAR(191) COLLATE utf8mb4_nopad_bin NULL, ALGORITHM=COPY"
			);

			Config.values.mariadb = testConfig;
			const s = new MariaDbMessageStorage("upgrader");
			s.enable();
			await s.close();

			expect((await identityColumns(conn)).map((r) => r.c)).to.deep.equal([
				"messages.channel utf8mb4_nopad_bin 191",
				"messages.user utf8mb4_nopad_bin 191",
				"reactions.channel utf8mb4_nopad_bin 191",
				"reactions.nick utf8mb4_nopad_bin 64",
				"reactions.user utf8mb4_nopad_bin 191",
			]);
		} finally {
			await conn.end();
		}
	});

	it("keeps working on version 1 tables too large to upgrade at startup", async function () {
		const conn = await mariadb.createConnection(testConfig);
		const warnStub = sinon.stub(log, "warn");
		const errorStub = sinon.stub(log, "error");
		const original = MariaDbMessageStorage.autoUpgradeMaxRows;
		MariaDbMessageStorage.autoUpgradeMaxRows = 0;
		const chan = {name: "#Old"} as Chan;
		const long = {name: "#" + "l".repeat(250)} as Chan;
		const n = {uuid: net} as Network;
		const s = new MariaDbMessageStorage("upgrader");

		try {
			for (const stmt of v1) {
				await conn.query(stmt);
			}

			Config.values.mariadb = testConfig;
			s.enable();
			let id = 0;
			const msg = (text: string, time: number) =>
				new Msg({
					type: MessageType.MESSAGE,
					text,
					time: new Date(time),
					msgid: text,
				} as any);

			await s.index(n, chan, msg("old layout", 1));
			await s.index(n, long, msg("long name", 2));
			expect((await s.getMessages(n, chan, () => id++)).map((m) => m.text)).to.deep.equal([
				"old layout",
			]);
			expect((await s.getMessages(n, long, () => id++)).map((m) => m.text)).to.deep.equal([
				"long name",
			]);
			const found = await s.search({
				searchTerm: "layout",
				networkUuid: net,
				channelName: "#old",
				offset: 0,
			});
			expect(found.results).to.have.lengthOf(1);
			expect(
				await s.getMessagesAround(n, chan, {msgid: "old layout"}, 5, 5, () => id++)
			).to.have.lengthOf(1);

			await s.addReaction(n, chan, {target: "old layout", reaction: "+", nick: "x", time: 1});
			expect(
				(await s.getReactions(n, chan, ["old layout"])).get("old layout")
			).to.have.lengthOf(1);
			await s.removeReaction(n, chan, "old layout", "X", "+");
			expect((await s.getReactions(n, chan, ["old layout"])).size).to.equal(0);

			// Too long for the version 1 reactions table: logged, not thrown.
			await s.addReaction(n, long, {target: "long name", reaction: "+", nick: "x", time: 1});
			expect(errorStub.called).to.be.true;
			expect(
				await s.deleteMessages({olderThanDays: 0, messageTypes: null, limit: -1})
			).to.equal(2);
			await s.deleteChannel(n, chan);
			await checkRedactAndRename(s, n);

			expect(warnStub.args.map((a) => String(a[0])).join("\n")).to.include(
				"thelounge storage upgrade"
			);
			const version = (await conn.query(
				"SELECT value FROM options WHERE name = 'schema_version'"
			)) as {value: string}[];
			expect(version[0].value).to.equal("1");
		} finally {
			await s.close();
			MariaDbMessageStorage.autoUpgradeMaxRows = original;
			warnStub.restore();
			errorStub.restore();
			await conn.end();
		}
	});

	it("says MariaDB storage is off when it cannot connect, then picks it up", async function () {
		const refused = Object.assign(new Error("connect ECONNREFUSED"), {code: "ECONNREFUSED"});
		const connectStub = sinon.stub(mariadb, "createConnection");
		connectStub.onFirstCall().rejects(refused);
		connectStub.callThrough();
		const errorStub = sinon.stub(log, "error");
		const original = MariaDbMessageStorage.retryDelayMs;
		MariaDbMessageStorage.retryDelayMs = 100;
		const grace = MariaDbMessageStorage.startupGraceMs;
		MariaDbMessageStorage.startupGraceMs = 0;
		Config.values.mariadb = testConfig;
		const s = new MariaDbMessageStorage("upgrader");
		const n = {uuid: net} as Network;
		const chan = {name: "#later"} as Chan;

		try {
			s.enable();
			let id = 0;
			expect(await s.getMessages(n, chan, () => id++)).to.be.empty;
			const logged = errorStub.args.map((a) => String(a[0])).join("\n");
			expect(logged).to.include("ECONNREFUSED");
			expect(logged).to.include("storage is OFF");
			expect(logged).to.not.include(testConfig.password);

			for (let i = 0; i < 100 && !s.isEnabled; i++) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}

			await s.index(
				n,
				chan,
				new Msg({type: MessageType.MESSAGE, text: "back", time: new Date(1)} as any)
			);
			expect((await s.getMessages(n, chan, () => id++)).map((m) => m.text)).to.deep.equal([
				"back",
			]);
			await s.deleteChannel(n, chan);
		} finally {
			await s.close();
			MariaDbMessageStorage.retryDelayMs = original;
			MariaDbMessageStorage.startupGraceMs = grace;
			connectStub.restore();
			errorStub.restore();
		}
	});

	it("waits for a database that comes up just after the server", async function () {
		const refused = Object.assign(new Error("connect ECONNREFUSED"), {code: "ECONNREFUSED"});
		const connectStub = sinon.stub(mariadb, "createConnection");
		connectStub.onFirstCall().rejects(refused);
		connectStub.callThrough();
		const errorStub = sinon.stub(log, "error");
		const retry = MariaDbMessageStorage.startupRetryMs;
		MariaDbMessageStorage.startupRetryMs = 50;
		Config.values.mariadb = testConfig;
		const s = new MariaDbMessageStorage("upgrader");
		const n = {uuid: net} as Network;
		const chan = {name: "#early"} as Chan;

		try {
			s.enable();
			await s.index(
				n,
				chan,
				new Msg({type: MessageType.MESSAGE, text: "early", time: new Date(1)} as any)
			);
			let id = 0;
			expect((await s.getMessages(n, chan, () => id++)).map((m) => m.text)).to.deep.equal([
				"early",
			]);
			const logged = errorStub.args.map((a) => String(a[0])).join("\n");
			expect(logged).to.include("Waiting for the database");
			expect(logged).to.not.include("storage is OFF");
			await s.deleteChannel(n, chan);
		} finally {
			await s.close();
			MariaDbMessageStorage.startupRetryMs = retry;
			connectStub.restore();
			errorStub.restore();
		}
	});

	it("does not wait for a database that refuses the login", async function () {
		const denied = Object.assign(new Error("Access denied for user"), {
			code: "ER_ACCESS_DENIED_ERROR",
			errno: 1045,
		});
		const connectStub = sinon.stub(mariadb, "createConnection");
		connectStub.onFirstCall().rejects(denied);
		connectStub.callThrough();
		const errorStub = sinon.stub(log, "error");
		const original = MariaDbMessageStorage.retryDelayMs;
		MariaDbMessageStorage.retryDelayMs = 100;
		Config.values.mariadb = testConfig;
		const s = new MariaDbMessageStorage("upgrader");
		const n = {uuid: net} as Network;

		try {
			s.enable();
			const started = Date.now();
			expect(await s.getMessages(n, {name: "#denied"} as Chan, () => 0)).to.be.empty;
			expect(Date.now() - started).to.be.below(MariaDbMessageStorage.startupRetryMs);
			const logged = errorStub.args.map((a) => String(a[0])).join("\n");
			expect(logged).to.include("ER_ACCESS_DENIED_ERROR");
			expect(logged).to.include("storage is OFF");
			expect(logged).to.not.include("Waiting for the database");

			for (let i = 0; i < 100 && !s.isEnabled; i++) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}

			expect(s.isEnabled).to.be.true;
		} finally {
			await s.close();
			MariaDbMessageStorage.retryDelayMs = original;
			connectStub.restore();
			errorStub.restore();
		}
	});

	it("stops waiting for the database as soon as it is closed", async function () {
		const refused = Object.assign(new Error("connect ECONNREFUSED"), {code: "ECONNREFUSED"});
		const connectStub = sinon.stub(mariadb, "createConnection").rejects(refused);
		const errorStub = sinon.stub(log, "error");
		Config.values.mariadb = testConfig;
		const s = new MariaDbMessageStorage("upgrader");
		const n = {uuid: net} as Network;

		try {
			s.enable();
			const write = s.index(
				n,
				{name: "#never"} as Chan,
				new Msg({type: MessageType.MESSAGE, text: "lost", time: new Date(1)} as any)
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(errorStub.args.join("\n")).to.include("Waiting for the database");

			const started = Date.now();
			await s.close();
			await write;
			expect(Date.now() - started).to.be.below(1000);
		} finally {
			connectStub.restore();
			errorStub.restore();
		}
	});

	it("upgrades with `thelounge storage upgrade`", async function () {
		const conn = await mariadb.createConnection(testConfig);
		const upgradeHome = fs.mkdtempSync(path.join(os.tmpdir(), "lounge-upgrade-"));

		try {
			for (const stmt of v1) {
				await conn.query(stmt);
			}

			fs.writeFileSync(
				path.join(upgradeHome, "config.js"),
				`module.exports = ${JSON.stringify({
					messageStorage: ["mariadb"],
					mariadb: testConfig,
				})};`
			);
			const res = await new Promise<{code: number | null; out: string}>((resolve) => {
				const child = spawn(
					process.execPath,
					["--import", "tsx", path.resolve("server", "index.ts"), "storage", "upgrade"],
					{env: {...process.env, THELOUNGE_HOME: upgradeHome}}
				);
				let out = "";
				child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
				child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
				child.on("close", (code) => resolve({code, out}));
			});

			expect(res.code, res.out).to.equal(0);
			expect(res.out).to.include("reactions upgraded in");
			expect(res.out).to.match(/Done in [\d.]+s/);
			expect((await identityColumns(conn)).map((r) => r.c)).to.include(
				"reactions.user utf8mb4_nopad_bin 191"
			);
			const version = (await conn.query(
				"SELECT value FROM options WHERE name = 'schema_version'"
			)) as {value: string}[];
			expect(version[0].value).to.equal("2");
		} finally {
			fs.rmSync(upgradeHome, {recursive: true, force: true});
			await conn.end();
		}
	}, 60000);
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

	it("finishes queued writes before closing", async function () {
		const s = await freshStore("drainer");
		const chan = {name: "#drain"} as Chan;
		await s.deleteChannel(network, chan);
		const writes = Array.from({length: 40}, (_, i) =>
			s.index(network, chan, message(`queued ${i}`, 50000 + i))
		);
		writes.push(s.addReaction(network, chan, {target: "q", reaction: "+", nick: "x", time: 1}));
		await s.close();

		const failed = (await Promise.allSettled(writes)).filter((r) => r.status === "rejected");
		expect(failed).to.be.empty;

		const check = await freshStore("drainer");

		try {
			let id = 0;
			expect(await check.getMessages(network, chan, () => id++)).to.have.lengthOf(40);
			expect((await check.getReactions(network, chan, ["q"])).get("q")).to.have.lengthOf(1);
		} finally {
			await check.deleteChannel(network, chan);
			await check.close();
		}
	});

	it("closes cleanly", async function () {
		await store.close();
		expect(store.isEnabled).to.be.false;
	});
});

describe.skipIf(!enabled)("MariaDbMessageStorage integrity", function () {
	const network = {uuid: "22222222-3333-4444-5555-666666666666"} as Network;
	let store: MariaDbMessageStorage;
	let id = 0;
	const nextID = () => id++;

	function message(text: string, time: number, msgid?: string) {
		return new Msg({
			type: MessageType.MESSAGE,
			text,
			time: new Date(time),
			from: {nick: "bob", mode: ""},
			msgid,
		} as any);
	}

	async function texts(s: MariaDbMessageStorage, name: string) {
		return (await s.getMessages(network, {name} as Chan, nextID)).map((m) => m.text);
	}

	beforeAll(async function () {
		Config.values.mariadb = testConfig;
		store = new MariaDbMessageStorage("integrity");
		store.enable();

		for (const name of ["#café", "#cafe", "#cafe ", "#CAFE2"]) {
			await store.deleteChannel(network, {name} as Chan);
		}
	});

	afterAll(async function () {
		await store.close();
	});

	it("keeps channels apart that differ only by accent or trailing space", async function () {
		await store.index(network, {name: "#cafe"} as Chan, message("plain", 1));
		await store.index(network, {name: "#café"} as Chan, message("accented", 2));
		await store.index(network, {name: "#cafe "} as Chan, message("spaced", 3));

		expect(await texts(store, "#cafe")).to.deep.equal(["plain"]);
		expect(await texts(store, "#café")).to.deep.equal(["accented"]);
		expect(await texts(store, "#cafe ")).to.deep.equal(["spaced"]);

		await store.deleteChannel(network, {name: "#café"} as Chan);
		expect(await texts(store, "#cafe")).to.deep.equal(["plain"]);
		expect(await texts(store, "#cafe ")).to.deep.equal(["spaced"]);
	});

	it("still folds channel case, like the JS side", async function () {
		await store.index(network, {name: "#CAFE2"} as Chan, message("upper", 4));
		expect(await texts(store, "#cafe2")).to.deep.equal(["upper"]);
		await store.deleteChannel(network, {name: "#cafe2"} as Chan);
	});

	it("keeps users apart whose names differ only by accent", async function () {
		const other = new MariaDbMessageStorage("integrïty");
		other.enable();

		try {
			await other.deleteChannel(network, {name: "#iso"} as Chan);
			await other.index(network, {name: "#iso"} as Chan, message("theirs", 5));
			expect(await texts(store, "#iso")).to.be.empty;
		} finally {
			await other.deleteChannel(network, {name: "#iso"} as Chan);
			await other.close();
		}
	});

	it("stores and reloads a channel whose name exceeds the column", async function () {
		const long = {name: "#" + "a".repeat(250)} as Chan;
		const longer = {name: "#" + "a".repeat(260)} as Chan;

		try {
			await store.index(network, long, message("long one", 6));
			await store.index(network, longer, message("longer one", 7));
			expect(await texts(store, long.name)).to.deep.equal(["long one"]);
			expect(await texts(store, longer.name)).to.deep.equal(["longer one"]);
		} finally {
			await store.deleteChannel(network, long);
			await store.deleteChannel(network, longer);
		}
	});

	it("stores reactions in a 150-character channel", async function () {
		const chan = {name: "#" + "b".repeat(150)} as Chan;

		try {
			await store.addReaction(network, chan, {
				target: "m1",
				reaction: "+",
				nick: "x",
				time: 1,
			});
			const got = await store.getReactions(network, chan, ["m1"]);
			expect(got.get("m1")).to.have.lengthOf(1);
		} finally {
			await store.deleteChannel(network, chan);
		}
	});

	it("caps reactions per message and per nick", async function () {
		const chan = {name: "#caps"} as Chan;
		await store.deleteChannel(network, chan);

		try {
			for (let i = 0; i < 80; i++) {
				await store.addReaction(network, chan, {
					target: "flood",
					reaction: `r${i}`,
					nick: `n${i % 40}`,
					time: i,
				});
			}

			for (let i = 0; i < 20; i++) {
				await store.addReaction(network, chan, {
					target: "solo",
					reaction: `r${i}`,
					nick: "spammer",
					time: i,
				});
			}

			const got = await store.getReactions(network, chan, ["flood", "solo"]);
			expect(got.get("flood")).to.have.lengthOf(64);
			expect(got.get("solo")).to.have.lengthOf(8);
		} finally {
			await store.deleteChannel(network, chan);
		}
	});

	it("stores a reaction that must point at a stored message only when it does", async function () {
		const chan = {name: "#exists"} as Chan;
		await store.deleteChannel(network, chan);
		const react = (target: string) =>
			store.addReaction(network, chan, {target, reaction: "+", nick: "x", time: 1}, true);

		try {
			await store.index(
				network,
				chan,
				new Msg({
					type: MessageType.MESSAGE,
					text: "real",
					time: new Date(10),
					msgid: "real",
				} as any)
			);

			expect(await react("real")).to.be.true;
			expect(await react("real")).to.be.false;
			expect(await react("invented")).to.be.false;

			const got = await store.getReactions(network, chan, ["real", "invented"]);
			expect(got.get("real")).to.have.lengthOf(1);
			expect(got.has("invented")).to.be.false;
		} finally {
			await store.deleteChannel(network, chan);
		}
	});

	it("dedupes a reaction nick case-insensitively and removes it in any case", async function () {
		const chan = {name: "#nickcase"} as Chan;
		await store.deleteChannel(network, chan);

		try {
			await store.addReaction(network, chan, {
				target: "m",
				reaction: "+",
				nick: "Bob",
				time: 1,
			});
			await store.addReaction(network, chan, {
				target: "m",
				reaction: "+",
				nick: "bob",
				time: 2,
			});
			await store.addReaction(network, chan, {
				target: "m",
				reaction: "+",
				nick: "Böb",
				time: 3,
			});
			expect((await store.getReactions(network, chan, ["m"])).get("m")).to.have.lengthOf(2);

			await store.removeReaction(network, chan, "m", "BOB", "+");
			const left = (await store.getReactions(network, chan, ["m"])).get("m")!;
			expect(left.map((r) => r.nick)).to.deep.equal(["Böb"]);
		} finally {
			await store.deleteChannel(network, chan);
		}
	});

	it("redacts messages and renames channels", async function () {
		await checkRedactAndRename(store, network);
	});

	it("finds a word prefix and short words in a network-wide search", async function () {
		const chan = {name: "#search"} as Chan;
		await store.deleteChannel(network, chan);

		try {
			await store.index(network, chan, message("the release notes are out", 10));
			await store.index(network, chan, message("ok yes please", 11));

			const search = async (searchTerm: string) =>
				(
					await store.search({
						searchTerm,
						networkUuid: network.uuid,
						channelName: "",
						offset: 0,
					})
				).results.map((m) => m.text);

			expect(await search("relea")).to.deep.equal(["the release notes are out"]);
			expect(await search("the release")).to.deep.equal(["the release notes are out"]);
			expect(await search("ok yes")).to.deep.equal(["ok yes please"]);
			expect(await search("notes are")).to.deep.equal(["the release notes are out"]);
		} finally {
			await store.deleteChannel(network, chan);
		}
	});

	it("keeps storing messages while reads hold every read connection", async function () {
		const chan = {name: "#busy"} as Chan;
		await store.deleteChannel(network, chan);

		const internals = store as any;
		const readPool: Pool = internals.pools?.read ?? internals.pool;
		const held: PoolConnection[] = [];
		const stray: Promise<unknown>[] = [];

		for (;;) {
			const pending = readPool.getConnection();
			const conn = await Promise.race([
				pending,
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
			]);

			if (!conn) {
				stray.push(pending.then((c) => c.release()).catch(() => undefined));
				break;
			}

			held.push(conn);
		}

		try {
			expect(held, "reads get the whole connectionLimit").to.have.lengthOf(
				testConfig.connectionLimit
			);
			const stored = await Promise.race([
				store.index(network, chan, message("still stored", 12)).then(() => true),
				new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
			]);
			expect(stored, "INSERT finished while reads were saturated").to.be.true;
		} finally {
			for (const conn of held) {
				await conn.release();
			}

			await Promise.all(stray);
			await store.deleteChannel(network, chan);
		}
	});
});

describe.skipIf(!enabled)("MariaDB message writer", function () {
	const network = {uuid: "44444444-5555-6666-7777-888888888888"} as Network;
	let store: MariaDbMessageStorage;
	let pools: {read: Pool; write: Pool};
	let id = 0;
	const nextID = () => id++;
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	function message(text: string, time: number, extra: Record<string, unknown> = {}) {
		return new Msg({
			type: MessageType.MESSAGE,
			text,
			time: new Date(time),
			from: {nick: "bob", mode: ""},
			...extra,
		} as any);
	}

	async function texts(s: MariaDbMessageStorage, name: string) {
		return (await s.getMessages(network, {name} as Chan, nextID)).map((m) => m.text);
	}

	// Takes every write connection, so nothing queued can be written meanwhile.
	async function holdWrites() {
		return [await pools.write.getConnection(), await pools.write.getConnection()];
	}

	beforeAll(async function () {
		Config.values.mariadb = testConfig;
		store = new MariaDbMessageStorage("writer");
		store.enable();
		await store.deleteChannel(network, {name: "#setup"} as Chan);
		pools = (store as any).pools;
	});

	afterAll(async function () {
		await store.close();
	});

	it("writes a burst in a few statements and keeps its order", async function () {
		const chan = {name: "#burst"} as Chan;
		const getConnection = pools.write.getConnection.bind(pools.write);
		let statements = 0;
		const connections = sinon.stub(pools.write, "getConnection").callsFake(async () => {
			const conn = await getConnection();
			return {
				query(sql: string, values: unknown[]) {
					statements++;
					return conn.query<unknown>(sql, values);
				},
				release: () => conn.release(),
			} as unknown as PoolConnection;
		});

		try {
			// One millisecond for all of them: only the row ids order them.
			await Promise.all(
				Array.from({length: 500}, (_, i) => store.index(network, chan, message(`b${i}`, 5)))
			);

			expect(await texts(store, chan.name)).to.deep.equal(
				Array.from({length: 500}, (_, i) => `b${i}`)
			);
			expect(statements).to.be.within(1, 10);
		} finally {
			connections.restore();
			await store.deleteChannel(network, chan);
		}
	});

	it("keeps messages through a dropped connection and retries them", async function () {
		const chan = {name: "#flaky"} as Chan;
		const lost = Object.assign(new Error("socket has unexpectedly been closed"), {
			fatal: true,
			errno: 45009,
			code: "ER_SOCKET_UNEXPECTED_CLOSE",
		});
		const getConnection = pools.write.getConnection.bind(pools.write);
		let failed = 0;
		const connect = sinon.stub(pools.write, "getConnection");
		connect.onFirstCall().rejects(lost);
		// The INSERT is lost on the second connection.
		connect.onSecondCall().callsFake(async () => {
			const conn = await getConnection();
			return {
				query() {
					failed++;
					return Promise.reject(lost);
				},
				release: () => conn.release(),
			} as unknown as PoolConnection;
		});
		connect.callThrough();
		const errorStub = sinon.stub(log, "error");
		const infoStub = sinon.stub(log, "info");
		const retry = MessageWriter.retryMinMs;
		MessageWriter.retryMinMs = 20;

		try {
			await store.index(network, chan, message("survives", 1));
			expect(await texts(store, chan.name)).to.deep.equal(["survives"]);
			expect(failed).to.equal(1);
			expect(connect.callCount).to.equal(3);
			expect(errorStub.args.join("\n")).to.include("will be retried");
		} finally {
			MessageWriter.retryMinMs = retry;
			connect.restore();
			errorStub.restore();
			infoStub.restore();
			await store.deleteChannel(network, chan);
		}
	});

	it("drops only the row the database refuses, and logs it without its text", async function () {
		const chan = {name: "#refused"} as Chan;
		const errorStub = sinon.stub(log, "error");
		const bad = (text: string) => message(text, 2, {type: "t".repeat(40)});
		const interval = MessageWriter.logIntervalMs;
		MessageWriter.logIntervalMs = 100;

		try {
			const results = await Promise.allSettled([
				store.index(network, chan, message("first", 1)),
				store.index(network, chan, bad("secret words")),
				store.index(network, chan, message("second", 3)),
				store.index(network, chan, bad("more secret words")),
			]);

			expect(results.map((r) => r.status)).to.deep.equal(Array(4).fill("fulfilled"));
			expect(await texts(store, chan.name)).to.deep.equal(["first", "second"]);
			await sleep(150);
			const logged = errorStub.args.map((a) => String(a[0]));
			const counts = logged.map((line) => Number(/refused (\d+) message/.exec(line)?.[1]));
			expect(counts.reduce((a, b) => a + b, 0)).to.equal(2);
			expect(logged.join("\n")).to.include("ER_DATA_TOO_LONG");
			expect(logged.join("\n")).to.not.include("secret");
		} finally {
			MessageWriter.logIntervalMs = interval;
			errorStub.restore();
			await store.deleteChannel(network, chan);
		}
	});

	it("truncates an oversized line instead of losing it or its neighbours", async function () {
		const chan = {name: "#huge"} as Chan;
		const warnStub = sinon.stub(log, "warn");

		try {
			await Promise.all([
				store.index(network, chan, message("x".repeat(9 * 1024 * 1024), 1)),
				store.index(network, chan, message("neighbour", 2)),
			]);

			const stored = await texts(store, chan.name);
			expect(stored).to.have.lengthOf(2);
			expect(stored[0].endsWith(" [truncated]")).to.be.true;
			expect(stored[0].length).to.be.below(MessageWriter.maxRowBytes);
			expect(stored[1]).to.equal("neighbour");
		} finally {
			warnStub.restore();
			await store.deleteChannel(network, chan);
		}
	});

	it("says when the queue is full, and how many it dropped once it drains", async function () {
		const chan = {name: "#full"} as Chan;
		const errorStub = sinon.stub(log, "error");
		const cap = MessageWriter.maxQueuedBytes;
		MessageWriter.maxQueuedBytes = 20 * 1000;
		const held = await holdWrites();
		const writes: Promise<void>[] = [];

		try {
			for (let i = 0; i < 100; i++) {
				writes.push(store.index(network, chan, message(`q${i}`, i)));
			}

			await sleep(50);
			expect(errorStub.args.join("\n")).to.include("DROPPED");
			expect(errorStub.callCount).to.equal(1);

			for (const conn of held.splice(0)) {
				await conn.release();
			}

			await Promise.all(writes);
			const stored = (await texts(store, chan.name)).length;
			expect(stored).to.be.within(10, 99);

			await store.index(network, chan, message("after", 1000));
			expect(String(errorStub.lastCall.args[0])).to.include(`${100 - stored} were dropped`);
		} finally {
			MessageWriter.maxQueuedBytes = cap;

			for (const conn of held) {
				await conn.release();
			}

			await Promise.allSettled(writes);
			errorStub.restore();
			await store.deleteChannel(network, chan);
		}
	});

	it("logs how many messages it could not write before shutting down", async function () {
		const chan = {name: "#shutdown"} as Chan;
		const s = new MariaDbMessageStorage("shutdown");
		s.enable();
		await s.deleteChannel(network, chan);
		const errorStub = sinon.stub(log, "error");
		const drain = MariaDbMessageStorage.writeDrainTimeoutMs;
		MariaDbMessageStorage.writeDrainTimeoutMs = 200;
		const held = await holdWrites();

		try {
			const writes = Array.from({length: 30}, (_, i) =>
				s.index(network, chan, message(`s${i}`, i))
			);
			await s.close();
			await Promise.all(writes);

			const logged = errorStub.args.join("\n");
			expect(logged).to.include("30 messages for shutdown were NOT written");
		} finally {
			MariaDbMessageStorage.writeDrainTimeoutMs = drain;

			for (const conn of held) {
				await conn.release();
			}

			errorStub.restore();
		}

		await sleep(200);
		const rows = (await pools.read.query(
			"SELECT COUNT(*) AS c FROM messages WHERE user = 'shutdown'"
		)) as {c: bigint}[];
		expect(Number(rows[0].c)).to.equal(0);
	}, 60000);

	it("sees a message that is still queued when redacting or clearing its channel", async function () {
		const chan = {name: "#pending"} as Chan;
		const pending: Promise<void>[] = [];

		for (let i = 0; i < 20; i++) {
			pending.push(store.index(network, chan, message(`said ${i}`, i, {msgid: `p${i}`})));
			pending.push(store.redactMessage(network, chan, `p${i}`));
		}

		await Promise.all(pending);
		const stored = await store.getMessages(network, chan, nextID);
		expect(stored.filter((m) => !m.redacted).map((m) => m.text)).to.be.empty;

		for (let i = 0; i < 20; i++) {
			pending.push(store.index(network, chan, message(`late ${i}`, 100 + i)));
			pending.push(store.deleteChannel(network, chan));
		}

		await Promise.all(pending);
		expect(await texts(store, chan.name)).to.be.empty;
	});

	it("runs at most half the read connections' worth of searches at once", async function () {
		const original = pools.read.query.bind(pools.read);
		let running = 0;
		let most = 0;
		const query = sinon.stub(pools.read, "query").callsFake(async (sql: any, params: any) => {
			running++;
			most = Math.max(most, running);

			try {
				await sleep(30);
				return (await original(sql, params)) as unknown;
			} finally {
				running--;
			}
		});

		try {
			await Promise.all(
				Array.from({length: 6}, () =>
					store.search({
						searchTerm: "nothing",
						networkUuid: network.uuid,
						channelName: "#nowhere",
						offset: 0,
					})
				)
			);
			expect(most).to.equal(testConfig.connectionLimit / 2);
		} finally {
			query.restore();
		}
	});

	it("bounds a slow search in one channel and falls back to the full-text index", async function () {
		const chan = "#big";
		const conn = await mariadb.createConnection(testConfig);
		const limit = MariaDbMessageStorage.scopedSearchTimeoutSeconds;

		try {
			for (let batch = 0; batch < 20; batch++) {
				const rows = Array.from({length: 1000}, (_, i) => {
					const text = `ordinary chatter number ${batch * 1000 + i}`;
					return [
						"writer",
						network.uuid,
						chan,
						batch * 1000 + i,
						JSON.stringify({text}),
						text,
					];
				});
				await conn.query(
					"INSERT INTO messages (user, network, channel, time, type, msg, text) VALUES " +
						rows.map(() => "(?, ?, ?, ?, 'message', ?, ?)").join(", "),
					rows.flat()
				);
			}

			MariaDbMessageStorage.scopedSearchTimeoutSeconds = 0.001;
			const search = (searchTerm: string) =>
				store.search({searchTerm, networkUuid: network.uuid, channelName: chan, offset: 0});

			// No token MATCH can use, so nothing to fall back to: the walk gets the
			// whole search limit and finishes.
			for (const term of ["zq", "the", "c++"]) {
				const short = await search(term);
				expect(short.results, term).to.be.empty;
				expect(short.partial, term).to.be.false;
			}

			// MATCH answers a term nobody said at once, and that answer is complete.
			const rare = await search("zzqqxxyy");
			expect(rare.results).to.be.empty;
			expect(rare.partial).to.be.false;
		} finally {
			MariaDbMessageStorage.scopedSearchTimeoutSeconds = limit;
			await conn.query("DELETE FROM messages WHERE user = 'writer' AND channel = ?", [chan]);
			await conn.end();
		}
	}, 60000);
});

// sqlite -> MariaDB migration, run last: it starts from no tables.
const dbConfig = {
	host: process.env.MARIADB_HOST ?? "127.0.0.1",
	port: Number(process.env.MARIADB_PORT ?? 3306),
	user: process.env.MARIADB_USER ?? "thelounge",
	password: process.env.MARIADB_PASSWORD ?? "lounge-test-pw",
	database: process.env.MARIADB_DATABASE ?? "thelounge",
};

// The schema version stock The Lounge ships, and an older one without msgid.
const STOCK_VERSION = 1784073600000;
const PRE_MSGID_VERSION = 1703322560448;

const entry = path.resolve("server", "index.ts");
// A Lounge home holding config.js and logs/<user>.sqlite3, as the command expects.
const home = path.join(os.tmpdir(), `lounge-migrate-${process.pid}`);
const logs = path.join(home, "logs");
const networks = [
	"8f650427-79a2-4950-b8af-94088b61b37c",
	"0e2a4d5c-1111-4b2b-9c3d-222222222222",
	"7d1c9e0f-3333-4a4a-8b8b-444444444444",
];
const channels = [
	"#Lounge",
	"#日本語",
	"#odd chan/\\%_'\"`;--",
	"alice",
	"#" + "x".repeat(200),
	"##emoji🎉",
];
const types = Object.values(MessageType);

type Run = {code: number | null; out: string};

function run(args: string[]): Promise<Run> {
	return start(args).done;
}

// Runs `thelounge storage migrate-mariadb [user] [options]` against `home`.
// `--sqlite F --user U` places F where the command looks for U's history.
function start(args: string[]) {
	const at = args.indexOf("--sqlite");

	if (at >= 0) {
		const file = path.resolve(args[at + 1]);
		const user = args[args.indexOf("--user") + 1];
		const target = path.join(logs, `${user}.sqlite3`);

		if (file !== target) {
			for (const ext of ["", "-wal", "-shm"]) {
				fs.rmSync(target + ext, {force: true});

				if (fs.existsSync(file + ext)) {
					fs.copyFileSync(file + ext, target + ext);
				}
			}
		}

		args = [
			user,
			...args
				.filter((a, i) => i < at || i > args.indexOf("--user") + 1)
				.filter((a, i, all) => !(a === "--user" || a === "--sqlite")),
		];
	}

	const child = spawn(
		process.execPath,
		["--import", "tsx", entry, "storage", "migrate-mariadb", ...args],
		{env: {...process.env, THELOUNGE_HOME: home}}
	);
	let out = "";
	const done = new Promise<Run>((resolve) => {
		const collect = (chunk: Buffer) => {
			out += chunk.toString();
		};

		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.on("close", (code) => resolve({code, out}));
	});

	return {child, done};
}

function sampleMessage(n: number) {
	const type = types[n % types.length];
	const texts = [
		`plain line ${n}`,
		"emoji 😀🎉👍🏽 and ZWJ 👨‍👩‍👧",
		"ünïcödé ÄÖÜ ß 中文 العربية",
		"y".repeat(n % 97 === 0 ? 20000 : 300),
		`quote " backslash \\ percent % underscore _ ${n}`,
		"",
	];

	return new Msg({
		type,
		text: texts[n % texts.length],
		// Three rows per millisecond: siblings must keep their order.
		time: new Date(1700000000000 + Math.floor(n / 3)),
		from: {nick: n % 5 === 0 ? "Bob" : "ålice", mode: n % 2 ? "@" : ""},
		self: n % 7 === 0,
		highlight: n % 11 === 0,
		msgid: n % 4 === 0 ? `id-${n}` : undefined,
		previews: [{link: "https://example.com", head: "dropped"}],
	} as any);
}

async function writeStore(file: string, count: number, from = 0, keepOpen = false) {
	const store = new SqliteMessageStorage("migrate");
	store._enable(file);

	for (let n = from; n < from + count; n++) {
		await store.index(
			{uuid: networks[n % networks.length]} as Network,
			{name: channels[n % channels.length]} as Chan,
			sampleMessage(n)
		);
	}

	if (!keepOpen) {
		await store.close();
	}

	return store;
}

function downgrade(file: string, version: number) {
	const store = new SqliteMessageStorage("migrate");
	store._enable(file);
	store.downgrade_to(version);
	store.database.close();
}

type Row = {
	network: string;
	channel: string;
	time: number;
	type: string;
	msg: string;
	msgid: string | null;
};

function sourceRows(file: string): Row[] {
	const db = new DatabaseSync(file, {readOnly: true});
	const hasMsgid = (db.prepare("PRAGMA table_info(messages)").all() as {name: string}[]).some(
		(c) => c.name === "msgid"
	);
	const rows = db
		.prepare(
			`SELECT network, channel, time, type, msg, ${
				hasMsgid ? "msgid" : "NULL AS msgid"
			} FROM messages ORDER BY id`
		)
		.all() as Row[];
	db.close();
	return rows.map((r) => ({...r, channel: channelKey(r.channel)}));
}

describe.skipIf(!enabled)("migrate-sqlite-to-mariadb", function () {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lounge-migrate-src-"));
	let conn: Connection;

	async function destRows(user: string): Promise<Row[]> {
		return (await conn.query(
			"SELECT network, channel, time, type, msg, msgid FROM messages WHERE user = ? ORDER BY id",
			[user]
		)) as Row[];
	}

	async function clear(user: string) {
		await conn.query("DELETE FROM messages WHERE user = ?", [user]);
		await conn.query("DELETE FROM reactions WHERE user = ?", [user]);
		await conn.query("DELETE FROM options WHERE name = ?", [`migrate_sqlite_src_id:${user}`]);
	}

	beforeAll(async function () {
		conn = await mariadb.createConnection({...dbConfig, bigIntAsNumber: true});
		fs.mkdirSync(logs, {recursive: true});
		fs.writeFileSync(
			path.join(home, "config.js"),
			'// messageStorage: ["sqlite"],\nmodule.exports = {\n' +
				'\tmessageStorage: ["sqlite", "text"], // kept\n' +
				`\tmariadb: ${JSON.stringify(dbConfig)},\n};\n`
		);
		// Start from no tables at all, the way a new install does.
		await conn.query("DROP TABLE IF EXISTS messages, reactions, options");
	});

	afterAll(async function () {
		// The last suite in the file: leave the test database as it was found.
		await conn.query("DROP TABLE IF EXISTS messages, reactions, options");
		await conn.end();
		fs.rmSync(dir, {recursive: true, force: true});
		fs.rmSync(home, {recursive: true, force: true});
	});

	const stock = path.join(dir, "stock.sqlite3");
	let expected: Row[];

	it("prints usage", async function () {
		const res = await run(["--help"]);
		expect(res.code).to.equal(0);
		expect(res.out).to.include("Usage:");
		expect(res.out).to.include("--force");
	});

	it("names the real reason it cannot connect, without the password", async function () {
		const placeholder = path.join(logs, "nobody.sqlite3");
		fs.writeFileSync(placeholder, "");
		const res = await run(["-c", "mariadb.password=not-the-password-42"]);
		fs.rmSync(placeholder);
		expect(res.code, res.out).to.equal(1);
		expect(res.out).to.include("Access denied");
		expect(res.out).to.not.include("not-the-password-42");
	});

	it("copies a stock sqlite store one to one, and a re-run adds nothing", async function () {
		await writeStore(stock, 3000);
		downgrade(stock, STOCK_VERSION);
		expected = sourceRows(stock);
		expect(expected).to.have.lengthOf(3000);

		const first = await run(["--sqlite", stock, "--user", "mig_full", "--batch", "500"]);
		expect(first.code, first.out).to.equal(0);
		expect(first.out).to.include("verified, all");
		expect(first.out).to.include("no such user any more, copying anyway");
		expect(await destRows("mig_full")).to.deep.equal(expected);

		// One user copied says nothing about the others.
		const oneUser = await run(["--sqlite", stock, "--user", "mig_full", "--update-config"]);
		expect(oneUser.code, oneUser.out).to.equal(1);
		expect(fs.readFileSync(path.join(home, "config.js"), "utf8")).to.include(
			'\tmessageStorage: ["sqlite", "text"], // kept'
		);

		const everyone = await run(["--update-config"]);
		expect(everyone.code, everyone.out).to.equal(0);
		expect(everyone.out).to.include("Done. config.js now says");
		const config = fs.readFileSync(path.join(home, "config.js"), "utf8");
		expect(config).to.include('\tmessageStorage: ["mariadb", "text"], // kept');
		expect(config).to.include('// messageStorage: ["sqlite"],');

		fs.writeFileSync(
			path.join(home, "config.js"),
			`module.exports = {\n\tmariadb: ${JSON.stringify(dbConfig)},\n};\n`
		);
		const noKey = await run(["--update-config"]);
		expect(noKey.code, noKey.out).to.equal(0);
		expect(noKey.out).to.include("Add this line");
		expect(noKey.out).to.not.include("re-run");
		fs.writeFileSync(path.join(home, "config.js"), config);

		const again = await run(["--sqlite", stock, "--user", "mig_full"]);
		expect(again.code, again.out).to.equal(0);
		expect(again.out).to.include("copied 0 messages");
		expect(await destRows("mig_full")).to.deep.equal(expected);

		const ft = (await conn.query(
			"SELECT COUNT(*) AS c FROM information_schema.statistics WHERE table_schema = DATABASE() " +
				"AND table_name = 'messages' AND index_type = 'FULLTEXT'"
		)) as {c: number}[];
		expect(Number(ft[0].c), "full-text index built at the end").to.be.greaterThan(0);
	}, 120000);

	it("serves the copied history exactly as sqlite did", async function () {
		const sqlite = new SqliteMessageStorage("migrate");
		sqlite._enable(stock);
		Config.values.mariadb = {...dbConfig, connectionLimit: 4};
		const maria = new MariaDbMessageStorage("mig_full");
		maria.enable();

		try {
			for (const name of channels) {
				for (const uuid of networks) {
					const strip = (list: Msg[]) =>
						list.map((m) => {
							const copy: Record<string, unknown> = {...m};
							delete copy.id;
							delete copy.dbId;
							return copy;
						});
					let id = 0;
					const a = await sqlite.getMessages(
						{uuid} as Network,
						{name} as Chan,
						() => id++
					);
					id = 0;
					const b = await maria.getMessages(
						{uuid} as Network,
						{name} as Chan,
						() => id++
					);
					expect(strip(b), `${uuid} ${name}`).to.deep.equal(strip(a));
				}
			}
		} finally {
			await sqlite.close();
			await maria.close();
		}
	}, 120000);

	it("resumes after being killed mid-copy with no duplicates and no loss", async function () {
		let partial = 0;

		// Killed as soon as the first batches are committed, like a crash or an
		// out-of-memory kill. Retried with smaller batches if it finished first.
		for (const batch of ["10", "5", "2"]) {
			await clear("mig_kill");
			const {child, done} = start([
				"--sqlite",
				stock,
				"--user",
				"mig_kill",
				"--batch",
				batch,
			]);
			let finished = false;
			void done.then(() => (finished = true));

			while (!finished) {
				const [{c}] = (await conn.query(
					"SELECT COUNT(*) AS c FROM messages WHERE user = 'mig_kill'"
				)) as {c: number}[];

				if (Number(c) > 0) {
					child.kill("SIGKILL");
					break;
				}
			}

			await done;
			partial = (await destRows("mig_kill")).length;

			if (partial > 0 && partial < expected.length) {
				break;
			}
		}

		expect(partial, "rows committed before the kill").to.be.within(1, expected.length - 1);

		const resumed = await run(["--sqlite", stock, "--user", "mig_kill", "--batch", "25"]);
		expect(resumed.code, resumed.out).to.equal(0);
		expect(resumed.out).to.include("resuming after source id");
		expect(await destRows("mig_kill")).to.deep.equal(expected);
	}, 300000);

	it("copies a store from before msgid existed", async function () {
		const file = path.join(dir, "old.sqlite3");
		await writeStore(file, 300);
		downgrade(file, PRE_MSGID_VERSION);
		const rows = sourceRows(file);
		expect(rows.every((r) => r.msgid === null)).to.be.true;

		const res = await run(["--sqlite", file, "--user", "mig_old"]);
		expect(res.code, res.out).to.equal(0);
		expect(await destRows("mig_old")).to.deep.equal(rows);
	}, 120000);

	it("refuses a store too old to have row ids, and says how to upgrade it", async function () {
		const file = path.join(dir, "ancient.sqlite3");
		const db = new DatabaseSync(file);
		db.exec(
			"CREATE TABLE options (name TEXT, value TEXT, CONSTRAINT name_unique UNIQUE (name))"
		);
		db.exec(
			"CREATE TABLE messages (network TEXT, channel TEXT, time INTEGER, type TEXT, msg TEXT)"
		);
		db.exec("INSERT INTO options VALUES ('schema_version', '1520239200')");
		db.close();

		const res = await run(["--sqlite", file, "--user", "mig_ancient"]);
		expect(res.code).to.equal(1);
		expect(res.out).to.include("Refused:");
		expect(res.out).to.include("thelounge storage migrate");
	}, 60000);

	it("refuses a store from a schema version it does not know", async function () {
		const file = path.join(dir, "future.sqlite3");
		await writeStore(file, 5);
		const db = new DatabaseSync(file);
		db.exec("UPDATE options SET value = '9999999999999' WHERE name = 'schema_version'");
		db.close();

		const res = await run(["--sqlite", file, "--user", "mig_future"]);
		expect(res.code).to.equal(1);
		expect(res.out).to.include("does not know");
	}, 60000);

	it("refuses another file for a user already copied, unless forced", async function () {
		const other = path.join(dir, "other.sqlite3");
		await writeStore(other, 50, 5000);

		const refused = await run(["--sqlite", other, "--user", "mig_old"]);
		expect(refused.code).to.equal(1);
		expect(refused.out).to.include("different sqlite file");

		const forced = await run(["--sqlite", other, "--user", "mig_old", "--force"]);
		expect(forced.code, forced.out).to.equal(0);
		expect(await destRows("mig_old")).to.have.lengthOf(350);
	}, 120000);

	it("refuses to add to history it did not write, unless forced", async function () {
		const file = path.join(dir, "empty-ish.sqlite3");
		await writeStore(file, 10);
		await conn.query(
			"INSERT INTO messages (user, network, channel, time, type, msg) VALUES ('mig_empty', ?, '#x', 1, 'message', '{}')",
			[networks[0]]
		);

		const refused = await run(["--sqlite", file, "--user", "mig_empty"]);
		expect(refused.code).to.equal(1);
		expect(refused.out).to.include("did not copy");

		const forced = await run(["--sqlite", file, "--user", "mig_empty", "--force"]);
		expect(forced.code, forced.out).to.equal(0);
		expect(await destRows("mig_empty")).to.have.lengthOf(11);
	}, 120000);

	it("handles an empty store", async function () {
		const file = path.join(dir, "empty.sqlite3");
		await writeStore(file, 0);
		downgrade(file, STOCK_VERSION);
		await clear("mig_empty");

		const res = await run(["--sqlite", file, "--user", "mig_empty"]);
		expect(res.code, res.out).to.equal(0);
		expect(res.out).to.include("copied 0 messages");
		expect(await destRows("mig_empty")).to.be.empty;
	}, 60000);

	it("reads a store that a live server is still writing, then picks up the rest", async function () {
		const file = path.join(logs, "mig_wal.sqlite3");
		// Left open: the rows sit in the write-ahead log, not yet in the file.
		const live = await writeStore(file, 400, 0, true);

		try {
			const first = await run(["--sqlite", file, "--user", "mig_wal"]);
			expect(first.code, first.out).to.equal(0);
			expect(await destRows("mig_wal")).to.have.lengthOf(400);

			for (let n = 400; n < 450; n++) {
				await live.index(
					{uuid: networks[n % 3]} as Network,
					{name: channels[n % channels.length]} as Chan,
					sampleMessage(n)
				);
			}

			const second = await run(["--sqlite", file, "--user", "mig_wal"]);
			expect(second.code, second.out).to.equal(0);
			expect(await destRows("mig_wal")).to.deep.equal(sourceRows(file));
		} finally {
			await live.close();
		}
	}, 120000);

	it("salvages what it can read from a damaged file and reports the rest", async function () {
		const file = path.join(dir, "bad.sqlite3");
		fs.copyFileSync(stock, file);
		const size = fs.statSync(file).size;
		fs.truncateSync(file, Math.floor(size * 0.6));

		const res = await run(["--sqlite", file, "--user", "mig_bad"]);
		expect(res.code, res.out).to.equal(2);
		expect(res.out).to.include("SKIPPED unreadable source rows");

		const got = await destRows("mig_bad");
		expect(got.length).to.be.greaterThan(0).and.lessThan(expected.length);

		// Whatever came through is an in-order subsequence of the original.
		let i = 0;

		for (const row of got) {
			while (i < expected.length && JSON.stringify(expected[i]) !== JSON.stringify(row)) {
				i++;
			}

			expect(i, "row from the damaged file matches the original").to.be.lessThan(
				expected.length
			);
			i++;
		}
	}, 120000);

	it("copies the reactions of a store written by this fork", async function () {
		const file = path.join(dir, "fork.sqlite3");
		const store = await writeStore(file, 20, 0, true);
		await store.addReaction({uuid: networks[0]} as Network, {name: "#Lounge"} as Chan, {
			target: "id-0",
			reaction: "👍",
			nick: "Bob",
			time: 5,
		});
		await store.close();

		for (let pass = 0; pass < 2; pass++) {
			const res = await run(["--sqlite", file, "--user", "mig_fork"]);
			expect(res.code, res.out).to.equal(0);
		}

		const rows = (await conn.query(
			"SELECT channel, target, nick, reaction FROM reactions WHERE user = 'mig_fork'"
		)) as unknown[];
		expect(rows).to.deep.equal([
			{channel: "#lounge", target: "id-0", nick: "Bob", reaction: "👍"},
		]);
		expect(await destRows("mig_fork")).to.deep.equal(sourceRows(file));
	}, 120000);
});

describe.skipIf(!enabled)("history importers", function () {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lounge-import-"));
	const uuid = "5b5b5b5b-1111-4222-8333-944444444444";
	const usersJson = path.join(dir, "importer.json");
	const connArgs = [
		"--host",
		dbConfig.host,
		"--port",
		String(dbConfig.port),
		"--dbuser",
		dbConfig.user,
		"--database",
		dbConfig.database,
	];
	let conn: Connection;

	function script(name: string, args: string[]): Promise<Run> {
		const child = spawn(
			process.execPath,
			["--import", "tsx", path.resolve("scripts", name), ...args, ...connArgs],
			{env: {...process.env, MARIADB_PASSWORD: dbConfig.password}}
		);
		let out = "";
		child.stdout.on("data", (d: Buffer) => (out += d.toString()));
		child.stderr.on("data", (d: Buffer) => (out += d.toString()));
		return new Promise((resolve) => child.on("close", (code) => resolve({code, out})));
	}

	async function count(channel: string, time?: number) {
		const rows = (await conn.query(
			"SELECT COUNT(*) AS c FROM messages WHERE user = 'importer' AND channel = ?" +
				(time === undefined ? "" : " AND time = ?"),
			time === undefined ? [channel] : [channel, time]
		)) as {c: number}[];
		return Number(rows[0].c);
	}

	async function reset() {
		await conn.query("DELETE FROM messages WHERE user = 'importer'");
		await conn.query("DELETE FROM options WHERE name LIKE 'import_soju_window:%'");
	}

	function sojuDb(file: string, rows: {time: string; text: string}[]) {
		fs.rmSync(file, {force: true});
		const db = new DatabaseSync(file);
		db.exec("CREATE TABLE Network (id INTEGER PRIMARY KEY, name TEXT, addr TEXT, nick TEXT)");
		db.exec(
			"CREATE TABLE MessageTarget (id INTEGER PRIMARY KEY, network INTEGER, target TEXT)"
		);
		db.exec(
			"CREATE TABLE Message (id INTEGER PRIMARY KEY, target INTEGER, raw TEXT, time TEXT)"
		);
		db.exec("INSERT INTO Network VALUES (1, 'test', 'ircs://irc.test:6697', 'me')");
		db.exec("INSERT INTO MessageTarget VALUES (1, 1, '#chan')");
		const insert = db.prepare("INSERT INTO Message (target, raw, time) VALUES (1, ?, ?)");

		for (const r of rows) {
			insert.run(`:bob!b@h PRIVMSG #chan :${r.text}`, r.time);
		}

		db.close();
	}

	const sojuArgs = (file: string) => [
		"--soju",
		file,
		"--users",
		usersJson,
		"--user",
		"importer",
		"--history-end",
		"2026-07-01T00:00:00Z",
	];

	beforeAll(async function () {
		conn = await mariadb.createConnection({...dbConfig, bigIntAsNumber: true});
		fs.writeFileSync(
			usersJson,
			JSON.stringify({networks: [{uuid, host: "irc.test", name: "test", nick: "me"}]})
		);
		// Tables as the server creates them.
		Config.values.mariadb = {...dbConfig, connectionLimit: 4};
		const s = new MariaDbMessageStorage("importer");
		s.enable();
		await s.deleteChannel({uuid} as Network, {name: "#chan"} as Chan);
		await s.close();
	});

	afterAll(async function () {
		await conn.query("DROP TABLE IF EXISTS messages, reactions, options");
		await conn.end();
		fs.rmSync(dir, {recursive: true, force: true});
	});

	it("import-soju brings in history older than what was migrated", async function () {
		await reset();
		const soju = path.join(dir, "older.db");
		sojuDb(
			soju,
			Array.from({length: 100}, (_, i) => ({
				time: new Date(Date.UTC(2020, 0, 1) + i * 86400000).toISOString(),
				text: `old ${i}`,
			}))
		);
		// One migrated row, newer than everything soju holds.
		await conn.query(
			"INSERT INTO messages (user, network, channel, time, type, msg) VALUES ('importer', ?, '#chan', ?, 'message', '{}')",
			[uuid, Date.UTC(2026, 5, 30)]
		);

		const res = await script("import-soju.ts", sojuArgs(soju));
		expect(res.code, res.out).to.equal(0);
		expect(await count("#chan")).to.equal(101);

		const again = await script("import-soju.ts", sojuArgs(soju));
		expect(again.code, again.out).to.equal(0);
		expect(await count("#chan")).to.equal(101);
	}, 120000);

	it("import-soju keeps every same-millisecond sibling across an interrupted run", async function () {
		await reset();
		const soju = path.join(dir, "siblings.db");
		const t = "2024-03-01T12:00:00.000Z";
		const group = Array.from({length: 30}, (_, i) => ({time: t, text: `join ${i}`}));
		const later = Array.from({length: 10}, (_, i) => ({
			time: new Date(Date.parse(t) + (i + 1) * 1000).toISOString(),
			text: `later ${i}`,
		}));

		// The first run only got through part of the burst before it stopped.
		sojuDb(soju, group.slice(0, 9));
		expect((await script("import-soju.ts", sojuArgs(soju))).code).to.equal(0);

		sojuDb(soju, [...group, ...later]);
		const res = await script("import-soju.ts", sojuArgs(soju));
		expect(res.code, res.out).to.equal(0);
		expect(await count("#chan", Date.parse(t))).to.equal(30);
		expect(await count("#chan")).to.equal(40);
	}, 120000);

	it("import-halloy keeps a line said twice in quick succession", async function () {
		await reset();
		// halloy files are matched to a network that already carries the channel.
		await conn.query(
			"INSERT INTO messages (user, network, channel, time, type, msg) VALUES ('importer', ?, '#chan', 1, 'message', '{}')",
			[uuid]
		);
		const history = path.join(dir, "halloy");
		fs.mkdirSync(history, {recursive: true});
		const line = (ms: number) => ({
			server_time: new Date(Date.UTC(2025, 0, 1, 12) + ms).toISOString(),
			text: "+1",
			target: {Channel: {channel: "#chan", source: {User: "alice!a@h"}}},
		});
		fs.writeFileSync(path.join(history, "one.json"), JSON.stringify([line(400), line(1900)]));
		const args = ["--history", history, "--users", usersJson, "--user", "importer"];

		const res = await script("import-halloy.ts", args);
		expect(res.code, res.out).to.equal(0);
		expect(await count("#chan")).to.equal(3);

		const again = await script("import-halloy.ts", args);
		expect(again.code, again.out).to.equal(0);
		expect(await count("#chan")).to.equal(3);
	}, 120000);

	it("does not print message content when the database rejects a row", async function () {
		await reset();
		// Every row has to fit the narrowed column, so the table is emptied first.
		await conn.query("DELETE FROM messages");
		await conn.query("ALTER TABLE messages MODIFY msg VARCHAR(4) NOT NULL");
		const soju = path.join(dir, "secret.db");
		sojuDb(soju, [{time: "2024-01-01T00:00:00.000Z", text: "top secret words"}]);

		try {
			const res = await script("import-soju.ts", sojuArgs(soju));
			expect(res.code).to.equal(1);
			expect(res.out).to.include("IMPORT FAILED");
			expect(res.out).to.not.include("top secret");
			expect(res.out).to.not.include("parameters");
		} finally {
			await conn.query("ALTER TABLE messages MODIFY msg LONGTEXT NOT NULL");
		}
	}, 120000);
});
