/**
 * Import a soju bouncer's message store into The Lounge's MariaDB store.
 *
 *   MARIADB_PASSWORD=secret ts-node scripts/import-soju.ts \
 *     --soju /var/lib/soju/soju.db \
 *     --users ~/.thelounge/users/alice.json --user alice \
 *     --host 127.0.0.1 --history-end 2026-07-01T00:00:00Z [--dry-run]
 *
 * Networks are matched between the two stores by hostname, so soju's numeric
 * network ids never leak in.
 *
 * Per channel, the span between the oldest and newest migrated row (rows up to
 * --history-end) is taken as already complete and skipped. Everything older or
 * newer is imported unless an identical row is already there, so a re-run, or a
 * run after an interruption, adds nothing twice.
 */
import crypto from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import mariadb from "mariadb";
import fs from "fs";
import {
	channelKey,
	ensureSchemaBesideServer,
	fitsChars,
	MSGID_MAX_CHARS,
} from "../server/plugins/messageStorage/mariadbSchema";

type Args = Record<string, string | boolean>;

// Every flag this script understands. Anything else is a typo, and a typo that
// is silently ignored here means importing with the wrong resume point.
const KNOWN_ARGS = new Set([
	"soju",
	"users",
	"user",
	"host",
	"port",
	"dbuser",
	"password",
	"database",
	"batch",
	"page",
	"dry-run",
	"history-end",
]);

// The subset of KNOWN_ARGS whose presence alone is the value. Everything else
// takes one, and a missing value is fatal rather than the boolean `true`: the
// same distinction scripts/migrate-sqlite-to-mariadb.ts makes.
const FLAG_ARGS = new Set(["dry-run"]);

function usage(message: string): never {
	console.error(message);
	console.error("");
	console.error("usage: --soju <db> --users <user.json> --user <name>");
	console.error("       --history-end <iso>  newest timestamp belonging to the");
	console.error("                            already-migrated history (required)");
	console.error("       [--host H] [--port P] [--dbuser U] [--database D]");
	console.error("       [--batch N] [--page N] [--dry-run]");
	console.error("       password comes from MARIADB_PASSWORD");
	process.exit(1);
}

function parseArgs(argv: string[]): Args {
	const args: Args = {};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];

		if (!arg.startsWith("--")) {
			usage(`unexpected argument: ${arg}`);
		}

		// `--key=value` has to be handled explicitly. Splitting on whitespace only
		// would store the whole "key=value" text as the key with a value of true,
		// leaving the flag indistinguishable from one that was never passed.
		const eq = arg.indexOf("=");
		const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);

		// Checked before the value is read so a typo is reported as a typo rather
		// than as a missing value for an option that does not exist.
		if (!KNOWN_ARGS.has(key)) {
			usage(`unknown argument: --${key}`);
		}

		let value: string | boolean;

		if (eq >= 0) {
			// A flag's presence is its value. `--dry-run=false` would otherwise be
			// stored as the non-empty string "false" and read back as true.
			if (FLAG_ARGS.has(key)) {
				usage(`--${key} is a flag and takes no value`);
			}

			value = arg.slice(eq + 1);
		} else if (FLAG_ARGS.has(key)) {
			value = true;
		} else {
			const next = argv[i + 1];

			// A missing value must not become the boolean `true`. `--user --host H`
			// would then write the whole import under a user literally named "true",
			// and a trailing `--page` becomes Number(true) === 1, degrading the run
			// to one sqlite query and one insert batch per row.
			if (next === undefined || next.startsWith("--")) {
				usage(`--${key} requires a value`);
			}

			value = next;
			i++;
		}

		args[key] = value;
	}

	return args;
}

const args = parseArgs(process.argv.slice(2));
const sojuPath = String(args.soju ?? "");
const usersPath = String(args.users ?? "");
const userName = String(args.user ?? "");
const dryRun = Boolean(args["dry-run"]);
const batchSize = Number(args.batch ?? 5000);
// How many converted rows are held in memory at once. Separate from the insert
// batch because it also bounds the JSON blobs built alongside them.
const pageSize = Number(args.page ?? 20000);

// argv is world-readable in `ps`, so the password belongs in the environment.
const passwordArg = typeof args.password === "string" ? args.password : "";

if (args.password !== undefined) {
	console.error("warning: --password is deprecated, use MARIADB_PASSWORD instead");
}

const dbPassword = process.env.MARIADB_PASSWORD ?? passwordArg;

if (!sojuPath || !usersPath || !userName) {
	usage("missing --soju, --users or --user");
}

if (!Number.isInteger(batchSize) || batchSize < 1 || !Number.isInteger(pageSize) || pageSize < 1) {
	usage("--batch and --page must be positive integers");
}

// --history-end is the newest timestamp that came from the migrated store.
// Anything above it arrived some other way: messages the running server logged
// itself, or history an IRCd replayed on join carrying its original server-time.
// Both look like ordinary rows, so a per-channel MAX(time) cannot be trusted as
// a resume point — a single replayed message dated yesterday would make this
// skip the entire gap behind it. Defaulting to "now" when the flag is absent or
// unparseable would silently produce exactly that untrustworthy resume point, so
// it is fatal instead.
const historyEndArg = args["history-end"];
const historyEnd = typeof historyEndArg === "string" ? Date.parse(historyEndArg) : NaN;

if (!Number.isFinite(historyEnd)) {
	usage(
		typeof historyEndArg === "string"
			? `--history-end is not a parseable date: ${historyEndArg}`
			: "--history-end <iso> is required"
	);
}

// --- IRC line parsing -------------------------------------------------------

type ParsedLine = {
	tags: Record<string, string>;
	nick: string;
	hostmask: string;
	command: string;
	params: string[];
};

const TAG_ESCAPES: Record<string, string> = {
	s: " ",
	r: "\r",
	n: "\n",
	":": ";",
	"\\": "\\",
};

// One left-to-right pass, not a chain of .replace() calls: applying \s before
// \\ decodes the escape letter of an already-escaped backslash a second time.
function unescapeTagValue(value: string): string {
	let out = "";

	for (let i = 0; i < value.length; i++) {
		if (value[i] !== "\\") {
			out += value[i];
			continue;
		}

		const next = value[++i];

		if (next === undefined) {
			break; // a dangling backslash is dropped, per IRCv3
		}

		out += TAG_ESCAPES[next] ?? next;
	}

	return out;
}

function parseIrcLine(line: string): ParsedLine | null {
	let rest = line;
	const tags: Record<string, string> = {};

	if (rest.startsWith("@")) {
		const end = rest.indexOf(" ");

		if (end < 0) {
			return null;
		}

		for (const pair of rest.slice(1, end).split(";")) {
			const eq = pair.indexOf("=");

			if (eq < 0) {
				tags[pair] = "";
			} else {
				tags[pair.slice(0, eq)] = unescapeTagValue(pair.slice(eq + 1));
			}
		}

		rest = rest.slice(end + 1);
	}

	let nick = "";
	let hostmask = "";

	if (rest.startsWith(":")) {
		const end = rest.indexOf(" ");

		if (end < 0) {
			return null;
		}

		const prefix = rest.slice(1, end);
		// RFC 2812: nickname [ [ "!" user ] "@" host ]. The user part is optional,
		// so splitting on "!" alone leaves "alice@host" as the nick and the client
		// renders a full hostmask where a name should be.
		const bang = prefix.indexOf("!");
		const at = prefix.indexOf("@");
		const split = bang >= 0 ? bang : at;

		nick = split < 0 ? prefix : prefix.slice(0, split);
		hostmask = split < 0 ? "" : prefix.slice(split + 1);
		rest = rest.slice(end + 1);
	}

	// Trailing parameter after " :" is a single value that may contain spaces.
	const params: string[] = [];
	const trailingAt = rest.indexOf(" :");
	let head = rest;
	let trailing: string | undefined;

	if (rest.startsWith(":")) {
		head = "";
		trailing = rest.slice(1);
	} else if (trailingAt >= 0) {
		head = rest.slice(0, trailingAt);
		trailing = rest.slice(trailingAt + 2);
	}

	for (const part of head.split(" ")) {
		if (part) {
			params.push(part);
		}
	}

	if (trailing !== undefined) {
		params.push(trailing);
	}

	const command = (params.shift() ?? "").toUpperCase();

	return {tags, nick, hostmask, command, params};
}

// soju binds Go time.Time values, whose default text form is
// "2006-01-02 15:04:05.999999999-07:00": a space where ISO 8601 has a T, and up
// to nine fractional digits. Normalise before parsing rather than relying on the
// engine's fallback parser to guess.
function parseSojuTime(value: unknown): number {
	// TIMESTAMP has NUMERIC affinity, so a value that did parse as a number comes
	// back as one.
	if (typeof value === "number") {
		return value < 1e11 ? value * 1000 : value;
	}

	if (typeof value !== "string") {
		return NaN;
	}

	let text = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T");
	// Date.parse only honours milliseconds; the rest is not rounding we can rely
	// on, so drop it explicitly.
	text = text.replace(/(T\d{2}:\d{2}:\d{2}\.\d{3})\d+/, "$1");

	// Without a zone designator Date.parse reads a date-time as local, which
	// would shift every row by the importing machine's offset. soju stores UTC.
	if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
		text += "Z";
	}

	return Date.parse(text);
}

// Map an IRC command onto the message types The Lounge stores.
const COMMAND_TYPES: Record<string, string> = {
	PRIVMSG: "message",
	NOTICE: "notice",
	JOIN: "join",
	PART: "part",
	QUIT: "quit",
	NICK: "nick",
	MODE: "mode",
	TOPIC: "topic",
	KICK: "kick",
	INVITE: "invite",
	CHGHOST: "chghost",
	AWAY: "away",
};

// What counts as the message body depends on the command. For PRIVMSG the last
// parameter is the text, but for JOIN it is the channel name, which must not end
// up rendered as if the user had said it.
function messageTextFor(parsed: ParsedLine): string {
	const params = parsed.params;
	const last = params[params.length - 1] ?? "";

	switch (parsed.command) {
		case "PRIVMSG":
		case "NOTICE":
		case "TOPIC":
		case "NICK":
			return last;

		// A reason is optional; without one the only parameter is the target.
		case "PART":
			return params.length > 1 ? last : "";

		// "KICK <channel> <user> [reason]" — the second parameter is the kicked
		// nick, so a bare kick with no reason has two parameters, not one.
		case "KICK":
			return params.length > 2 ? last : "";

		case "QUIT":
			return params.length > 0 ? last : "";

		// "JOIN #chan" carries nothing; extended-join adds account and realname.
		case "JOIN":
			return "";

		// Both carry only structured parameters, rendered from their own fields.
		case "INVITE":
		case "CHGHOST":
			return "";

		case "MODE":
			return params.slice(1).join(" ");

		default:
			return last;
	}
}

function toLoungeMessage(parsed: ParsedLine, ownNick: string) {
	let type = COMMAND_TYPES[parsed.command] ?? "unhandled";
	let text = messageTextFor(parsed);

	// CTCP payloads are wrapped in \u0001. "/me" is ACTION; any other CTCP
	// keeps its type but loses the delimiters, which The Lounge does not store.
	const CTCP = "\u0001";

	if (text.startsWith(CTCP)) {
		const inner = text.slice(1, text.endsWith(CTCP) ? -1 : undefined);

		if (type === "message" && /^ACTION\s/i.test(inner)) {
			type = "action";
			text = inner.slice(7);
		} else {
			text = inner;
		}
	}

	// AWAY with no message is the return, not a new away state. away.vue would
	// otherwise render "is away ()".
	if (type === "away" && !text) {
		type = "back";
	}

	const lowerOwn = ownNick.toLowerCase();

	const msg: Record<string, unknown> = {
		from: {nick: parsed.nick, mode: ""},
		text,
		self: parsed.nick.toLowerCase() === lowerOwn,
	};

	if (parsed.hostmask) {
		msg.hostmask = parsed.hostmask;
	}

	// The client renderers read fields off the blob directly and do not guard, so
	// a structurally incomplete blob renders as a half-finished sentence.
	switch (type) {
		case "nick":
			msg.new_nick = text;
			break;

		case "kick":
			msg.target = {nick: parsed.params[1] ?? "", mode: ""};
			break;

		case "invite": {
			const invited = parsed.params[0] ?? "";
			msg.target = {nick: invited, mode: ""};
			msg.channel = parsed.params[1] ?? "";
			msg.invitedYou = invited.toLowerCase() === lowerOwn;
			break;
		}

		case "chghost":
			msg.new_ident = parsed.params[0] ?? "";
			msg.new_host = parsed.params[1] ?? "";
			break;

		case "unhandled": {
			const params = [...parsed.params];

			// Numerics are addressed to us and Message.vue prints every parameter,
			// so drop the leading copy of our own nick the way
			// server/plugins/irc-events/unhandled.ts does.
			if (lowerOwn && params[0]?.toLowerCase() === lowerOwn) {
				params.shift();
			}

			msg.command = parsed.command;
			msg.params = params;
			break;
		}
	}

	return {type, text, msg};
}

// --- main -------------------------------------------------------------------

function human(n: number) {
	return n.toLocaleString("en-US");
}

// Identity of one stored row within one channel. A timestamp alone is not an
// identity: a rejoin burst puts a dozen unrelated events in the same
// millisecond, and one already-stored row would then shadow all of them.
function msgidKey(time: number, msgid: string) {
	return `${time}|id|${msgid}`;
}

function contentKey(time: number, nick: string, text: string) {
	return `${time}|${nick.toLowerCase()}|${text}`;
}

// Counted rather than a set: two identical lines in one millisecond are two
// messages, and the Nth soju copy is a duplicate only if the store already
// holds N.
function take(counts: Map<string, number>, key: string) {
	const n = counts.get(key) ?? 0;

	if (n > 0) {
		counts.set(key, n - 1);
	}

	return n > 0;
}

// The span of a channel the migrated store already covers, recorded before
// anything is imported into it, so an interrupted run cannot widen it over
// rows it never wrote.
function windowOption(user: string, network: string, channel: string) {
	const hash = crypto.createHash("sha1").update(`${user}\n${network}\n${channel}`).digest("hex");
	return `import_soju_window:${hash}`;
}

async function main() {
	const userConfig = JSON.parse(fs.readFileSync(usersPath, "utf8")) as {
		networks: {uuid: string; host: string; name: string; nick: string}[];
	};

	// host -> lounge network, so soju's own ids never matter
	const byHost = new Map<string, {uuid: string; name: string; nick: string}>();

	for (const net of userConfig.networks) {
		byHost.set(net.host.toLowerCase(), {uuid: net.uuid, name: net.name, nick: net.nick});
	}

	const soju = new DatabaseSync(sojuPath, {readOnly: true});

	const sojuNetworks = soju.prepare("SELECT id, name, addr, nick FROM Network").all() as {
		id: number;
		name: string;
		addr: string;
		nick: string;
	}[];

	// soju addresses look like ircs://irc.example.org:6697
	const netMap = new Map<number, {uuid: string; nick: string; name: string}>();

	console.log("=== network matching (by hostname) ===");

	for (const net of sojuNetworks) {
		const host = net.addr
			.replace(/^\w+:\/\//, "")
			.split(":")[0]
			.toLowerCase();
		const lounge = byHost.get(host);

		if (lounge) {
			netMap.set(net.id, {
				uuid: lounge.uuid,
				nick: net.nick || lounge.nick,
				name: lounge.name,
			});
			console.log(
				`  soju ${String(net.id).padStart(2)} ${net.name.padEnd(12)} ${host.padEnd(
					28
				)} -> ${lounge.name}`
			);
		} else {
			console.log(
				`  soju ${String(net.id).padStart(2)} ${net.name.padEnd(12)} ${host.padEnd(
					28
				)} -> NO MATCH (skipped)`
			);
		}
	}

	const pool = mariadb.createPool({
		host: String(args.host ?? "127.0.0.1"),
		port: Number(args.port ?? 3306),
		user: String(args.dbuser ?? "thelounge"),
		password: dbPassword,
		database: String(args.database ?? "thelounge"),
		connectionLimit: 4,
		bigIntAsNumber: true,
		// Otherwise a driver error quotes every bound value, i.e. message text.
		logParam: false,
	});

	const conn = await pool.getConnection();

	try {
		if (!dryRun) {
			await ensureSchemaBesideServer(conn, {
				fullText: true,
				log: (line) => console.log(line),
			});
		}

		console.log(`\nmigrated history ends at ${new Date(historyEnd).toISOString()}`);

		// The window [lo, hi] of a channel's migrated rows (time <= --history-end)
		// is trusted as complete and skipped; everything outside it is imported
		// unless an identical row is already there.
		const coveredWindow = async (network: string, channel: string) => {
			const name = windowOption(userName, network, channel);
			const stored = (await conn.query("SELECT value FROM options WHERE name = ?", [
				name,
			])) as {value: string}[];

			if (stored.length > 0) {
				return JSON.parse(stored[0].value) as [number, number] | null;
			}

			const [row] = (await conn.query(
				"SELECT MIN(time) AS lo, MAX(time) AS hi FROM messages " +
					"WHERE user = ? AND network = ? AND channel = ? AND time <= ?",
				[userName, network, channel, historyEnd]
			)) as {lo: number | null; hi: number | null}[];
			const window: [number, number] | null =
				row.lo === null || row.hi === null ? null : [row.lo, row.hi];

			if (!dryRun) {
				await conn.query("INSERT INTO options (name, value) VALUES (?, ?)", [
					name,
					JSON.stringify(window),
				]);
			}

			return window;
		};

		// Rows already present outside the window, so replayed, live and
		// previously imported messages are not written twice. Both an msgid key
		// and a content key are recorded, because the stores do not always agree
		// on whether a message carried an msgid.
		const presentOutside = async (
			network: string,
			channel: string,
			window: [number, number] | null
		) => {
			const counts = new Map<string, number>();
			const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

			for (const row of (await conn.query(
				"SELECT time, msgid, " +
					"JSON_VALUE(msg, '$.from.nick') AS nick, JSON_VALUE(msg, '$.text') AS text " +
					"FROM messages WHERE user = ? AND network = ? AND channel = ? " +
					"AND (time < ? OR time > ?)",
				[userName, network, channel, window?.[0] ?? 0, window?.[1] ?? -1]
			)) as {
				time: number;
				msgid: string | null;
				nick: string | null;
				text: string | null;
			}[]) {
				if (row.msgid) {
					bump(msgidKey(row.time, row.msgid));
				}

				bump(contentKey(row.time, row.nick ?? "", row.text ?? ""));
			}

			return counts;
		};

		const targets = soju.prepare("SELECT id, network, target FROM MessageTarget").all() as {
			id: number;
			network: number;
			target: string;
		}[];

		const insert =
			"INSERT INTO messages (user, network, channel, time, type, msg, msgid, text) " +
			"VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

		// No bound on time: soju's time column is text under BINARY collation, so a
		// timestamp predicate there compares lexically, not chronologically. The
		// resume point is therefore applied per row, in JS, as a number.
		//
		// ORDER BY time is what soju's only index, MessageIndex(target, time), can
		// serve. A keyset page on `id > ?` cannot: there is no index on
		// (target, id), so sqlite would have to walk the whole rowid b-tree
		// filtering on target — once per channel — or sort the channel's entire row
		// set on every page. Memory is bounded by iterate() instead of by LIMIT,
		// which holds one page of rows and their JSON blobs live rather than the
		// channel's whole history.
		const select = soju.prepare(
			"SELECT id, raw, time FROM Message WHERE target = ? ORDER BY time"
		);

		let totalImported = 0;
		let totalSkipped = 0;
		let totalDuplicate = 0;
		let totalCovered = 0;
		const started = Date.now();

		console.log("\n=== importing ===");

		for (const target of targets) {
			const net = netMap.get(target.network);

			if (!net) {
				continue;
			}

			const channel = channelKey(target.target);
			const window = await coveredWindow(net.uuid, channel);
			const alreadyHave = await presentOutside(net.uuid, channel, window);

			let added = 0;
			let covered = 0;
			let duplicate = 0;
			const values: unknown[][] = [];

			const flush = async () => {
				if (values.length > 0 && !dryRun) {
					for (let i = 0; i < values.length; i += batchSize) {
						await conn.batch(insert, values.slice(i, i + batchSize));
					}
				}

				added += values.length;
				values.length = 0;
			};

			for (const row of select.iterate(target.id) as Iterable<{
				id: number;
				raw: string;
				time: string;
			}>) {
				const time = parseSojuTime(row.time);

				if (!Number.isFinite(time)) {
					totalSkipped++;
					continue;
				}

				if (window && time >= window[0] && time <= window[1]) {
					covered++;
					continue;
				}

				const parsed = parseIrcLine(row.raw);

				if (!parsed) {
					totalSkipped++;
					continue;
				}

				const {type, text, msg} = toLoungeMessage(parsed, net.nick);
				let msgid: string | null = parsed.tags.msgid || null;
				const content = contentKey(time, parsed.nick, text);

				// Already logged by the running server, replayed to it on join, or
				// written by an earlier run of this import.
				if (msgid && take(alreadyHave, msgidKey(time, msgid))) {
					take(alreadyHave, content);
					duplicate++;
					continue;
				}

				if (take(alreadyHave, content)) {
					duplicate++;
					continue;
				}

				if (msgid && !fitsChars(msgid, MSGID_MAX_CHARS)) {
					msgid = null;
				}

				values.push([
					userName,
					net.uuid,
					channel,
					time,
					type,
					JSON.stringify(msg),
					msgid,
					type === "message" || type === "action" || type === "notice" ? text : null,
				]);

				if (values.length >= pageSize) {
					await flush();
				}
			}

			// The iterator is always drained, so the statement is never left active
			// for the next channel to trip over.
			await flush();

			console.log(
				`  ${net.name}/${channel}`.padEnd(44) +
					`+${human(added)}  (${human(covered)} inside the migrated span` +
					(window
						? ` ${new Date(window[0]).toISOString().slice(0, 19)}..${new Date(window[1])
								.toISOString()
								.slice(0, 19)}`
						: "") +
					`, ${human(duplicate)} already present)`
			);

			totalImported += added;
			totalCovered += covered;
			totalDuplicate += duplicate;
		}

		const secs = (Date.now() - started) / 1000;
		console.log(
			`\n${dryRun ? "WOULD IMPORT" : "imported"} ${human(totalImported)} messages ` +
				`in ${secs.toFixed(0)}s (${human(totalCovered)} inside the migrated span, ` +
				`${human(totalDuplicate)} already present, ${human(totalSkipped)} unparseable)`
		);

		if (!dryRun) {
			const [{c}] = (await conn.query("SELECT COUNT(*) c FROM messages WHERE user = ?", [
				userName,
			])) as {c: number}[];
			const [range] = (await conn.query(
				"SELECT MIN(time) a, MAX(time) b FROM messages WHERE user = ?",
				[userName]
			)) as {a: number; b: number}[];
			console.log(`destination now holds ${human(c)} messages`);
			console.log(
				`time range: ${new Date(range.a).toISOString()} .. ${new Date(
					range.b
				).toISOString()}`
			);
		}
	} finally {
		await conn.release();
		await pool.end();
		soju.close();
	}

	console.log("\nIMPORT DONE");
}

void main().catch((e: any) => {
	console.error("IMPORT FAILED:", e?.sqlMessage ?? e?.message ?? String(e));
	process.exit(1);
});
