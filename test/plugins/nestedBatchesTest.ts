import {expect} from "chai";
import createNestedBatches from "../../server/plugins/nestedBatches";

const line = (command: string, params: string[], tags: Record<string, string> = {}) => ({
	command,
	params,
	tags,
});

describe("nested batches", function () {
	it("unwraps a labeled-response batch so the inner batch keeps its lines", function () {
		const unnest = createNestedBatches();
		const lines = [
			line("BATCH", ["+outer", "labeled-response"], {label: "ch1"}),
			line("BATCH", ["+inner", "chathistory", "#chan"], {batch: "outer"}),
			line("PRIVMSG", ["#chan", "hi"], {batch: "inner"}),
			line("BATCH", ["-inner"], {batch: "outer"}),
			line("BATCH", ["-outer"]),
			line("PRIVMSG", ["#chan", "later"], {batch: "outer"}),
		];
		lines.forEach(unnest);

		expect(lines[1].tags).to.deep.equal({label: "ch1"});
		expect(lines[2].tags).to.deep.equal({batch: "inner"});
		expect(lines[3].tags).to.deep.equal({label: "ch1"});
		// Closed batches are forgotten
		expect(lines[5].tags).to.deep.equal({batch: "outer"});
	});

	it("turns a multiline message inside history into one history line", function () {
		const unnest = createNestedBatches();
		const from = {prefix: "a!u@h", nick: "a", ident: "u", hostname: "h"};
		const lines = [
			line("BATCH", ["+h", "chathistory", "#chan"]),
			{
				...line("BATCH", ["+m", "draft/multiline", "#chan"], {batch: "h", msgid: "x1"}),
				...from,
			},
			{...line("PRIVMSG", ["#chan", "one"], {batch: "m"}), ...from},
			{
				...line("PRIVMSG", ["#chan", " and more"], {
					batch: "m",
					"draft/multiline-concat": "",
				}),
				...from,
			},
			{...line("PRIVMSG", ["#chan", "two"], {batch: "m"}), ...from},
			{...line("BATCH", ["-m"], {batch: "h"}), ...from},
			line("BATCH", ["-h"]),
		];
		const kept = lines.filter((l) => unnest(l));

		expect(kept.map((l) => l.command)).to.deep.equal(["BATCH", "PRIVMSG", "BATCH"]);
		expect(kept[1]).to.include({nick: "a", command: "PRIVMSG"});
		expect(kept[1].params).to.deep.equal(["#chan", "one and more\ntwo"]);
		expect(kept[1].tags).to.deep.equal({msgid: "x1", batch: "h"});
	});

	it("drops nested multiline batches that are not one valid message", function () {
		const unnest = createNestedBatches();
		const open = () => unnest(line("BATCH", ["+m", "draft/multiline", "#chan"], {batch: "h"}));
		const close = () => unnest(line("BATCH", ["-m"], {batch: "h"}));

		// Mixed targets
		open();
		unnest(line("PRIVMSG", ["#chan", "a"], {batch: "m"}));
		unnest(line("PRIVMSG", ["#other", "b"], {batch: "m"}));
		expect(close()).to.equal(false);

		// Too many lines
		open();

		for (let i = 0; i < 150; i++) {
			unnest(line("PRIVMSG", ["#chan", "x"], {batch: "m"}));
		}

		expect(close()).to.equal(true); // no longer collected: irc-framework ignores it
	});

	it("survives malformed lines", function () {
		const unnest = createNestedBatches();
		expect(() => {
			unnest(line("BATCH", []));
			unnest(line("BATCH", ["+"]));
			unnest(line("BATCH", ["+x", "labeled-response"]));
			unnest({command: "BATCH"} as any);
			unnest({command: "PRIVMSG", params: [], tags: {batch: "x"}});
		}).to.not.throw();
	});
});
