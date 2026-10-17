import {mkdirSync} from "fs";
import {appendFile} from "fs/promises";
import path from "path";
import filenamify from "filenamify";

import Config from "../../config";
import {MessageStorage} from "./types";
import Channel from "../../models/chan";
import {Message} from "../../models/msg";
import Network from "../../models/network";
import {MessageType} from "../../../shared/types/msg";

class TextFileMessageStorage implements MessageStorage {
	isEnabled: boolean;
	username: string;

	// appendFile() gives no ordering guarantee between overlapping calls, and two
	// messages can easily land in the same channel within one tick. Chaining the
	// writes per file keeps them in arrival order without blocking the event loop
	// the way appendFileSync did.
	private writeQueues: Map<string, Promise<void>>;

	constructor(username: string) {
		this.username = username;
		this.isEnabled = false;
		this.writeQueues = new Map();
	}

	enable() {
		this.isEnabled = true;
	}

	async close() {
		this.isEnabled = false;

		// Don't drop log lines that are still in flight on shutdown.
		await Promise.allSettled(this.writeQueues.values());
		this.writeQueues.clear();
	}

	private enqueueWrite(file: string, line: string): Promise<void> {
		const previous = this.writeQueues.get(file) ?? Promise.resolve();
		const next = previous
			.catch(() => undefined) // a failed write must not poison the rest of the queue
			.then(() => appendFile(file, line));

		this.writeQueues.set(file, next);

		// Keep the map from growing without bound: once this write is the last one
		// standing for the file, forget it.
		//
		// `finally` returns a *new* promise that adopts `next`'s rejection, so it
		// needs its own handler even though `next` itself is handled by the caller.
		// Without one, a failed write (ENOSPC, EIO, EROFS on the log volume) is an
		// unhandled rejection, which terminates the process under Node's default.
		next.finally(() => {
			if (this.writeQueues.get(file) === next) {
				this.writeQueues.delete(file);
			}
		}).catch(() => undefined);

		return next;
	}

	async index(network: Network, channel: Channel, msg: Message) {
		if (!this.isEnabled) {
			return;
		}

		const logPath = path.join(
			Config.getUserLogsPath(),
			this.username,
			TextFileMessageStorage.getNetworkFolderName(network)
		);

		mkdirSync(logPath, {recursive: true});

		let line = `[${msg.time.toISOString()}] `;

		// message types from src/models/msg.js
		switch (msg.type) {
			case MessageType.ACTION:
				// [2014-01-01 00:00:00] * @Arnold is eating cookies
				line += `* ${msg.from.mode}${msg.from.nick} ${msg.text}`;
				break;
			case MessageType.JOIN:
				// [2014-01-01 00:00:00] *** Arnold (~arnold@foo.bar) joined
				line += `*** ${msg.from.nick} (${msg.hostmask}) joined`;
				break;
			case MessageType.KICK:
				// [2014-01-01 00:00:00] *** Arnold was kicked by Bernie (Don't steal my cookies!)
				line += `*** ${msg.target.nick} was kicked by ${msg.from.nick} (${msg.text})`;
				break;
			case MessageType.MESSAGE:
				// [2014-01-01 00:00:00] <@Arnold> Put that cookie down.. Now!!
				line += `<${msg.from.mode}${msg.from.nick}> ${msg.text}`;
				break;
			case MessageType.MODE:
				// [2014-01-01 00:00:00] *** Arnold set mode +o Bernie
				line += `*** ${msg.from.nick} set mode ${msg.text}`;
				break;
			case MessageType.NICK:
				// [2014-01-01 00:00:00] *** Arnold changed nick to Bernie
				line += `*** ${msg.from.nick} changed nick to ${msg.new_nick}`;
				break;
			case MessageType.NOTICE:
				// [2014-01-01 00:00:00] -Arnold- pssst, I have cookies!
				line += `-${msg.from.nick}- ${msg.text}`;
				break;
			case MessageType.PART:
				// [2014-01-01 00:00:00] *** Arnold (~arnold@foo.bar) left (Bye all!)
				line += `*** ${msg.from.nick} (${msg.hostmask}) left (${msg.text})`;
				break;
			case MessageType.QUIT:
				// [2014-01-01 00:00:00] *** Arnold (~arnold@foo.bar) quit (Connection reset by peer)
				line += `*** ${msg.from.nick} (${msg.hostmask}) quit (${msg.text})`;
				break;
			case MessageType.CHGHOST:
				// [2014-01-01 00:00:00] *** Arnold changed host to: new@fancy.host
				line += `*** ${msg.from.nick} changed host to '${msg.new_ident}@${msg.new_host}'`;
				break;
			case MessageType.TOPIC:
				// [2014-01-01 00:00:00] *** Arnold changed topic to: welcome everyone!
				line += `*** ${msg.from.nick} changed topic to '${msg.text}'`;
				break;

			default:
				// unhandled events will not be logged
				return;
		}

		// Split draft/multiline messages into individual lines
		if (line.includes("\n")) {
			line = line.replaceAll("\n", `\n[${msg.time.toISOString()}] | `);
		}

		line += "\n";

		await this.enqueueWrite(
			path.join(logPath, TextFileMessageStorage.getChannelFileName(channel)),
			line
		);
	}

	async deleteChannel() {
		// Not implemented for text log files
	}

	// eslint-disable-next-line @typescript-eslint/require-await
	async getMessages(): Promise<Message[]> {
		// Not implemented for text log files
		// They do not contain enough data to fully re-create message objects
		// Use sqlite storage instead
		return [];
	}

	canProvideMessages() {
		return false;
	}

	static getNetworkFolderName(network: Network) {
		// Limit network name in the folder name to 23 characters
		// So we can still fit 12 characters of the uuid for de-duplication
		const networkName = cleanFilename(network.name.substring(0, 23).replace(/ /g, "-"));

		return `${networkName}-${network.uuid.substring(networkName.length + 1)}`;
	}

	static getChannelFileName(channel: Channel) {
		return `${cleanFilename(channel.name)}.log`;
	}
}

export default TextFileMessageStorage;

function cleanFilename(name: string) {
	name = filenamify(name, {replacement: "_"});
	name = name.toLowerCase();

	return name;
}
