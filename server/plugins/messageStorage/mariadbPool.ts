import mariadb from "mariadb";

import Config from "../../config";

// A MariaDbMessageStorage is constructed per user (ClientManager.loadUsers ->
// Client), but the pool must not be. mariadb's `minimumIdle` defaults to
// `connectionLimit` and _managePoolSize runs from the pool constructor, so a
// per-user pool permanently HOLDS connectionLimit connections whether that user
// is active or not: 16 users at the default 10 is 160 sockets against a server
// whose default max_connections is 151, and the 17th user simply cannot connect.
//
// Every query already carries `user` as a column, so a single process-wide pool
// serves all of them. It is reference counted because close() is per storage and
// the last one out has to be the one that ends the pool.
let pool: mariadb.Pool | undefined;
let refCount = 0;
let setupPromise: Promise<void> | undefined;

export function acquirePool(): mariadb.Pool {
	if (!pool) {
		const cfg = Config.values.mariadb;

		pool = mariadb.createPool({
			host: cfg.host,
			port: cfg.port,
			user: cfg.user,
			password: cfg.password,
			database: cfg.database,
			connectionLimit: cfg.connectionLimit,
			ssl: cfg.ssl,
			// `time` is BIGINT and would otherwise come back as a BigInt, which
			// does not survive the arithmetic the rest of the codebase does on it.
			bigIntAsNumber: true,
			// Keeps INSERT round trips down without giving up placeholders.
			prepareCacheLength: 256,
			// A failed index() is a message that never reaches the log, so wait out
			// a stalled server rather than giving up after the 10s default. Schema
			// changes on a large table hold a metadata lock for minutes.
			acquireTimeout: 120000,
			// The driver defaults this to true and then builds SqlError.message as
			// the statement PLUS every bound value, so any driver error would put
			// private message text, nicks and search terms into stderr and
			// `docker logs`.
			logParam: false,
		});
	}

	refCount++;

	return pool;
}

// Ends the pool once the last storage using it has closed. Errors are the
// caller's to swallow; teardown must not be able to keep the process up.
export async function releasePool(): Promise<void> {
	if (!pool) {
		return;
	}

	refCount = Math.max(0, refCount - 1);

	if (refCount > 0) {
		return;
	}

	const ending = pool;
	pool = undefined;
	// Dropped with the pool so a later acquire (the test suite does this) gets a
	// schema check against its own connection rather than a stale promise.
	setupPromise = undefined;

	await ending.end();
}

// The schema and the schema_version row are global, not per user, so the DDL has
// to run once per process. It used to run once per user, which meant every boot
// replayed the whole DDL array and rewrote the same options row N times, each
// behind the 120s acquireTimeout.
export function setupOnce(run: () => Promise<void>): Promise<void> {
	if (!setupPromise) {
		setupPromise = run();
	}

	return setupPromise;
}
