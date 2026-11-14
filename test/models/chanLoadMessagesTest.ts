import {afterAll, beforeAll, expect} from "vitest";

import Chan from "../../server/models/chan";
import Msg from "../../server/models/msg";
import Client from "../../server/client";
import Config from "../../server/config";
import Network from "../../server/models/network";
import {ChanType} from "../../shared/types/chan";
import {MessageType} from "../../shared/types/msg";

describe("Chan#loadMessages", function () {
	const wasPublic = Config.values.public;

	beforeAll(() => {
		Config.values.public = false;
	});

	afterAll(() => {
		Config.values.public = wasPublic;
	});

	it("should not load a message that arrived while history was being read", async function () {
		const emitted: {event: string; data: any}[] = [];
		let resolveHistory!: (messages: Msg[]) => void;
		let nextIdSeen = -1;

		const client = {
			name: "test",
			idMsg: 1,
			attachedClients: {},
			messageStorage: [],
			messageProvider: {
				isEnabled: false,
				getMessages(_n: Network, _c: Chan, nextId: () => number) {
					nextIdSeen = nextId();
					return new Promise<Msg[]>((resolve) => (resolveHistory = resolve));
				},
			},
			emit: (event: string, data: any) => emitted.push({event, data}),
		} as unknown as Client;

		const network = {
			irc: {network: {cap: {isEnabled: () => false}}},
		} as unknown as Network;

		const chan = new Chan({name: "carol", type: ChanType.QUERY});
		const loading = chan.loadMessages(client, network);

		const time = new Date();
		const live = new Msg({type: MessageType.MESSAGE, text: "hello", time});
		live.from.nick = "carol";
		chan.pushMessage(client, live);

		// The store had already written the live message when it answered.
		const stored = new Msg({type: MessageType.MESSAGE, text: "hello", time, id: 50});
		stored.from.nick = "carol";
		const older = new Msg({
			type: MessageType.MESSAGE,
			text: "earlier",
			time: new Date(time.getTime() - 60000),
			id: 49,
		});
		older.from.nick = "carol";

		resolveHistory([older, stored]);
		await loading;

		expect(chan.messages.map((m) => m.text)).to.deep.equal(["earlier", "hello"]);
		expect(nextIdSeen).to.be.below(live.id);

		const more = emitted.find((e) => e.event === "more");
		expect(more?.data.messages.map((m: Msg) => m.text)).to.deep.equal(["earlier"]);
	});

	it("should still ask for playback when every stored row arrived live", async function () {
		const time = new Date(1700000000000);
		const raw: string[][] = [];
		let resolveHistory!: (messages: Msg[]) => void;

		const client = {
			name: "test",
			idMsg: 1,
			attachedClients: {},
			messageStorage: [],
			messageProvider: {
				isEnabled: false,
				getMessages: () => new Promise<Msg[]>((resolve) => (resolveHistory = resolve)),
			},
			emit: () => undefined,
		} as unknown as Client;

		const network = {
			irc: {
				network: {cap: {isEnabled: (cap: string) => cap === "znc.in/playback"}},
				raw: (...args: string[]) => raw.push(args),
			},
		} as unknown as Network;

		const chan = new Chan({name: "#chan", type: ChanType.CHANNEL});
		const loading = chan.loadMessages(client, network);

		const live = new Msg({type: MessageType.MESSAGE, text: "hello", time});
		live.from.nick = "carol";
		chan.pushMessage(client, live);

		const stored = new Msg({type: MessageType.MESSAGE, text: "hello", time, id: 50});
		stored.from.nick = "carol";
		resolveHistory([stored]);
		await loading;

		expect(raw).to.deep.equal([["ZNC", "*playback", "PLAY", "#chan", "1700000000"]]);
	});
});
