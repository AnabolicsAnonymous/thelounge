/**
 * Import a halloy client's local history into The Lounge's MariaDB store.
 *
 *   MARIADB_PASSWORD=secret ts-node scripts/import-halloy.ts --history <dir> \
 *     --users ~/.thelounge/users/alice.json --user alice \
 *     --host 10.0.0.1 [--dry-run]
 *
 * Two things make this awkward, and both are handled here:
 *
 * 1. halloy names each history file after a hash of (server, target) and the
 *    messages inside record the target but not the server. Rather than
 *    reproduce Rust's DefaultHasher, note that every message in one file shares
 *    one server: so where a channel name is ambiguous across networks, a sample
 *    of the file's timestamps is matched against what is already stored and the
 *    best-fitting network wins.
 *
 * 2. halloy stores rendered display strings for events ("<- nick has left"), not
 *    IRC lines. Only messages whose source is a User or an Action are real chat;
 *    Server and Internal sources are presentation and are skipped. The User
 *    itself is one display string carrying the whole hostmask, so the speaker
 *    has to be split back out of it — see splitHalloyUser.
 */
import mariadb from "mariadb";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import {channelKey, ensureSchema} from "../server/plugins/messageStorage/mariadbSchema";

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
const historyDir = String(args.history ?? "");
const usersPath = String(args.users ?? "");
const userName = String(args.user ?? "");
const dryRun = Boolean(args["dry-run"]);
const batchSize = Number(args.batch ?? 2000);
// Timestamps only have to agree to the second: when a message carries no
// server-time tag halloy stamps it from its own clock.
const TOLERANCE_SEC = 2;
// A probe line has to be long enough to identify a conversation. "lol" is said
// on every network, and one such line matching used to be enough to hand a
// whole file to the wrong one.
const MIN_PROBE_CHARS = 15;
// What the winning network must score outright, and by how much it must beat
// the runner-up, before it is allowed to claim a file.
const RESOLVE_MIN_SCORE = 4;
const RESOLVE_MARGIN = 2;

type HalloyMessage = {
	server_time?: string;
	text?: string;
	target?: Record<string, any>;
	is_echo?: boolean;
};

type FileContents = {
	target: string;
	isQuery: boolean;
	messages: {
		time: number;
		nick: string;
		hostmask: string;
		text: string;
		type: string;
		echo: boolean;
	}[];
};

/**
 * halloy serialises its User struct as one display string shaped like
 * `{access_levels}{is_bot} {nickname}[!username][@hostname]`, so what looks like
 * a nick is really a whole hostmask. Storing it unsplit is what renders as
 * `alice!~a@host` in scrollback and in search results, breaks the `self` flag
 * (which compares against the network nick), and gives one person a new nick
 * colour every time their host changes.
 *
 * A `!` always wins over an `@`, because the username follows the nick
 * immediately: a nickname may carry an `@` in halloy's own parser, but a
 * hostname can never carry a `!`.
 *
 * `splitBareAt` decides what happens to the leftover case — a string with an
 * `@` but no `!`, which is either `nick@host` or a nick that legitimately
 * contains an `@`, and nothing in the string tells the two apart. It is a
 * required argument rather than a default so that both callers have to say
 * which risk they are taking; the answer differs between them, and this is the
 * ONE gate, so the importer and the repair can never drift apart on it.
 *
 * `hostmask` comes back in The Lounge's shape — `ident@host`, without the nick,
 * as server/plugins/irc-events/join.ts builds it.
 *
 * scripts/repair-halloy-nicks.ts imports this function: the two MUST agree, or a
 * repaired row and a freshly imported row disagree about the same speaker and
 * the dedupe stops recognising either.
 */
export function splitHalloyUser(
	raw: string,
	splitBareAt: boolean
): {nick: string; hostmask: string} {
	let rest = raw.trim();
	const space = rest.indexOf(" ");

	if (space >= 0) {
		// Everything before the first space is access levels plus the bot flag.
		rest = rest.slice(space + 1).trim();
	}

	// Older files glue the sigils straight onto the nick with no space at all, so
	// `@alice!~a@h` still has to yield `alice`. Stripping them is safe because no
	// IRC nick is allowed to begin with one.
	rest = rest.replace(/^[~&@%+]+/, "");

	const bang = rest.indexOf("!");

	if (bang >= 0) {
		return {nick: rest.slice(0, bang), hostmask: rest.slice(bang + 1)};
	}

	const at = rest.indexOf("@");

	if (at >= 0 && splitBareAt) {
		// There is no username part here, so the ident half is genuinely empty.
		// Keeping the "@" means the result still reads as ident@host rather than
		// as a bare ident with no host.
		return {nick: rest.slice(0, at), hostmask: rest.slice(at)};
	}

	return {nick: rest, hostmask: ""};
}

// halloy's own Deserialize keeps a legacy object form beside the string one,
// which is evidence that older files on disk use it. Its nickname is a display
// string too, so it goes through the same splitter instead of being trusted as
// a bare nick and instead of being dropped.
//
// The importer opts into splitting a bare `nick@host` because these strings are
// rendered User displays, where an `@` is overwhelmingly the host separator —
// and because getting it wrong here is recoverable: the halloy files stay on
// disk and the import can be redone. The repair script overwrites the only copy
// of the blob, which is why it defaults the other way.
const SPLIT_BARE_AT = true;

function halloyUserFrom(value: unknown): {nick: string; hostmask: string} | null {
	if (typeof value === "string") {
		return splitHalloyUser(value, SPLIT_BARE_AT);
	}

	if (!value || typeof value !== "object") {
		return null;
	}

	const obj = value as {nickname?: any; raw?: any};
	const display =
		typeof obj.nickname === "string"
			? obj.nickname
			: typeof obj.nickname?.raw === "string"
			? obj.nickname.raw
			: typeof obj.nickname?.normalized === "string"
			? obj.nickname.normalized
			: typeof obj.raw === "string"
			? obj.raw
			: null;

	return display === null ? null : splitHalloyUser(display, SPLIT_BARE_AT);
}

function readHistoryFile(file: string): FileContents | null {
	let raw: string;

	try {
		const buf = fs.readFileSync(file);
		raw = (file.endsWith(".gz") ? zlib.gunzipSync(buf) : buf).toString("utf8");
	} catch {
		return null;
	}

	let parsed: unknown;

	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}

	const list: HalloyMessage[] = Array.isArray(parsed)
		? (parsed as HalloyMessage[])
		: (parsed as any)?.messages ?? [];

	if (!Array.isArray(list)) {
		return null;
	}

	let target = "";
	let isQuery = false;
	const messages: FileContents["messages"] = [];

	for (const m of list) {
		const t = m.target;

		if (!t || typeof t !== "object") {
			continue;
		}

		const kind = Object.keys(t)[0];

		if (kind !== "Channel" && kind !== "Query") {
			continue; // Server / Logs / Highlights buckets are not conversation
		}

		const inner = t[kind];
		// Target::Query holds its name in `query`, and there is no `nickname` on
		// it, so every DM file used to resolve to an empty target and be discarded
		// as "no chat". `query` is a newtype over Nick, which means it serialises
		// either as {normalized, raw} or as a bare string depending on the version
		// that wrote the file — so, exactly like the Channel branch, the bare value
		// has to be the last fallback. The `typeof name === "string"` check below
		// is what makes that safe when it is an object after all.
		const name =
			kind === "Channel"
				? inner?.channel?.normalized ?? inner?.channel?.raw ?? inner?.channel
				: inner?.query?.normalized ??
				  inner?.query?.raw ??
				  inner?.query ??
				  inner?.nickname?.normalized ??
				  inner?.nickname ??
				  inner?.name;

		if (typeof name === "string" && name && !target) {
			target = name;
			isQuery = kind === "Query";
		}

		// Only a User source is something a person actually said. Server and
		// Internal sources are halloy's rendered status lines. An Action is a /me,
		// and its payload is an Option<User>, so it can legitimately be null.
		const src = inner?.source;
		const source =
			src && typeof src === "object" ? (src as Record<string, unknown>) : undefined;
		const isAction = source ? "Action" in source : false;
		const user = source ? halloyUserFrom(isAction ? source.Action : source.User) : null;
		const nick = user?.nick.trim() ?? "";

		// An action without a user still records what was done, so it is kept
		// unattributed rather than thrown away with the Server lines.
		if (!nick && !isAction) {
			continue;
		}

		const time = Date.parse(String(m.server_time ?? ""));

		if (!Number.isFinite(time) || !m.text) {
			continue;
		}

		messages.push({
			time,
			nick,
			hostmask: user?.hostmask ?? "",
			text: m.text,
			type: isAction ? "action" : "message",
			echo: m.is_echo === true,
		});
	}

	return target ? {target: channelKey(target), isQuery, messages} : null;
}

function normalise(text: string): string {
	return (
		text
			// strip mIRC formatting so the same line compares equal across clients
			.replace(/[]/g, "")
			.replace(/\d{0,2}(,\d{0,2})?/g, "")
			.trim()
			.toLowerCase()
	);
}

// The whole line takes part in the comparison: two messages that agree for their
// first 60 characters and then diverge are different messages. Hashing keeps the
// key small when a channel's entire time span is held in memory at once.
function digest(text: string): string {
	return crypto.createHash("sha1").update(text).digest("base64");
}

// Who said it is part of a message's identity. Without the nick, Alice saying
// "lol" at 12:00:00 claims the key and Bob saying "lol" two seconds later is
// discarded as already present.
function identity(nick: string, text: string): string {
	return `${nick.toLowerCase()}|${digest(normalise(text))}`;
}

function human(n: number) {
	return n.toLocaleString("en-US");
}

function bump(counts: Map<string, number>, key: string) {
	counts.set(key, (counts.get(key) ?? 0) + 1);
}

// Takes one occurrence of `id` within TOLERANCE_SEC of `sec`, nearest first.
function claimNear(counts: Map<string, number>, sec: number, id: string) {
	for (const d of [0, -1, 1, -2, 2].filter((x) => Math.abs(x) <= TOLERANCE_SEC)) {
		const key = `${sec + d}|${id}`;
		const n = counts.get(key) ?? 0;

		if (n > 0) {
			counts.set(key, n - 1);
			return true;
		}
	}

	return false;
}

async function main() {
	const userConfig = JSON.parse(fs.readFileSync(usersPath, "utf8")) as {
		networks: {uuid: string; name: string; nick: string; channels?: {name: string}[]}[];
	};

	// A password on argv is readable in `ps` for the hours this runs, so the
	// environment is the supported route; --password stays for the operator who
	// already has it wired into a script.
	if (args.password) {
		console.warn("--password is deprecated, pass MARIADB_PASSWORD in the environment instead");
	}

	const pool = mariadb.createPool({
		host: String(args.host ?? "127.0.0.1"),
		port: Number(args.port ?? 3306),
		user: String(args.dbuser ?? "thelounge"),
		password: String(process.env.MARIADB_PASSWORD ?? args.password ?? ""),
		database: String(args.database ?? "thelounge"),
		connectionLimit: 4,
		bigIntAsNumber: true,
		acquireTimeout: 120000,
		// Otherwise a driver error quotes every bound value, i.e. message text.
		logParam: false,
	});

	const conn = await pool.getConnection();

	try {
		if (!dryRun) {
			await ensureSchema(conn, {fullText: true, log: (line) => console.log(line)});
		}

		// Which networks actually carry each channel, according to what is stored.
		const owners = new Map<string, {uuid: string; name: string; nick: string}[]>();
		const byUuid = new Map(userConfig.networks.map((n) => [n.uuid, n]));

		for (const row of (await conn.query(
			"SELECT DISTINCT network, channel FROM messages WHERE user = ?",
			[userName]
		)) as {network: string; channel: string}[]) {
			const net = byUuid.get(row.network);

			if (!net) {
				continue;
			}

			// Folded in case an older writer stored a channel with uppercase in it,
			// which would otherwise look brand new and be imported a second time,
			// and list one network twice.
			const key = row.channel.toLowerCase();
			const list = owners.get(key) ?? [];

			if (!list.some((c) => c.uuid === net.uuid)) {
				list.push({uuid: net.uuid, name: net.name, nick: net.nick});
			}

			owners.set(key, list);
		}

		const files = fs
			.readdirSync(historyDir)
			.filter((f) => f.endsWith(".json") || f.endsWith(".json.gz"))
			.map((f) => path.join(historyDir, f));

		console.log(`history files: ${files.length}`);

		const insert =
			"INSERT INTO messages (user, network, channel, time, type, msg, msgid, text) " +
			"VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

		let imported = 0;
		let duplicate = 0;
		let unresolved = 0;
		let skippedNoChat = 0;
		const resolvedByContent: string[] = [];
		const started = Date.now();

		for (const file of files) {
			const contents = readHistoryFile(file);

			if (!contents || contents.messages.length === 0) {
				skippedNoChat++;
				continue;
			}

			const candidates = owners.get(contents.target) ?? [];
			let chosen = candidates[0];

			// Ambiguous channel name — "#general" exists on five of these networks.
			// Resolve by content, not by volume: take a spread of the file's own
			// messages and see which network's stored history actually contains
			// those exact lines. Counting messages in the time range instead would
			// just pick whichever network is busiest.
			//
			// This only runs when more than one candidate network already owns the
			// channel name, so a uniquely named channel is never at its mercy.
			if (candidates.length > 1) {
				const step = Math.max(1, Math.floor(contents.messages.length / 60));
				const probe = contents.messages.filter((_, i) => i % step === 0).slice(0, 60);
				const lo = Math.min(...probe.map((m) => m.time));
				const hi = Math.max(...probe.map((m) => m.time));
				const wanted = new Set(
					probe.map((m) => normalise(m.text)).filter((n) => n.length >= MIN_PROBE_CHARS)
				);
				const speakers = new Set(contents.messages.map((m) => m.nick.toLowerCase()));
				speakers.delete("");

				const scored: {
					candidate: {uuid: string; name: string; nick: string};
					score: number;
					lines: number;
					nicks: number;
				}[] = [];

				for (const candidate of candidates) {
					const rows = (await conn.query(
						"SELECT text FROM messages WHERE user = ? AND network = ? AND channel = ? " +
							"AND time BETWEEN ? AND ? AND text IS NOT NULL",
						[userName, candidate.uuid, contents.target, lo - 5000, hi + 5000]
					)) as {text: string}[];

					// Distinct probe lines recognised, not stored rows: a channel that
					// repeats the same line would otherwise outscore the right network.
					const matched = new Set<string>();

					for (const row of rows) {
						const n = normalise(row.text);

						if (wanted.has(n)) {
							matched.add(n);
						}
					}

					// The nick overlap is scored for every candidate rather than only
					// when the text found nothing. Participants differ per network even
					// where the channel name does not, which makes this the more
					// discriminating of the two signals — gating it behind a zero text
					// score let one accidental line collision suppress it entirely.
					//
					// It carries the same time bound as the text probe. DISTINCT over
					// JSON_VALUE on the LONGTEXT `msg` cannot be served by an index, so
					// every row in the (user, network, channel) range gets read, and the
					// LIMIT never short-circuits because a real channel has nowhere near
					// 4000 distinct nicks: unbounded, this reads the channel's entire
					// history once per candidate. The window is also the better signal —
					// whoever was in the channel while the file was being written
					// discriminates, whoever left years earlier just adds noise.
					const nickRows = (await conn.query(
						"SELECT DISTINCT JSON_VALUE(msg, '$.from.nick') AS nick FROM messages " +
							"WHERE user = ? AND network = ? AND channel = ? " +
							"AND time BETWEEN ? AND ? LIMIT 4000",
						[userName, candidate.uuid, contents.target, lo - 5000, hi + 5000]
					)) as {nick: string | null}[];

					let overlap = 0;

					for (const row of nickRows) {
						if (row.nick && speakers.has(row.nick.toLowerCase())) {
							overlap++;
						}
					}

					// Both halves count distinct evidence — recognised lines and
					// recognised participants — so they add on the same scale.
					scored.push({
						candidate,
						score: matched.size + overlap,
						lines: matched.size,
						nicks: overlap,
					});
				}

				scored.sort((a, b) => b.score - a.score);

				const winner = scored[0];
				const runnerUp = scored[1]?.score ?? 0;

				// One match is not evidence, and a tie is not a decision: the wrong
				// answer here silently attaches a whole file to the wrong network,
				// where it also defeats the dedupe and mislabels the `self` flag.
				if (
					!winner ||
					winner.score < RESOLVE_MIN_SCORE ||
					winner.score - runnerUp < RESOLVE_MARGIN
				) {
					unresolved++;
					console.log(
						`  ? ${contents.target.padEnd(26)} ${human(
							contents.messages.length
						)} messages - ` +
							`ambiguous across ${candidates.length} networks, best ${
								winner?.score ?? 0
							} vs ` +
							`runner-up ${runnerUp} (need >=${RESOLVE_MIN_SCORE} and +${RESOLVE_MARGIN}), skipped`
					);
					continue;
				}

				chosen = winner.candidate;
				resolvedByContent.push(
					`${contents.target.padEnd(20)} -> ${winner.candidate.name.padEnd(12)} ` +
						`(${winner.lines} lines + ${winner.nicks} nicks vs ${runnerUp}, ` +
						`${human(contents.messages.length)} messages)`
				);
			}

			if (!chosen) {
				unresolved++;
				console.log(
					`  ? ${contents.target.padEnd(28)} ${human(
						contents.messages.length
					)} messages - no network owns this ${
						contents.isQuery ? "DM" : "channel"
					}, skipped`
				);
				continue;
			}

			const network = chosen;

			// Everything already stored in this file's time span, bucketed by second
			// so a sub-second clock difference does not read as a new message.
			// Spreading a whole file into Math.min throws RangeError once the array
			// is around 125k long, and nothing caps how big a history file gets.
			const lo = contents.messages.reduce((a, m) => Math.min(a, m.time), Infinity);
			const hi = contents.messages.reduce((a, m) => Math.max(a, m.time), -Infinity);
			//
			// Counted, and each stored row can account for one halloy message only:
			// someone saying the same line twice is two messages.
			const stored = new Map<string, number>();
			// Messages already taken from this file, split by halloy's echo flag, so
			// an echoed copy of one of our own lines collapses with its original
			// while genuine repeats do not.
			const fromFile = [new Map<string, number>(), new Map<string, number>()];

			for (const row of (await conn.query(
				"SELECT time, text, JSON_VALUE(msg, '$.from.nick') AS nick FROM messages " +
					"WHERE user = ? AND network = ? AND channel = ? " +
					"AND time BETWEEN ? AND ? AND text IS NOT NULL",
				[userName, network.uuid, contents.target, lo - 60000, hi + 60000]
			)) as {time: number; text: string; nick: string | null}[]) {
				bump(
					stored,
					`${Math.floor(row.time / 1000)}|${identity(row.nick ?? "", row.text)}`
				);
			}

			const values: unknown[][] = [];

			for (const m of contents.messages) {
				const sec = Math.floor(m.time / 1000);
				const id = identity(m.nick, m.text);

				if (claimNear(fromFile[m.echo ? 0 : 1], sec, id)) {
					duplicate++;
					continue;
				}

				bump(fromFile[m.echo ? 1 : 0], `${sec}|${id}`);

				if (claimNear(stored, sec, id)) {
					duplicate++;
					continue;
				}

				const msg: Record<string, unknown> = {
					from: {nick: m.nick, mode: ""},
					text: m.text,
					self: m.nick !== "" && m.nick.toLowerCase() === network.nick.toLowerCase(),
				};

				if (m.hostmask) {
					msg.hostmask = m.hostmask;
				}

				values.push([
					userName,
					network.uuid,
					contents.target,
					m.time,
					m.type,
					JSON.stringify(msg),
					null,
					m.text,
				]);
			}

			if (values.length === 0) {
				continue;
			}

			console.log(
				`  ${network.name}/${contents.target}`.padEnd(44) +
					`+${human(values.length)}` +
					(candidates.length > 1
						? `  (resolved from ${candidates.length} candidates)`
						: "")
			);

			if (!dryRun) {
				for (let i = 0; i < values.length; i += batchSize) {
					await conn.batch(insert, values.slice(i, i + batchSize));
				}
			}

			imported += values.length;
		}

		const secs = (Date.now() - started) / 1000;
		console.log(
			`\n${dryRun ? "WOULD IMPORT" : "imported"} ${human(
				imported
			)} messages in ${secs.toFixed(0)}s`
		);
		console.log(
			`  ${human(duplicate)} already present, ${unresolved} files skipped as unresolvable, ` +
				`${skippedNoChat} files with no user chat`
		);

		if (resolvedByContent.length) {
			console.log(`\nambiguous channels resolved by content (${resolvedByContent.length}):`);

			for (const line of resolvedByContent) {
				console.log(`  ${line}`);
			}
		}

		if (!dryRun) {
			const [{c}] = (await conn.query("SELECT COUNT(*) c FROM messages WHERE user = ?", [
				userName,
			])) as {c: number}[];
			console.log(`destination now holds ${human(c)} messages`);
		}
	} finally {
		await conn.release();
		await pool.end();
	}

	console.log("\nHALLOY IMPORT DONE");
}

// scripts/repair-halloy-nicks.ts imports splitHalloyUser from here, so argument
// validation and the run itself must not happen at import time.
if (require.main === module) {
	if (!historyDir || !usersPath || !userName) {
		console.error("usage: --history <dir> --users <user.json> --user <name>");
		console.error("       [--host H] [--port P] [--dbuser U] [--database D]");
		console.error("       [--batch N] [--dry-run]");
		console.error("       password comes from MARIADB_PASSWORD");
		process.exit(1);
	}

	void main().catch((e: any) => {
		console.error("IMPORT FAILED:", e?.sqlMessage ?? e?.message ?? String(e));
		process.exit(1);
	});
}
