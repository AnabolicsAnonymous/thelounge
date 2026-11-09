import mariadb from "mariadb";

import Config from "../../config";

// One process-wide pair of pools rather than one per user: mariadb's
// `minimumIdle` defaults to `connectionLimit`, so per-user pools would hold
// users x connectionLimit sockets open. Every query carries `user` anyway.
//
// Writes get their own pool so that no amount of searching or history loading
// can make a message INSERT queue behind reads. Reference counted because
// close() is per storage and the last one out ends the pools.
export type Pools = {read: mariadb.Pool; write: mariadb.Pool};

let pools: Pools | undefined;
let refCount = 0;
let setupPromise: Promise<void> | undefined;

function createPool(connectionLimit: number, acquireTimeout: number) {
	const cfg = Config.values.mariadb;

	return mariadb.createPool({
		host: cfg.host,
		port: cfg.port,
		user: cfg.user,
		password: cfg.password,
		database: cfg.database,
		connectionLimit,
		ssl: cfg.ssl,
		// `time` is BIGINT; a BigInt does not survive the arithmetic done on it.
		bigIntAsNumber: true,
		prepareCacheLength: 256,
		acquireTimeout,
		// Otherwise SqlError.message carries every bound value, i.e. message text.
		logParam: false,
	});
}

export function acquirePools(): Pools {
	if (!pools) {
		const limit = Math.max(2, Config.values.mariadb.connectionLimit);
		const writers = Math.max(1, Math.floor(limit / 2));

		pools = {
			// A failed write is a lost message, so wait out a stalled server.
			write: createPool(writers, 120000),
			// A read nobody is waiting for any more is worth less than a free slot.
			read: createPool(limit - writers, 30000),
		};
	}

	refCount++;

	return pools;
}

// Errors are the caller's to swallow; teardown must not keep the process up.
export async function releasePools(): Promise<void> {
	if (!pools) {
		return;
	}

	refCount = Math.max(0, refCount - 1);

	if (refCount > 0) {
		return;
	}

	const ending = pools;
	pools = undefined;
	setupPromise = undefined;

	await Promise.all([ending.read.end(), ending.write.end()]);
}

// The schema is global, so it is set up once per process, not once per user.
export function setupOnce(run: () => Promise<void>): Promise<void> {
	if (!setupPromise) {
		setupPromise = run();
	}

	return setupPromise;
}
