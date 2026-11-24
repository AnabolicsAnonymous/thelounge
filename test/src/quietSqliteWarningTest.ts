import {expect} from "chai";
import "../../server/quietSqliteWarning";

describe("quietSqliteWarning", function () {
	it("drops only the SQLite experimental warning", async function () {
		const seen: string[] = [];
		const listener = (w: Error) => seen.push(`${w.name}: ${w.message}`);
		process.on("warning", listener);

		try {
			process.emitWarning(
				"SQLite is an experimental feature and might change at any time",
				"ExperimentalWarning"
			);
			process.emitWarning("Something else is experimental", "ExperimentalWarning");
			process.emitWarning("SQLite thing", {type: "DeprecationWarning"});
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			process.off("warning", listener);
		}

		expect(seen).to.deep.equal([
			"ExperimentalWarning: Something else is experimental",
			"DeprecationWarning: SQLite thing",
		]);
	});
});
