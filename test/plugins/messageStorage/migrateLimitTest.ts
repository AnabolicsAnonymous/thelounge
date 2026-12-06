import {expect} from "chai";
import mariadb from "mariadb";
import sinon from "ts-sinon";

import {migrateSqliteToMariaDb} from "../../../server/plugins/messageStorage/migrateToMariadb";

// A version 1 store far past the size the server upgrades at boot, answered
// without a database.
function largeOldStore(queries: string[]) {
	const conn = {
		query(sql: string) {
			queries.push(sql);

			if (sql.includes("name = 'schema_version'")) {
				return Promise.resolve([{value: "1"}]);
			}

			if (sql.includes("information_schema.tables")) {
				return Promise.resolve([{n: 20000000}]);
			}

			if (sql.includes("index_type = 'FULLTEXT'")) {
				return Promise.resolve([{c: 1}]);
			}

			return Promise.resolve([]);
		},
		release: () => Promise.resolve(),
		end: () => Promise.resolve(),
	};

	return {conn, pool: {getConnection: () => Promise.resolve(conn), end: () => Promise.resolve()}};
}

describe("storage migrate-mariadb", function () {
	it("leaves the schema upgrade of a large store to `thelounge storage upgrade`", async function () {
		const queries: string[] = [];
		const said: string[] = [];
		const {conn, pool} = largeOldStore(queries);
		const connect = sinon.stub(mariadb, "createConnection").resolves(conn as any);
		const createPool = sinon.stub(mariadb, "createPool").returns(pool as any);

		try {
			const result = await migrateSqliteToMariaDb([], {
				connection: {},
				batch: 100,
				force: false,
				say: (line) => said.push(line),
				stopRequested: () => false,
			});

			expect(result).to.equal("done");
		} finally {
			connect.restore();
			createPool.restore();
		}

		expect(queries.filter((sql) => /^\s*ALTER TABLE/i.test(sql))).to.be.empty;
		expect(said.join("\n")).to.include("thelounge storage upgrade");
	});
});
