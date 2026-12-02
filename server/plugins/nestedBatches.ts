// irc-framework collects a batch's lines by their batch tag and only runs them
// when that batch ends, so the lines of a batch opened inside another batch
// arrive before their own batch exists and are lost or flattened. This
// rewrites such lines before irc-framework sees them.

export type Line = {
	command: string;
	params: string[];
	tags: Record<string, string>;
	prefix?: string;
	nick?: string;
	ident?: string;
	hostname?: string;
};

type Multiline = {start: Line; outer: string; lines: Line[]; bytes: number};

const MAX_OPEN = 50;
const MAX_LINES = 100;
const MAX_BYTES = 64 * 1024;

// https://ircv3.net/specs/extensions/multiline: one message from its lines, or
// null when they do not form a valid one
function joinMultiline({start, lines}: Multiline): Line | null {
	const command = lines[0]?.command;
	const target = start.params[2];

	if ((command !== "PRIVMSG" && command !== "NOTICE") || typeof target !== "string") {
		return null;
	}

	let text = "";

	for (const [i, line] of lines.entries()) {
		const part = line.params[1];

		if (line.command !== command || line.params[0] !== target || typeof part !== "string") {
			return null;
		}

		const concat = line.tags["draft/multiline-concat"] !== undefined;
		text += i === 0 ? part : concat ? part : "\n" + part;
	}

	return text.trim() ? {...start, command, params: [target, text]} : null;
}

export default function createNestedBatches() {
	// Open labeled-response batches: id -> label
	const labeled = new Map<string, string>();
	// Multiline batches opened inside another batch, being collected
	const multiline = new Map<string, Multiline>();

	// Returns false when the line was consumed and must not reach irc-framework
	return function (line: Line): boolean {
		if (!line.tags || !Array.isArray(line.params)) {
			return true;
		}

		const ref = line.command === "BATCH" ? line.params[0] : undefined;
		const id = typeof ref === "string" ? ref.slice(1) : "";

		if (ref?.[0] === "-") {
			labeled.delete(id);
		} else if (
			ref?.[0] === "+" &&
			id &&
			line.params[1] === "labeled-response" &&
			line.tags.label &&
			labeled.size < MAX_OPEN
		) {
			labeled.set(id, line.tags.label);
			return true;
		}

		// https://ircv3.net/specs/extensions/labeled-response: a reply of several
		// lines (such as a chathistory batch) may come wrapped in one; unwrap it so
		// each line carries the label and a nested batch keeps its lines.
		const label = line.tags.batch !== undefined ? labeled.get(line.tags.batch) : undefined;

		if (label !== undefined) {
			delete line.tags.batch;
			line.tags.label = label;
		}

		const outer = line.tags.batch;

		// A multiline message inside history: collect it and hand it on as one
		// message of the outer batch, as irc-framework does for a live one
		if (ref?.[0] === "+" && id && outer && line.params[1] === "draft/multiline") {
			if (multiline.size < MAX_OPEN) {
				const start = {...line, tags: {...line.tags}};
				delete start.tags.batch;
				multiline.set(id, {start, outer, lines: [], bytes: 0});
			}

			return false;
		}

		if (ref?.[0] === "-" && multiline.has(id)) {
			const collected = multiline.get(id)!;
			multiline.delete(id);
			const message = collected.lines.length > 0 ? joinMultiline(collected) : null;

			if (!message) {
				return false;
			}

			Object.assign(line, message, {tags: {...message.tags, batch: collected.outer}});
			return true;
		}

		const collecting = outer !== undefined ? multiline.get(outer) : undefined;

		if (collecting) {
			collecting.bytes += String(line.params[1] ?? "").length;

			if (collecting.lines.length >= MAX_LINES || collecting.bytes > MAX_BYTES) {
				multiline.delete(outer!);
			} else {
				collecting.lines.push(line);
			}

			return false;
		}

		return true;
	};
}
