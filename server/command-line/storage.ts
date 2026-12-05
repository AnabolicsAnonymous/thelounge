import fs from "fs";
import path from "path";
import mariadb from "mariadb";
import log from "../log";
import {Command} from "commander";
import ClientManager from "../clientManager";
import Utils from "./utils";
import Config from "../config";
import SqliteMessageStorage from "../plugins/messageStorage/sqlite";
import {StorageCleaner} from "../storageCleaner";
import {
	migrateSqliteToMariaDb,
	MigrationJob,
	MigrationRefused,
} from "../plugins/messageStorage/migrateToMariadb";
import {
	checkConnection,
	currentSchemaVersion,
	ensureSchema,
} from "../plugins/messageStorage/mariadbSchema";

const program = new Command("storage").description(
	"various utilities related to the message storage"
);

program
	.command("migrate-mariadb")
	.argument("[user]", "copy this user only, all users if not provided")
	.description("Copy sqlite message history into the MariaDB database set up in config.js")
	.option("--force", "copy even if MariaDB already holds history for the user from elsewhere")
	.option("--batch <rows>", "rows copied per transaction", "5000")
	.option("--update-config", "when done, switch messageStorage in config.js to mariadb")
	.on("--help", Utils.extraHelp)
	.action(function (user: string | undefined, options: Record<string, any>) {
		runMariaDbMigration(user, options).then(
			(code) => {
				process.exitCode = code;
			},
			(err: any) => {
				log.error(
					err instanceof MigrationRefused
						? `Refused: ${err.message}`
						: `Failed: ${err?.sqlMessage ?? err?.message ?? String(err)}`
				);
				process.exitCode = 1;
			}
		);
	});

program
	.command("upgrade")
	.description("Upgrade the MariaDB message tables to the current schema; stop The Lounge first")
	.on("--help", Utils.extraHelp)
	.action(function () {
		runSchemaUpgrade().catch((err: any) => {
			log.error(`Failed: ${err?.sqlMessage ?? err?.message ?? String(err)}`);
			process.exitCode = 1;
		});
	});

program
	.command("migrate")
	.argument("[username]", "migrate a specific user only, all if not provided")
	.description("Migrate message storage where needed")
	.on("--help", Utils.extraHelp)
	.action(function (user) {
		try {
			runMigrations(user);
		} catch (err: any) {
			log.error(err.toString());
			process.exit(1);
		}
	});

program
	.command("clean")
	.argument("[user]", "clean messages for a specific user only, all if not provided")
	.description("Delete messages from the DB based on the storage policy")
	.on("--help", Utils.extraHelp)
	.action(function (user) {
		runCleaning(user).catch((err: any) => {
			log.error(err.toString());
			process.exit(1);
		});
	});

// Both subcommands drive the sqlite store directly. Constructing one when sqlite
// is not the configured provider does not fail — `enable()` happily creates a new
// empty database file — it just reports success having touched nothing, which is
// the most misleading outcome available. Refuse instead.
function requireSqliteProvider(what: string) {
	if (!Config.values.messageStorage.includes("sqlite")) {
		throw new Error(
			`${what} operates on the sqlite message store, but messageStorage is ` +
				`configured as [${Config.values.messageStorage.join(", ")}]. ` +
				`Nothing to do.`
		);
	}
}

function runMigrations(user?: string) {
	requireSqliteProvider("storage migrate");

	const manager = new ClientManager();
	const users = manager.getUsers();

	if (user) {
		if (!users.includes(user)) {
			throw new Error(`invalid user ${user}`);
		}

		return migrateUser(manager, user);
	}

	for (const name of users) {
		migrateUser(manager, name);
		// if any migration fails we blow up,
		// chances are the rest won't complete either
	}
}

// runs sqlite migrations for a user, which must exist
function migrateUser(manager: ClientManager, user: string) {
	log.info("handling user", user);

	if (!isUserLogEnabled(manager, user)) {
		log.info("logging disabled for user", user, ". Skipping");
		return;
	}

	const sqlite = new SqliteMessageStorage(user);
	sqlite.enable();
	void sqlite.close();
	log.info("user", user, "migrated successfully");
}

function isUserLogEnabled(manager: ClientManager, user: string): boolean {
	const conf = manager.readUserConfig(user);

	if (!conf) {
		log.error("Could not open user configuration of", user);
		return false;
	}

	return conf.log;
}

async function runCleaning(user: string) {
	requireSqliteProvider("storage clean");

	const manager = new ClientManager();
	const users = manager.getUsers();

	if (user) {
		if (!users.includes(user)) {
			throw new Error(`invalid user ${user}`);
		}

		return cleanUser(manager, user);
	}

	for (const name of users) {
		await cleanUser(manager, name);
		// if any migration fails we blow up,
		// chances are the rest won't complete either
	}
}

async function cleanUser(manager: ClientManager, user: string) {
	log.info("handling user", user);

	if (!isUserLogEnabled(manager, user)) {
		log.info("logging disabled for user", user, ". Skipping");
		return;
	}

	const sqlite = new SqliteMessageStorage(user);
	sqlite.enable();
	const cleaner = new StorageCleaner(sqlite);
	const num_deleted = await cleaner.runDeletesNoLimit();
	log.info(`deleted ${num_deleted} messages`);
	log.info("running a vacuum now, this might take a while");

	if (num_deleted > 0) {
		sqlite.vacuum();
	}

	await sqlite.close();
	log.info(`cleaning messages for ${user} has been successful`);
}

async function runSchemaUpgrade() {
	const cfg = Config.values.mariadb;
	const connection = {
		host: cfg.host,
		port: cfg.port,
		user: cfg.user,
		password: cfg.password,
		database: cfg.database,
		ssl: cfg.ssl,
	};
	await checkConnection(connection);
	const conn = await mariadb.createConnection(connection);
	const started = Date.now();

	try {
		log.info(`Upgrading the message tables in ${cfg.database} on ${cfg.host}...`);
		await ensureSchema(conn, {fullText: true, log: (line) => log.info(line)});
	} finally {
		await conn.end();
	}

	log.info(
		`Done in ${((Date.now() - started) / 1000).toFixed(1)}s: ` +
			`the schema is version ${currentSchemaVersion}.`
	);
}

// Exit status: 0 done, 1 failed or refused, 2 done but unreadable rows were
// skipped (listed in the output), 130 interrupted.
async function runMariaDbMigration(user: string | undefined, options: Record<string, any>) {
	const batch = Number(options.batch);

	if (!Number.isInteger(batch) || batch < 1) {
		throw new Error("--batch must be a positive integer");
	}

	if (user && options.updateConfig) {
		throw new MigrationRefused(
			"--update-config switches every user to MariaDB, so it needs every user copied: " +
				"run it without a user name"
		);
	}

	const logs = Config.getUserLogsPath();
	const all: MigrationJob[] = fs.existsSync(logs)
		? fs
				.readdirSync(logs)
				.filter((f) => f.endsWith(".sqlite3"))
				.map((f) => ({user: f.slice(0, -".sqlite3".length), sqlite: path.join(logs, f)}))
		: [];
	const jobs = user ? all.filter((j) => j.user === user) : all;

	if (jobs.length === 0) {
		throw new Error(
			user
				? `no sqlite history for user '${user}' in ${logs}`
				: `no sqlite history in ${logs}`
		);
	}

	const users = new ClientManager().getUsers();

	for (const job of jobs.filter((j) => !users.includes(j.user))) {
		log.warn(`${job.sqlite}: no such user any more, copying anyway`);
	}

	log.info(
		"This only reads the sqlite files, so The Lounge may keep running on sqlite meanwhile. " +
			"Anything it logs after a user is copied is not included: for a complete move, stop " +
			"The Lounge and run this again (it only copies what is new), then switch the config."
	);

	let stop = false;

	const onSignal = () => {
		if (stop) {
			process.exit(130);
		}

		stop = true;
		log.warn("Stopping after the current batch. Run the same command again to continue.");
	};

	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const cfg = Config.values.mariadb;
	const result = await migrateSqliteToMariaDb(jobs, {
		connection: {
			host: cfg.host,
			port: cfg.port,
			user: cfg.user,
			password: cfg.password,
			database: cfg.database,
			ssl: cfg.ssl,
		},
		batch,
		force: Boolean(options.force),
		say: (line) => log.info(line),
		stopRequested: () => stop,
	});

	process.off("SIGINT", onSignal);
	process.off("SIGTERM", onSignal);

	if (result === "stopped") {
		// stdout as well as stderr, so it is not lost among the progress lines.
		const resume = `thelounge storage migrate-mariadb${user ? ` ${user}` : ""}${
			options.force ? " --force" : ""
		}`;
		log.info(
			`INTERRUPTED: the copy is NOT complete. To continue where it stopped, run: ${resume}`
		);
		log.warn("Interrupted before the copy was complete.");
		return 130;
	}

	if (result === "skipped") {
		log.warn("Done, but some unreadable rows were skipped (listed above).");

		if (options.updateConfig) {
			log.warn("Not changing config.js: not every message was copied.");
		}
	}

	switchConfig(Boolean(options.updateConfig) && result === "done");
	return result === "skipped" ? 2 : 0;
}

function switchConfig(update: boolean) {
	const wanted = Config.values.messageStorage.map((s) => (s === "sqlite" ? "mariadb" : s));

	if (!wanted.includes("mariadb")) {
		wanted.unshift("mariadb");
	}

	if (Config.values.messageStorage.includes("mariadb")) {
		log.info("Done. MariaDB is already the message storage.");
		return;
	}

	const list = JSON.stringify(wanted).replace(/,/g, ", ");
	const line = `messageStorage: ${list},`;
	const file = Config.getConfigPath();
	// Only a key that starts its line, bare or quoted, so a commented-out line
	// never matches; only the array after it is replaced.
	const pattern = /^(\s*(["']?)messageStorage\2\s*:\s*)\[[^\]]*\]/m;

	if (!update) {
		log.info(
			`Done. To use MariaDB, set this in ${file} (or re-run with --update-config) ` +
				`and restart The Lounge:\n    ${line}`
		);
		return;
	}

	const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";

	if (!pattern.test(text)) {
		log.warn(
			`Done copying, but ${file} has no messageStorage line to change. Add this line ` +
				`inside module.exports and restart The Lounge:\n    ${line}`
		);
		return;
	}

	// A crash mid-write must not leave a truncated config.js behind.
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, text.replace(pattern, `$1${list}`));
	fs.chmodSync(temp, fs.statSync(file).mode & 0o7777);
	fs.renameSync(temp, file);

	if (!effectiveMessageStorage(file).includes("mariadb")) {
		log.warn(
			`Done copying, but ${file} still does not select mariadb after the edit. Set this ` +
				`line yourself and restart The Lounge:\n    ${line}`
		);
		return;
	}

	log.info(`Done. config.js now says: ${line} Restart The Lounge to use MariaDB.`);
}

function effectiveMessageStorage(file: string): string[] {
	try {
		delete require.cache[require.resolve(file)];
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		return ((require(file) as {messageStorage?: string[]}).messageStorage ?? []).map(String);
	} catch {
		return [];
	}
}

export default program;
