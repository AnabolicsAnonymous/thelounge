import path from "path";
import os from "os";
import fs from "fs";
import net from "net";
import bcrypt from "bcryptjs";
import {getVersion, getVersionCacheBust, getVersionNumber, getGitCommit} from "./version";

export type Hostmask = {
	nick: string;
	ident: string;
	hostname: string;
};

const Helper = {
	expandHome,
	getVersion,
	getVersionCacheBust,
	getVersionNumber,
	getGitCommit,
	ip2hex,
	ipv6Words,
	parseHostmask,
	compareHostmask,
	compareWithWildcard,
	catch_to_error,

	password: {
		hash: passwordHash,
		compare: passwordCompare,
		requiresUpdate: passwordRequiresUpdate,
		isTooLong: passwordIsTooLong,
	},
};

export default Helper;

function ip2hex(address: string) {
	// no ipv6 support
	if (!net.isIPv4(address)) {
		return "00000000";
	}

	return address
		.split(".")
		.map(function (octet) {
			let hex = parseInt(octet, 10).toString(16);

			if (hex.length === 1) {
				hex = "0" + hex;
			}

			return hex;
		})
		.join("");
}

// The eight 16-bit groups of an address that net.isIPv6 accepts.
function ipv6Words(address: string): number[] {
	const parse = (part: string) =>
		part === ""
			? []
			: part.split(":").flatMap((group) => {
					if (!group.includes(".")) {
						return [parseInt(group, 16)];
					}

					const [a, b, c, d] = group.split(".").map(Number);
					return [(a << 8) | b, (c << 8) | d];
			  });

	const [head, tail] = address.replace(/%.*$/, "").split("::").map(parse);

	if (tail === undefined) {
		return head;
	}

	return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

// Expand ~ into the current user home dir.
// This does *not* support `~other_user/tmp` => `/home/other_user/tmp`.
function expandHome(shortenedPath: string) {
	if (!shortenedPath) {
		return "";
	}

	const home = os.homedir().replace("$", "$$$$");
	return path.resolve(shortenedPath.replace(/^~($|\/|\\)/, home + "$1"));
}

function passwordRequiresUpdate(password: string) {
	return bcrypt.getRounds(password) !== 11;
}

// bcrypt ignores everything past 72 bytes, so a longer password would also
// accept any other ending
function passwordIsTooLong(password: string) {
	return Buffer.byteLength(password, "utf8") > 72;
}

function passwordHash(password: string) {
	return bcrypt.hashSync(password, bcrypt.genSaltSync(11));
}

function passwordCompare(password: string, expected: string) {
	return bcrypt.compare(password, expected);
}

function parseHostmask(hostmask: string): Hostmask {
	let nick = "";
	let ident = "*";
	let hostname = "*";
	let parts: string[] = [];

	// Parse hostname first, then parse the rest
	parts = hostmask.split("@");

	if (parts.length >= 2) {
		hostname = parts[1] || "*";
		hostmask = parts[0];
	}

	hostname = hostname.toLowerCase();

	parts = hostmask.split("!");

	if (parts.length >= 2) {
		ident = parts[1] || "*";
		hostmask = parts[0];
	}

	ident = ident.toLowerCase();

	nick = hostmask.toLowerCase() || "*";

	const result = {
		nick: nick,
		ident: ident,
		hostname: hostname,
	};

	return result;
}

function compareHostmask(a: Hostmask, b: Hostmask) {
	return (
		compareWithWildcard(a.nick, b.nick) &&
		compareWithWildcard(a.ident, b.ident) &&
		compareWithWildcard(a.hostname, b.hostname)
	);
}

function compareWithWildcard(a: string, b: string) {
	// we allow '*' and '?' wildcards in our comparison.
	// this is mostly aligned with https://modern.ircdocs.horse/#wildcard-expressions
	// but we do not support the escaping. The ABNF does not seem to be clear as to
	// how to escape the escape char '\', which is valid in a nick,
	// whereas the wildcards tend not to be (as per RFC1459).

	// Matched without a regex: a pattern like "*a*a*a*a" backtracks exponentially
	// there. Greedy matching that only ever retries from the last "*" is O(n*m).
	const pattern = a.toLowerCase();
	const subject = (b ?? "").toLowerCase();

	if (pattern === "*") {
		return true;
	}

	// No real nick, ident or host is this long, and the cost grows with both lengths
	if (pattern.length > 255 || subject.length > 255) {
		return false;
	}

	let p = 0;
	let s = 0;
	let star = -1;
	let starMatch = 0;

	while (s < subject.length) {
		if (p < pattern.length && (pattern[p] === "?" || pattern[p] === subject[s])) {
			p++;
			s++;
		} else if (p < pattern.length && pattern[p] === "*") {
			star = p++;
			starMatch = s;
		} else if (star !== -1) {
			p = star + 1;
			s = ++starMatch;
		} else {
			return false;
		}
	}

	while (pattern[p] === "*") {
		p++;
	}

	return p === pattern.length;
}

function catch_to_error(prefix: string, err: any): Error {
	let msg: string;

	if (err instanceof Error) {
		msg = err.message;
	} else if (typeof err === "string") {
		msg = err;
	} else {
		msg = err.toString();
	}

	return new Error(`${prefix}: ${msg}`);
}
