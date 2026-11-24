// node:sqlite warns that it is experimental on every start and command, which
// reads as if something were wrong. Only that one warning is dropped.
const emitWarning = process.emitWarning.bind(process);

process.emitWarning = function (warning: string | Error, ...rest: any[]) {
	const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
	const name = warning instanceof Error ? warning.name : type;

	if (name === "ExperimentalWarning" && /SQLite/.test(String(warning))) {
		return;
	}

	return (emitWarning as (...args: any[]) => void)(warning, ...rest);
} as typeof process.emitWarning;
