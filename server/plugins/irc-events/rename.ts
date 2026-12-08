import {IrcEventHandler} from "../../client";
import Msg from "../../models/msg";
import type Chan from "../../models/chan";
import type Network from "../../models/network";
import log from "../../log";
import {ChanType} from "../../../shared/types/chan";

// https://ircv3.net/specs/extensions/channel-rename
type RenamingStorage = {
	renameChannel?: (network: Network, channel: Chan, oldName: string) => Promise<void>;
};

// Moving a channel's stored history rewrites all of it in one transaction, which
// a server could otherwise ask for in a loop
const HISTORY_MOVES_BURST = 3;
const HISTORY_MOVE_EVERY_MS = 60 * 1000;

export default <IrcEventHandler>function (irc, network) {
	const client = this;
	let moves = HISTORY_MOVES_BURST;
	let lastMove = Date.now();

	const mayMoveHistory = () => {
		const now = Date.now();
		moves = Math.min(HISTORY_MOVES_BURST, moves + (now - lastMove) / HISTORY_MOVE_EVERY_MS);
		lastMove = now;

		if (moves < 1) {
			return false;
		}

		moves--;
		return true;
	};

	irc.on("unknown command", function (command) {
		if (command.command !== "RENAME") {
			return;
		}

		const [oldName, newName, reason] = command.params;
		const chan = network.getChannel(oldName);

		if (
			!chan ||
			chan.type !== ChanType.CHANNEL ||
			typeof newName !== "string" ||
			!network.serverOptions.CHANTYPES.includes(newName[0]) ||
			/[\s,\x00-\x1f]/.test(newName) ||
			newName.length > 200 ||
			// Never merge two windows
			(network.getChannel(newName) && network.getChannel(newName) !== chan)
		) {
			return;
		}

		chan.name = newName;

		client.emit("channel:rename", {chan: chan.id, name: newName});

		// Past the allowance the window is renamed, but its history stays under the old name
		if (mayMoveHistory()) {
			for (const storage of client.messageStorage as RenamingStorage[]) {
				storage
					.renameChannel?.(network, chan, oldName)
					.catch((e: any) =>
						log.error(`Failed to rename a channel log: ${e?.message ?? e}`)
					);
			}
		}

		chan.pushMessage(
			client,
			new Msg({
				time: command.getServerTime?.(),
				text:
					`${
						command.nick || "The server"
					} renamed the channel from ${oldName} to ${newName}` +
					(reason ? ` (${reason})` : ""),
			})
		);

		client.save();
	});
};
