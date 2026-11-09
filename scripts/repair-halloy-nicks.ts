/**
 * One-shot repair for halloy-imported rows whose speaker was stored as a whole
 * hostmask ("alice!~a@host") instead of a nick.
 *
 * Run the dry run FIRST and read what it prints:
 *
 *   MARIADB_PASSWORD=secret ts-node scripts/repair-halloy-nicks.ts \
 *     --users ~/.thelounge/users/alice.json --user alice --host 10.0.0.1 --dry-run
 *
 * then the same command without --dry-run.
 *
 * Three things are deliberate here:
 *
 * 1. The split runs in JS, through the importer's own splitHalloyUser, so a
 *    repaired row and a row imported after the fix agree on the same speaker.
 *    Expressing "a '!' wins over an '@'" as nested SUBSTRING_INDEX/CASE in SQL
 *    would be unreviewable, and any divergence between the two would silently
 *    defeat the importer's dedupe. The one deliberate difference is the bare
 *    'nick@host' form: the importer always splits it, this script only with
 *    --split-bare-at, because an import can be redone from the files on disk
 *    and a wrong rewrite here destroys the only copy. See MANGLED below.
 *
 * 2. Every user shares one schema, so `user = ?` is on every statement. Without
 *    it this rewrites other people's messages.
 *
 * 3. `self` is only recomputed for rows carrying halloy's signature (no msgid).
 *    soju rows can match the same predicate, but their `self` was decided at
 *    import against the raw IRC prefix and is already correct.
 *
 * The `text` column needs no repair: it only ever held the message body, which
 * never contained the nick.
 */
import mariadb from "mariadb";
import fs from "fs";
import {splitHalloyUser} from "./import-halloy";

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
	const args: Args = {};

	for (let i = 0; i < argv.length; i++) {
		if (!argv[i].startsWith("--")) {
			continue;
		}

		const key = argv[i].slice(2);
		const next = argv[i + 1];

		if (next === undefined || next.startsWith("--")) {
			args[key] = true;
		} else {
			args[key] = next;
			i++;
		}
	}

	return args;
}

const args = parseArgs(process.argv.slice(2));
const usersPath = String(args.users ?? "");
const userName = String(args.user ?? "");
const dryRun = Boolean(args["dry-run"]);
const splitBareAt = Boolean(args["split-bare-at"]);
const pageSize = Number(args.page ?? 5000);
const SAMPLE_LIMIT = 50;
const REPORT_EVERY = 100000;

// Which rows are even worth parsing. A "!" cannot occur in an IRC nick, and no
// nick may start with a mode sigil or with the space halloy leaves where an
// empty access-level prefix was, so both are unambiguous evidence of the bug.
// The real decision is still made in JS below, so a row that slips through here
// is simply skipped as a no-op.
//
// A bare "nick@host" with no "!" is deliberately NOT split by default. It is
// the one form that cannot be told apart from a nick that legitimately contains
// an "@" — which halloy permits — and rewriting one of those is not idempotent:
// a second run would split the already-correct result again. --split-bare-at
// opts in for a single supervised pass, after reading the dry run.
//
// The same flag is handed to splitHalloyUser below, and that is where the
// guarantee actually lives. Excluding "@" from this predicate is not enough:
// halloy's display string is "{access_levels}{is_bot} {nickname}...", so with
// empty access levels nearly every mangled row is stored with a LEADING SPACE
// and is selected by the other half of the predicate anyway. A stored " ni@ck"
// would then reach the splitter and come back as nick "ni" + hostmask "@ck",
// overwriting the only copy of the blob — the exact rewrite this flag exists to
// prevent. Gated, such a row still has its leading space stripped and keeps its
// "@", which is both correct and idempotent.
const NICK = "JSON_VALUE(msg, '$.from.nick')";
const MANGLED = `${NICK} REGEXP '${splitBareAt ? "[!@]" : "[!]"}|^[ ~&@%+]'`;

if (!usersPath || !userName) {
	console.error("usage: --users <user.json> --user <name>");
	console.error("       [--host H] [--port P] [--dbuser U] [--database D]");
	console.error("       [--page N] [--dry-run] [--split-bare-at]");
	console.error("       password comes from MARIADB_PASSWORD");
	process.exit(1);
}

function human(n: number) {
	return n.toLocaleString("en-US");
}

async function main() {
	const userConfig = JSON.parse(fs.readFileSync(usersPath, "utf8")) as {
		networks: {uuid: string; name: string; nick: string}[];
	};

	// uuid -> the nick this user had on that network, which is the only thing
	// `self` can be decided against.
	const ownNick = new Map(userConfig.networks.map((n) => [n.uuid, n.nick]));

	if (args.password) {
		console.warn("--password is deprecated, pass MARIADB_PASSWORD in the environment instead");
	}

	const pool = mariadb.createPool({
		host: String(args.host ?? "127.0.0.1"),
		port: Number(args.port ?? 3306),
		user: String(args.dbuser ?? "thelounge"),
		password: String(process.env.MARIADB_PASSWORD ?? args.password ?? ""),
		database: String(args.database ?? "thelounge"),
		connectionLimit: 2,
		bigIntAsNumber: true,
		acquireTimeout: 120000,
		// Otherwise a driver error quotes every bound value, i.e. message text.
		logParam: false,
	});

	const conn = await pool.getConnection();

	try {
		const update = "UPDATE messages SET msg = ? WHERE id = ? AND user = ?";
		const samples: string[] = [];
		const started = Date.now();

		// Paging on the primary key rather than on OFFSET keeps this to a single
		// pass: rows already rewritten fall out of the predicate, and an OFFSET
		// would then skip past the rows that shift down to take their place.
		let cursor = 0;
		let nextReport = REPORT_EVERY;
		let scanned = 0;
		let repaired = 0;
		let selfFixed = 0;
		let skipped = 0;

		for (;;) {
			const rows = (await conn.query(
				`SELECT id, network, msgid, msg FROM messages ` +
					`WHERE user = ? AND id > ? AND ${MANGLED} ORDER BY id LIMIT ?`,
				[userName, cursor, pageSize]
			)) as {id: number; network: string; msgid: string | null; msg: string}[];

			if (rows.length === 0) {
				break;
			}

			cursor = rows[rows.length - 1].id;
			scanned += rows.length;

			const values: unknown[][] = [];

			for (const row of rows) {
				let parsed: any;

				try {
					parsed = JSON.parse(row.msg);
				} catch {
					skipped++;
					continue;
				}

				const raw = parsed?.from?.nick;

				if (typeof raw !== "string") {
					skipped++;
					continue;
				}

				// Same gate as the SQL predicate above, so the documented promise
				// holds for the rows that are actually selected, not just for the
				// ones the predicate would have rejected.
				const split = splitHalloyUser(raw, splitBareAt);

				// Re-running this script must be free, and a nick that is already
				// bare (or that would split to nothing) is left exactly as it is.
				if (!split.nick || split.nick === raw) {
					skipped++;
					continue;
				}

				parsed.from.nick = split.nick;

				// The host was thrown away into the nick, so put it back where join
				// and part messages expect it — without overwriting a hostmask that
				// some other importer already got right.
				if (split.hostmask && !parsed.hostmask) {
					parsed.hostmask = split.hostmask;
				}

				// halloy rows carry no msgid. soju rows can also match the predicate
				// above, and their `self` was computed against a different and
				// correct source of truth, so it is left alone.
				if (row.msgid === null) {
					const mine = ownNick.get(row.network);

					if (mine) {
						const self = split.nick.toLowerCase() === mine.toLowerCase();

						if (self !== Boolean(parsed.self)) {
							selfFixed++;
						}

						parsed.self = self;
					}
				}

				if (samples.length < SAMPLE_LIMIT) {
					samples.push(
						`${raw}  ->  ${split.nick}${split.hostmask ? `  (${split.hostmask})` : ""}`
					);
				}

				repaired++;
				values.push([JSON.stringify(parsed), row.id, userName]);
			}

			if (values.length && !dryRun) {
				await conn.batch(update, values);
			}

			if (scanned >= nextReport) {
				console.log(
					`  ${human(scanned)} candidate rows examined, ${human(repaired)} rewritten`
				);
				nextReport = scanned + REPORT_EVERY;
			}

			if (rows.length < pageSize) {
				break;
			}
		}

		if (samples.length) {
			console.log(`\nfirst ${samples.length} transformations:`);

			for (const line of samples) {
				console.log(`  ${line}`);
			}
		}

		const secs = (Date.now() - started) / 1000;
		console.log(
			`\n${dryRun ? "WOULD REPAIR" : "repaired"} ${human(repaired)} of ${human(scanned)} ` +
				`candidate rows in ${secs.toFixed(0)}s (${human(skipped)} already clean, ` +
				`${human(selfFixed)} self flags corrected)`
		);

		if (dryRun) {
			console.log("\nnothing was written. Re-run without --dry-run to apply.");
		} else {
			console.log("\nverify with:");
			console.log(
				`  SELECT COUNT(*) FROM messages WHERE user = '${userName}'\n` +
					`    AND ${MANGLED};   -- expect 0`
			);
			console.log(
				`  SELECT ${NICK} AS nick, COUNT(*) c FROM messages\n` +
					`    WHERE user = '${userName}' AND msgid IS NULL\n` +
					`    GROUP BY nick ORDER BY c DESC LIMIT 50;   -- expect bare nicks only`
			);
			console.log(
				`  SELECT COUNT(*) FROM messages WHERE user = '${userName}'\n` +
					`    AND msgid IS NULL AND JSON_VALUE(msg, '$.self') = 'true';   -- expect your own lines back`
			);
		}
	} finally {
		await conn.release();
		await pool.end();
	}

	console.log("\nHALLOY NICK REPAIR DONE");
}

void main().catch((e: any) => {
	console.error("REPAIR FAILED:", e?.sqlMessage ?? e?.message ?? String(e));
	process.exit(1);
});
