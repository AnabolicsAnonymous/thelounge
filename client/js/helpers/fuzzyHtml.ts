const escapes: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"\x01": "<b>",
	"\x02": "</b>",
};

// Options for fuzzy that mark matches with control characters, so the result can
// be escaped before the markers become tags: the strings are rendered as HTML.
export const fuzzyMarkers = {pre: "\x01", post: "\x02"};

export function fuzzyToHtml(marked: string) {
	return marked.replace(/[&<>"\x01\x02]/g, (c) => escapes[c]);
}
