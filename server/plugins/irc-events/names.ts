import {IrcEventHandler} from "../../client";

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("userlist", function (data) {
		const chan = network.getChannel(data.channel);

		if (typeof chan === "undefined") {
			return;
		}

		const newUsers = new Map();

		data.users.forEach((user) => {
			const newUser = chan.getUser(user.nick);
			newUser.setModes(user.modes, network.serverOptions.PREFIX);

			newUsers.set(user.nick.toLowerCase(), newUser);
		});

		chan.users = newUsers;

		client.emit("users", {
			chan: chan.id,
		});
	});

	irc.on("wholist", function (data) {
		const chan = network.getChannel(data.target);

		if (typeof chan === "undefined") {
			return;
		}

		let changed = false;

		data.users.forEach((whoUser) => {
			const user = chan.findUser(whoUser.nick);

			if (user && whoUser.bot && !user.isBot) {
				user.isBot = true;
				changed = true;
			}

			// WHOX reports the account, "" when logged out
			if (user && typeof whoUser.account === "string" && user.account !== whoUser.account) {
				user.account = whoUser.account;
				changed = true;
			}
		});

		if (changed) {
			client.emit("users", {
				chan: chan.id,
			});
		}
	});

	// account-notify
	irc.on("account", function (data) {
		const account = typeof data.account === "string" ? data.account : "";

		for (const chan of network.channels) {
			const user = typeof data.nick === "string" ? chan.findUser(data.nick) : undefined;

			if (user && user.account !== account) {
				user.account = account;
				client.emit("users", {chan: chan.id});
			}
		}
	});
};
