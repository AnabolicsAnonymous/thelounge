import _ from "lodash";
import ws from "ws";
import express, {NextFunction, Request, Response} from "express";
import fs from "fs";
import path from "path";
import {Server as ioServer, Socket as ioSocket} from "socket.io";
import dns from "dns";
import colors from "./colors";
import net from "net";

import log from "./log";
import Client, {MessageContextResponseWithError} from "./client";
import ClientManager from "./clientManager";
import Uploader from "./plugins/uploader";
import Helper from "./helper";
import Config from "./config";
import Identification from "./identification";
import changelog from "./plugins/changelog";
import inputs from "./plugins/inputs";
import Auth from "./plugins/auth";
import {VALID_TYPING_STATUSES} from "../shared/types/typing";
import {
	REACTION_TAG,
	UNREACTION_TAG,
	isValidReaction,
	isValidReactionTarget,
} from "../shared/types/reaction";
import {injectServerConfig} from "./plugins/html-config";

import themes from "./plugins/packages/themes";
themes.loadLocalThemes();

import packages from "./plugins/packages/index";
import {NetworkWithIrcFramework} from "./models/network";
import Utils from "./command-line/utils";
import type {
	ClientToServerEvents,
	ServerToClientEvents,
	InterServerEvents,
	SocketData,
	AuthPerformData,
} from "../shared/types/socket-events";
import {ChanType} from "../shared/types/chan";
import {MessageType} from "../shared/types/msg";
import Msg from "./models/msg";
import {
	LockedSharedConfiguration,
	SharedConfiguration,
	ConfigNetDefaults,
	LockedConfigNetDefaults,
} from "../shared/types/config";

type ServerOptions = {
	dev: boolean;
};

// Cached built HTML (production only — read once at startup)
let cachedHtml: string | null = null;

type Socket = ioSocket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
export type Server = ioServer<
	ClientToServerEvents,
	ServerToClientEvents,
	InterServerEvents,
	SocketData
>;

// A random number that will force clients to reload the page if it differs
const serverHash = Math.floor(Date.now() * Math.random());

let manager: ClientManager | null = null;
let isDev = false;

export default async function (
	options: ServerOptions = {
		dev: false,
	}
) {
	log.info(`The Lounge ${colors.green(Helper.getVersion())} \
(Node.js ${colors.green(process.versions.node)} on ${colors.green(process.platform)} ${
		process.arch
	})`);
	log.info(`Configuration file: ${colors.green(Config.getConfigPath())}`);

	const staticOptions = {
		redirect: false,
		maxAge: 86400 * 1000,
	};

	const app = express();

	isDev = options.dev;

	if (options.dev) {
		await (await import("./plugins/dev-server")).default(app);
	}

	app.set("env", "production")
		.disable("x-powered-by")
		.use(allRequests)
		.use(addSecurityHeaders)
		.get("/", indexRequest)
		.get("/service-worker.js", forceNoCacheRequest)
		.use(express.static(Utils.getFileFromRelativeToRoot("public"), staticOptions))
		.use("/storage/", express.static(Config.getStoragePath(), staticOptions));

	if (Config.values.fileUpload.enable) {
		Uploader.router(app);
	}

	// This route serves *installed themes only*. Local themes are served directly
	// from the `public/themes/` folder as static assets, without entering this
	// handler. Remember this if you make changes to this function, serving of
	// local themes will not get those changes.
	app.get("/themes/:theme.css", (req, res) => {
		const themeName = encodeURIComponent(req.params.theme);
		const theme = themes.getByName(themeName);

		if (theme === undefined || theme.filename === undefined) {
			return res.status(404).send("Not found");
		}

		return res.sendFile(theme.filename);
	});

	app.get("/packages/:package/:filename", (req, res) => {
		const packageName = req.params.package;
		const fileName = req.params.filename;
		const packageFile = packages.getPackage(packageName);

		if (!packageFile || !packages.getFiles().includes(`${packageName}/${fileName}`)) {
			return res.status(404).send("Not found");
		}

		const packagePath = Config.getPackageModulePath(packageName);
		return res.sendFile(path.join(packagePath, fileName));
	});

	if (Config.values.public && (Config.values.ldap || {}).enable) {
		log.warn(
			"Server is public and set to use LDAP. Set to private mode if trying to use LDAP authentication."
		);
	}

	let server: import("http").Server | import("https").Server;

	if (!Config.values.https.enable) {
		const createServer = (await import("http")).createServer;
		server = createServer(app);
	} else {
		const keyPath = Helper.expandHome(Config.values.https.key);
		const certPath = Helper.expandHome(Config.values.https.certificate);
		const caPath = Helper.expandHome(Config.values.https.ca);

		if (!keyPath.length || !fs.existsSync(keyPath)) {
			log.error("Path to SSL key is invalid. Stopping server...");
			process.exit(1);
		}

		if (!certPath.length || !fs.existsSync(certPath)) {
			log.error("Path to SSL certificate is invalid. Stopping server...");
			process.exit(1);
		}

		if (caPath.length && !fs.existsSync(caPath)) {
			log.error("Path to SSL ca bundle is invalid. Stopping server...");
			process.exit(1);
		}

		const createServer = (await import("https")).createServer;
		server = createServer(
			{
				key: fs.readFileSync(keyPath),
				cert: fs.readFileSync(certPath),
				ca: caPath ? fs.readFileSync(caPath) : undefined,
			},
			app
		);
	}

	let listenParams:
		| string
		| {
				port: number;
				host: string | undefined;
		  };

	if (typeof Config.values.host === "string" && Config.values.host.startsWith("unix:")) {
		listenParams = Config.values.host.replace(/^unix:/, "");
	} else {
		listenParams = {
			port: Config.values.port,
			host: Config.values.host,
		};
	}

	// eslint-disable-next-line @typescript-eslint/restrict-template-expressions
	server.on("error", (err) => log.error(`${err}`));

	server.listen(listenParams, () => {
		if (typeof listenParams === "string") {
			log.info("Available on socket " + colors.green(listenParams));
		} else {
			const protocol = Config.values.https.enable ? "https" : "http";
			const address = server?.address();

			if (address && typeof address !== "string") {
				// TODO: Node may revert the Node 18 family string --> number change
				// @ts-expect-error This condition will always return 'false' since the types 'string' and 'number' have no overlap.
				if (address.family === "IPv6" || address.family === 6) {
					address.address = "[" + address.address + "]";
				}

				log.info(
					"Available at " +
						colors.green(`${protocol}://${address.address}:${address.port}/`) +
						` in ${colors.bold(Config.values.public ? "public" : "private")} mode`
				);
			}
		}

		// This should never happen
		if (!server) {
			return;
		}

		const sockets: Server = new ioServer(server, {
			wsEngine: ws.Server,
			cookie: false,
			serveClient: false,

			// TODO: type as Server.Transport[]
			transports: Config.values.transports as any,
			pingTimeout: 60000,
		});

		sockets.on("connect", (socket) => {
			// eslint-disable-next-line @typescript-eslint/restrict-template-expressions
			socket.on("error", (err) => log.error(`io socket error: ${err}`));

			if (Config.values.public) {
				performAuthentication.call(socket, {});
			} else {
				socket.on("auth:perform", performAuthentication);
				socket.emit("auth:start", serverHash);
			}
		});

		manager = new ClientManager();
		packages.loadPackages();

		const defaultTheme = themes.getByName(Config.values.theme);

		if (defaultTheme === undefined) {
			log.warn(
				`The specified default theme "${colors.red(
					Config.values.theme
				)}" does not exist, verify your config.`
			);
			Config.values.theme = "default";
		} else if (defaultTheme.themeColor) {
			Config.values.themeColor = defaultTheme.themeColor;
		}

		new Identification((identHandler, err) => {
			if (err) {
				log.error(`Could not start identd server, ${err.message}`);
				process.exit(1);
			} else if (!manager) {
				log.error("Could not start identd server, ClientManager is undefined");
				process.exit(1);
			}

			void manager.init(identHandler, sockets);
		});

		// Handle ctrl+c and kill gracefully
		let suicideTimeout: NodeJS.Timeout | null = null;

		const exitGracefully = async function () {
			if (suicideTimeout !== null) {
				return;
			}

			log.info("Exiting...");

			// Armed before anything is awaited, so a stalled database cannot hold
			// the process for mariadb's 120s acquireTimeout. Long enough for the
			// stores to finish queued writes, and inside Docker's 1 minute grace.
			suicideTimeout = setTimeout(() => process.exit(1), 45 * 1000);

			// Close all client and IRC connections. Awaited, not fired and
			// forgotten: quit() flushes buffered writes to disk and ends the
			// mariadb pool, and server.close()'s callback runs on the next tick
			// when no connections are open — process.exit(0) would beat the
			// microtask and drop everything still in the queue.
			if (manager) {
				const quits = await Promise.allSettled(
					manager.clients.map((client) => client.quit())
				);

				for (const result of quits) {
					if (result.status === "rejected") {
						log.error(`Failed to shut a client down cleanly: ${String(result.reason)}`);
					}
				}
			}

			if (Config.values.prefetchStorage) {
				log.info("Clearing prefetch storage folder, this might take a while...");

				(await import("./plugins/storage")).default.emptyDir();
			}

			// Close http server
			server?.close(() => {
				if (suicideTimeout !== null) {
					clearTimeout(suicideTimeout);
				}

				process.exit(0);
			});
		};

		/* eslint-disable @typescript-eslint/no-misused-promises */
		process.on("SIGINT", exitGracefully);
		process.on("SIGTERM", exitGracefully);
		/* eslint-enable @typescript-eslint/no-misused-promises */

		// Installed once startup is done, so a broken configuration still exits.
		// From here on a throw comes from a single socket event, IRC line or
		// request; exiting would drop every other user along with it.
		process.on("uncaughtException", (err) => {
			logProcessError("Uncaught exception", err);
		});
		process.on("unhandledRejection", (reason) => {
			logProcessError("Unhandled promise rejection", reason);
		});

		// Clear storage folder after server starts successfully
		if (Config.values.prefetchStorage) {
			import("./plugins/storage")
				.then(({default: storage}) => {
					storage.emptyDir();
				})
				.catch((err: Error) => {
					log.error(`Could not clear storage folder, ${err.message}`);
				});
		}

		changelog.checkForUpdates(manager);
	});

	return server;
}

// A peer able to trigger the same throw at will must not be able to fill the
// disk, so each distinct stack is logged at most once a minute.
const processErrors = new Map<string, {last: number; suppressed: number}>();

export function logProcessError(what: string, reason: unknown) {
	const text = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
	// Keyed on the frames, not the message, which may carry remote input.
	const key = `${what}\n${text.split("\n").slice(1).join("\n") || text}`;
	const now = Date.now();
	const seen = processErrors.get(key);

	if (seen && now - seen.last < 60 * 1000) {
		seen.suppressed++;
		return;
	}

	if (!seen && processErrors.size >= 1000) {
		processErrors.clear();
	}

	const repeats = seen?.suppressed
		? ` (${seen.suppressed} more like it in the last minute were not logged)`
		: "";
	log.error(`${what}: ${text}${repeats}`);
	processErrors.set(key, {last: now, suppressed: 0});
}

function getClientLanguage(socket: Socket): string | undefined {
	const acceptLanguage = socket.handshake.headers["accept-language"];

	if (typeof acceptLanguage === "string" && /^[\x00-\x7F]{1,50}$/.test(acceptLanguage)) {
		// only allow ASCII strings between 1-50 characters in length
		return acceptLanguage;
	}

	return undefined;
}

// Each proxy appends to these headers, so only entries added by our own proxies
// can be trusted; anything to their left is whatever the client sent. A number
// in reverseProxy counts the proxies in front of us.
function getForwarded(socket: Socket, header: string) {
	if (!Config.values.reverseProxy) {
		return undefined;
	}

	const values = String(socket.handshake.headers[header] ?? "")
		.split(/\s*,\s*/)
		.filter(Boolean);
	const hops = typeof Config.values.reverseProxy === "number" ? Config.values.reverseProxy : 1;

	return values[values.length - hops];
}

function getClientIp(socket: Socket): string {
	let ip = socket.handshake.address || "127.0.0.1";
	const candidate = getForwarded(socket, "x-forwarded-for");

	if (candidate && net.isIP(candidate)) {
		ip = candidate;
	}

	return ip.replace(/^::ffff:/, "");
}

function getClientSecure(socket: Socket) {
	return socket.handshake.secure || getForwarded(socket, "x-forwarded-proto") === "https";
}

function allRequests(_req: Request, res: Response, next: NextFunction) {
	res.setHeader("X-Content-Type-Options", "nosniff");
	return next();
}

function addSecurityHeaders(_req: Request, res: Response, next: NextFunction) {
	const policies = [
		"default-src 'none'", // default to nothing
		"base-uri 'none'", // disallow <base>, has no fallback to default-src
		"form-action 'self'", // 'self' to fix saving passwords in Firefox, even though login is handled in javascript
		"connect-src 'self' ws: wss:", // allow self for polling; websockets
		"style-src 'self' https: 'unsafe-inline'", // allow inline due to use in irc hex colors
		isDev ? "script-src 'self' 'unsafe-eval'" : "script-src 'self'", // javascript
		"worker-src 'self'", // service worker
		"manifest-src 'self'", // manifest.json
		"font-src 'self' https:", // allow loading fonts from secure sites (e.g. google fonts)
		"media-src 'self' https:", // self for notification sound; allow https media (audio previews)
	];

	// If prefetch is enabled, but storage is not, we have to allow mixed content
	// - https://user-images.githubusercontent.com is where we currently push our changelog screenshots
	// - data: is required for the HTML5 video player
	if (Config.values.prefetchStorage || !Config.values.prefetch) {
		policies.push("img-src 'self' data: https://user-images.githubusercontent.com");
		policies.unshift("block-all-mixed-content");
	} else {
		policies.push("img-src http: https: data:");
	}

	// Nothing should frame the client: a framed page can be used for clickjacking
	policies.push("frame-ancestors 'none'");

	res.setHeader("Content-Security-Policy", policies.join("; "));
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Referrer-Policy", "no-referrer");

	return next();
}

function forceNoCacheRequest(_req: Request, res: Response, next: NextFunction) {
	// Intermittent proxies must not cache the following requests,
	// browsers must fetch the latest version of these files (service worker, source maps)
	res.setHeader("Cache-Control", "no-cache, no-transform");
	return next();
}

function getBaseHtml(): string {
	if (cachedHtml) {
		return cachedHtml;
	}

	cachedHtml = fs.readFileSync(Utils.getFileFromRelativeToRoot("public", "index.html"), "utf-8");

	return cachedHtml;
}

function indexRequest(_req: Request, res: Response) {
	try {
		const html = injectServerConfig(getBaseHtml());
		res.setHeader("Content-Type", "text/html");
		res.send(html);
	} catch (e) {
		const err = e as Error;
		log.error(`failed to serve index request: ${err.name}, ${err.message}`);
		res.sendStatus(500);
	}
}

// Per socket. Input is counted in lines: room for a pasted block, then a few
// lines a second. Older history is a page per scroll.
const INPUT_BURST_LINES = 300;
const INPUT_LINES_PER_SECOND = 4;
const MORE_BURST = 30;
const MORE_PER_SECOND = 10;
const MAX_MORE_IN_FLIGHT = 2;
const MORE_SLOT_TIMEOUT_MS = 60 * 1000;
// Every event of a socket together; a page sends far fewer than this.
const EVENT_BURST = 500;
const EVENTS_PER_SECOND = 50;
const FLOOD_REFUSALS_PER_SECOND = 500;
// Settings are kept in memory, saved with the user and sent to every tab
const MAX_SETTINGS = 100;
const MAX_SETTING_LENGTH = 64 * 1024;
const MAX_SOCKETS_PER_USER = 20;

// The session list names each session by this, never by its stored key
function sessionId(key: string) {
	return key.slice(0, 16);
}

// Lets an event through while the bucket can pay its cost; refills up to burst.
function tokenBucket(burst: number, perSecond: number) {
	let tokens = burst;
	let last = Date.now();

	return (cost = 1) => {
		const now = Date.now();
		tokens = Math.min(burst, tokens + ((now - last) / 1000) * perSecond);
		last = now;

		if (tokens < cost) {
			return false;
		}

		tokens -= cost;
		return true;
	};
}

function lineCount(text: string) {
	let lines = 1;

	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
		lines++;
	}

	return lines;
}

function initializeClient(
	socket: Socket,
	client: Client,
	token: string,
	lastMessage: number,
	openChannel: number
) {
	socket.off("auth:perform", performAuthentication);
	socket.emit("auth:success");

	client.clientAttach(socket.id, token);

	// Client sends currently active channel on reconnect,
	// pass it into `open` directly so it is verified and updated if necessary
	if (openChannel) {
		client.open(socket.id, openChannel);

		// If client provided channel passes checks, use it. if client has invalid
		// channel open (or windows like settings) then use last known server active channel
		openChannel = client.attachedClients[socket.id].openChannel || client.lastActiveChannel;
	} else {
		openChannel = client.lastActiveChannel;
	}

	if (Config.values.fileUpload.enable) {
		new Uploader(socket);
	}

	socket.on("disconnect", function () {
		process.nextTick(() => client.clientDetach(socket.id));
	});

	// A refused event costs no history, IRC or database work. Past this many
	// refusals in one second the socket is not a person, and it is dropped.
	let floodSecond = 0;
	let floodRefusals = 0;

	const refuse = () => {
		const second = Math.floor(Date.now() / 1000);

		if (second !== floodSecond) {
			floodSecond = second;
			floodRefusals = 0;
		}

		if (++floodRefusals === FLOOD_REFUSALS_PER_SECOND) {
			log.warn(`Disconnecting a socket of ${client.name}: it is flooding the server`);
			socket.disconnect(true);
		}
	};

	const eventAllowance = tokenBucket(EVENT_BURST, EVENTS_PER_SECOND);

	socket.use((_packet, next) => {
		if (eventAllowance()) {
			next();
		} else {
			refuse();
		}
	});

	const inputAllowance = tokenBucket(INPUT_BURST_LINES, INPUT_LINES_PER_SECOND);
	let inputRefused = false;

	socket.on("input", (data) => {
		if (!_.isPlainObject(data) || typeof data.text !== "string") {
			return;
		}

		// Charged per line; the first token is taken before the lines are
		// counted, so a flood of huge texts is refused without reading them.
		if (inputAllowance(1) && inputAllowance(lineCount(data.text) - 1)) {
			inputRefused = false;
			client.input(data);
			return;
		}

		refuse();

		const target = inputRefused ? false : client.find(data.target);
		inputRefused = true;

		if (target) {
			target.chan.pushMessage(
				client,
				new Msg({
					type: MessageType.ERROR,
					text: `You are sending messages too quickly (at most ${INPUT_BURST_LINES} lines at once), so some were not sent.`,
				})
			);
		}
	});

	socket.on("typing", (data) => {
		if (!_.isPlainObject(data)) {
			return;
		}

		const status = data.status;

		if (!VALID_TYPING_STATUSES.has(status)) {
			return;
		}

		const target = client.find(data.target);

		if (!target) {
			return;
		}

		const {network, chan} = target;

		if (chan.type !== ChanType.CHANNEL && chan.type !== ChanType.QUERY) {
			return;
		}

		const irc = network.irc;

		if (!irc?.network?.cap?.isEnabled("message-tags")) {
			return;
		}

		irc.tagmsg(chan.name, {"+typing": status});
	});

	// https://ircv3.net/specs/client-tags/react
	socket.on("reaction:send", (data) => {
		if (!_.isPlainObject(data)) {
			return;
		}

		// The same target bound the inbound TAGMSG path applies.
		if (!isValidReaction(data.reaction) || !isValidReactionTarget(data.msgid)) {
			return;
		}

		const target = client.find(data.target);

		if (!target) {
			return;
		}

		const {network, chan} = target;

		if (chan.type !== ChanType.CHANNEL && chan.type !== ChanType.QUERY) {
			return;
		}

		const irc = network.irc;

		if (!irc?.network?.cap?.isEnabled("message-tags")) {
			return;
		}

		const nick = irc.user.nick;
		const applied = chan.applyReaction(data.msgid, nick, data.reaction, Boolean(data.remove));

		// Over a cap, everyone else would drop it, so it is not sent. The browser
		// already shows it, hence the removal.
		if (applied === "refused") {
			client.emit("reaction", {
				network: network.uuid,
				chan: chan.id,
				target: data.msgid,
				nick,
				reaction: data.reaction,
				removed: true,
				time: Date.now(),
			});
			return;
		}

		// +reply is mandatory for a reaction: it names the message being reacted
		// to. The spec forbids sending react and unreact together, so it is one or
		// the other.
		irc.tagmsg(chan.name, {
			[network.serverOptions.replyTag ?? "+reply"]: data.msgid,
			[data.remove ? UNREACTION_TAG : REACTION_TAG]: data.reaction,
		});

		// Record it ourselves rather than waiting for the server to echo the
		// TAGMSG back. echo-message covers PRIVMSG; most servers do not echo
		// TAGMSG, so relying on the round trip means your own reactions are never
		// stored and disappear on the next history load. The storage writes are
		// idempotent, so an echo that does arrive changes nothing.
		const provider = client.messageProvider;

		if (provider) {
			const stored = data.remove
				? provider.removeReaction(network, chan, data.msgid, nick, data.reaction)
				: provider.addReaction(
						network,
						chan,
						{
							target: data.msgid,
							reaction: data.reaction,
							nick,
							time: Date.now(),
						},
						// a message no longer in memory has to be stored to take one
						applied === "unloaded"
				  );

			stored.catch((e: any) => log.error(`Failed to store reaction: ${String(e)}`));
		}

		// Tell this user's other sessions, so a second tab or device stays in step.
		client.emit("reaction", {
			network: network.uuid,
			chan: chan.id,
			target: data.msgid,
			nick,
			reaction: data.reaction,
			removed: Boolean(data.remove),
			time: Date.now(),
		});
	});

	const moreAllowance = tokenBucket(MORE_BURST, MORE_PER_SECOND);
	let moreInFlight = 0;

	socket.on("more", (data) => {
		if (!_.isPlainObject(data)) {
			return;
		}

		const target = client.find(data.target);

		if (!target) {
			return;
		}

		if (moreInFlight >= MAX_MORE_IN_FLIGHT || !moreAllowance()) {
			refuse();
			// The client keeps its "load more" button disabled until it hears back.
			socket.emit("more", {
				chan: target.chan.id,
				messages: [],
				totalMessages: target.chan.messages.length,
			});
			return;
		}

		// With a known target, null means a page was asked of the IRC server.
		moreInFlight++;
		let held = true;

		const release = () => {
			if (held) {
				held = false;
				moreInFlight--;
			}
		};

		// A page the IRC server never finishes must not keep its slot for good.
		const expiry = setTimeout(release, MORE_SLOT_TIMEOUT_MS).unref();
		const history = client.more(data, (older) => {
			clearTimeout(expiry);
			release();
			socket.emit("more", older);
		});

		if (history !== null) {
			clearTimeout(expiry);
			release();
			socket.emit("more", history);
		}
	});

	socket.on("network:new", (data) => {
		if (_.isPlainObject(data)) {
			// prevent people from overriding webirc settings
			data.uuid = null;
			data.commands = null;
			data.ignoreList = null;

			client.connectToNetwork(data);
		}
	});

	socket.on("network:get", (data) => {
		if (typeof data !== "string") {
			return;
		}

		const network = _.find(client.networks, {uuid: data});

		if (!network) {
			return;
		}

		socket.emit("network:info", network.exportForEdit());
	});

	socket.on("network:edit", (data) => {
		if (!_.isPlainObject(data)) {
			return;
		}

		const network = _.find(client.networks, {uuid: data.uuid});

		if (!network) {
			return;
		}

		(network as NetworkWithIrcFramework).edit(client, data);
	});

	socket.on("history:clear", (data) => {
		if (_.isPlainObject(data)) {
			client.clearHistory(data);
		}
	});

	if (!Config.values.public && !Config.values.ldap.enable) {
		socket.on("change-password", (data) => {
			if (_.isPlainObject(data)) {
				const old = data.old_password;
				const p1 = data.new_password;
				const p2 = data.verify_password;

				if (typeof p1 !== "string" || p1 === "" || p1 !== p2) {
					socket.emit("change-password", {
						error: "",
						success: false,
					});
					return;
				}

				if (Helper.password.isTooLong(p1)) {
					socket.emit("change-password", {
						error: "password_too_long",
						success: false,
					});
					return;
				}

				Helper.password
					.compare(typeof old === "string" ? old : "", client.config.password)
					.then((matching) => {
						if (!matching) {
							socket.emit("change-password", {
								error: "password_incorrect",
								success: false,
							});
							return;
						}

						const hash = Helper.password.hash(p1);

						// Changing the password is how people lock out a stolen session,
						// so only the session doing the change survives it. Removed before
						// saving so the same write persists both.
						for (const sessionToken of Object.keys(client.config.sessions)) {
							if (sessionToken !== token) {
								delete client.config.sessions[sessionToken];
							}
						}

						client.setPassword(hash, (success: boolean) => {
							if (success) {
								_.forEach(client.attachedClients, (attachedClient, socketId) => {
									if (attachedClient.token === token) {
										return;
									}

									const otherSocket = manager!.sockets
										.of("/")
										.sockets.get(socketId);
									otherSocket?.emit("sign-out");
									otherSocket?.disconnect();
								});
							}

							socket.emit("change-password", {
								success: success,
								error: success ? undefined : "update_failed",
							});
						});
					})
					.catch((error: Error) => {
						log.error(`Error while checking users password. Error: ${error.message}`);
					});
			}
		});
	}

	socket.on("open", (data) => {
		client.open(socket.id, data);
	});

	socket.on("sort:networks", (data) => {
		if (!_.isPlainObject(data)) {
			return;
		}

		if (!Array.isArray(data.order)) {
			return;
		}

		client.sortNetworks(data.order);
	});

	socket.on("sort:channels", (data) => {
		if (!_.isPlainObject(data)) {
			return;
		}

		if (!Array.isArray(data.order) || typeof data.network !== "string") {
			return;
		}

		client.sortChannels(data.network, data.order);
	});

	socket.on("names", (data) => {
		if (_.isPlainObject(data)) {
			client.names(data);
		}
	});

	socket.on("changelog", () => {
		Promise.all([changelog.fetch(), packages.outdated()])
			.then(([changelogData, packageUpdate]) => {
				changelogData.packages = packageUpdate;
				socket.emit("changelog", changelogData);
			})
			.catch((error: Error) => {
				log.error(`Error while fetching changelog. Error: ${error.message}`);
			});
	});

	// In public mode only one client can be connected,
	// so there's no need to handle msg:preview:toggle
	if (!Config.values.public) {
		socket.on("msg:preview:toggle", (data) => {
			if (!_.isPlainObject(data)) {
				return;
			}

			const networkAndChan = client.find(data.target);
			const newState = Boolean(data.shown);

			if (!networkAndChan) {
				return;
			}

			// Process multiple message at once for /collapse and /expand commands
			if (Array.isArray(data.messageIds)) {
				for (const msgId of data.messageIds) {
					const message = networkAndChan.chan.findMessage(msgId);

					if (message) {
						for (const preview of message.previews) {
							preview.shown = newState;
						}
					}
				}

				return;
			}

			const message = data.msgId ? networkAndChan.chan.findMessage(data.msgId) : null;

			if (!message) {
				return;
			}

			const preview = data.link ? message.findPreview(data.link) : null;

			if (preview) {
				preview.shown = newState;
			}
		});
	}

	socket.on("mentions:get", () => {
		socket.emit("mentions:list", client.mentions);
	});

	socket.on("mentions:dismiss", (msgId) => {
		if (typeof msgId !== "number") {
			return;
		}

		const index = client.mentions.findIndex((m) => m.msgId === msgId);

		if (index !== -1) {
			client.mentions.splice(index, 1);
		}
	});

	socket.on("mentions:dismiss_all", () => {
		client.mentions = [];
	});

	if (!Config.values.public) {
		socket.on("push:register", (subscription) => {
			if (!Object.prototype.hasOwnProperty.call(client.config.sessions, token)) {
				return;
			}

			const registration = client.registerPushSubscription(
				client.config.sessions[token],
				subscription
			);

			if (registration) {
				void client.manager.webPush.pushSingle(client, registration, {
					type: "notification",
					timestamp: Date.now(),
					title: "The Lounge",
					body: "🚀 Push notifications have been enabled",
				});
			} else {
				socket.emit("push:refused");
			}
		});

		socket.on("push:unregister", () => client.unregisterPushSubscription(token));
	}

	const sendSessionList = () => {
		// TODO: this should use the ClientSession type currently in client
		const sessions = _.map(client.config.sessions, (session, sessionToken) => {
			return {
				current: sessionToken === token,
				active: _.reduce(
					client.attachedClients,
					(count, attachedClient) =>
						count + (attachedClient.token === sessionToken ? 1 : 0),
					0
				),
				lastUse: session.lastUse,
				ip: session.ip,
				agent: session.agent,
				// enough to name the session for sign-out, not the stored key itself
				token: sessionId(sessionToken),
			};
		});

		socket.emit("sessions:list", sessions);
	};

	socket.on("sessions:get", sendSessionList);

	if (!Config.values.public) {
		socket.on("setting:set", (newSetting) => {
			if (!_.isPlainObject(newSetting)) {
				return;
			}

			if (
				typeof newSetting.value === "object" ||
				typeof newSetting.name !== "string" ||
				!/^[a-zA-Z0-9]\w{0,63}$/.test(newSetting.name) ||
				String(newSetting.value).length > MAX_SETTING_LENGTH ||
				(!Object.prototype.hasOwnProperty.call(
					client.config.clientSettings,
					newSetting.name
				) &&
					_.size(client.config.clientSettings) >= MAX_SETTINGS)
			) {
				return;
			}

			// We do not need to do write operations and emit events if nothing changed.
			if (client.config.clientSettings[newSetting.name] !== newSetting.value) {
				client.config.clientSettings[newSetting.name] = newSetting.value;

				// Pass the setting to all clients.
				client.emit("setting:new", {
					name: newSetting.name,
					value: newSetting.value,
				});

				client.save();

				if (newSetting.name === "highlights" || newSetting.name === "highlightExceptions") {
					client.compileCustomHighlights();
				} else if (newSetting.name === "awayMessage") {
					if (typeof newSetting.value !== "string") {
						newSetting.value = "";
					}

					client.awayMessage = newSetting.value;
				}
			}
		});

		socket.on("setting:get", () => {
			if (!Object.prototype.hasOwnProperty.call(client.config, "clientSettings")) {
				socket.emit("setting:all", {});
				return;
			}

			const clientSettings = client.config.clientSettings;
			socket.emit("setting:all", clientSettings);
		});

		// One of each at a time per socket; the client only ever waits on its latest.
		let searching = false;
		let loadingContext = false;

		socket.on("search", (query) => {
			// The payload is whatever the socket sent, and it is dereferenced below
			// (and spread into the failure response), so it has to be an object
			// before anything touches it.
			if (!_.isPlainObject(query)) {
				return;
			}

			// The query is sent back with every answer, so it stays small.
			if (typeof query.searchTerm !== "string" || query.searchTerm.length > 1000) {
				return;
			}

			query = _.pick(query, ["searchTerm", "networkUuid", "channelName", "offset", "before"]);

			// partial, not empty: an empty page tells the client it has reached the
			// end of the history and hides the pager for good. A failure is not
			// the end of anything, and the user needs to be able to retry.
			const unanswered = () =>
				socket.emit("search:results", {
					...query,
					results: [],
					pageSize: 0,
					partial: true,
				});

			if (searching) {
				refuse();
				unanswered();
				return;
			}

			searching = true;
			client
				.search(query)
				.then((results) => {
					socket.emit("search:results", results);
				})
				.catch((e: any) => {
					// Not the error object: a mariadb driver error stringifies to the
					// failing statement plus its bound parameters, i.e. the search
					// term and the user's message text.
					log.error(`Search failed for ${client.name}: ${e.sqlMessage ?? e.message}`);
					unanswered();
				})
				.finally(() => {
					searching = false;
				});
		});

		// "Jump to this message": fetch a search hit or mention along with the
		// conversation surrounding it.
		socket.on("msg:context", (data) => {
			// Guard before touching the payload: socket.io calls listeners from
			// process.nextTick with no try/catch, so a null or scalar payload
			// would throw out of the listener as an uncaught exception.
			if (!_.isPlainObject(data)) {
				return;
			}

			// Coerced, not type-checked. The client builds this payload out of
			// route query parameters, which are strings — "12345", not 12345 — so
			// a guard demanding numbers here would drop every well-formed request
			// on the floor and leave the browser on a spinner with nothing to say
			// about it. getContext() does the same for the anchor fields.
			const requestId = Number(data.requestId);
			const target = Number(data.target);

			// The only genuinely unanswerable case: without these two the client
			// cannot match a response to its request, so there is nowhere to send
			// an error either. Logged rather than swallowed, because a silently
			// discarded request is indistinguishable from a broken feature.
			if (!Number.isFinite(requestId) || !Number.isFinite(target)) {
				log.warn(
					`Ignoring a malformed msg:context request from ${client.name} (target=${String(
						data.target
					)}, requestId=${String(data.requestId)})`
				);
				return;
			}

			// The client shows a spinner until an answer arrives, failure included.
			const unanswered = (error: string) => {
				const failure: MessageContextResponseWithError = {
					chan: target,
					requestId,
					anchorDbId: null,
					anchorMsgid:
						typeof data.msgid === "string" && data.msgid.length <= 512
							? data.msgid
							: undefined,
					messages: [],
					error,
				};
				socket.emit("msg:context", failure);
			};

			if (loadingContext) {
				refuse();
				unanswered("Another message is still loading. Try again in a moment.");
				return;
			}

			loadingContext = true;
			client
				.getContext({...data, requestId, target})
				.then((context) => {
					socket.emit("msg:context", context);
				})
				.catch((e: any) => {
					// Not the error object itself: a mariadb driver error
					// stringifies to the failing statement plus its bound
					// parameters, i.e. the user's own message text.
					const reason = e.sqlMessage ?? e.message;
					log.error(`Fetching message context failed for ${client.name}: ${reason}`);
					unanswered("The server could not read the history around that message.");
				})
				.finally(() => {
					loadingContext = false;
				});
		});

		socket.on("mute:change", (data) => {
			if (!_.isPlainObject(data)) {
				return;
			}

			const {target, setMutedTo} = data;
			const networkAndChan = client.find(target);

			if (!networkAndChan) {
				return;
			}

			const {chan, network} = networkAndChan;

			// If the user mutes the lobby, we mute the entire network.
			if (chan.type === ChanType.LOBBY) {
				for (const channel of network.channels) {
					if (channel.type !== ChanType.SPECIAL) {
						channel.setMuteStatus(setMutedTo);
					}
				}
			} else {
				if (chan.type !== ChanType.SPECIAL) {
					chan.setMuteStatus(setMutedTo);
				}
			}

			for (const attachedClient of Object.keys(client.attachedClients)) {
				manager!.sockets.in(attachedClient).emit("mute:changed", {
					target,
					status: setMutedTo,
				});
			}

			client.save();
		});
	}

	socket.on("sign-out", (sessionToSignOut) => {
		// If no session provided, sign same client out
		const tokenToSignOut =
			!sessionToSignOut || typeof sessionToSignOut !== "string"
				? token
				: Object.keys(client.config.sessions).find(
						(key) => sessionId(key) === sessionToSignOut
				  );

		if (
			!tokenToSignOut ||
			!Object.prototype.hasOwnProperty.call(client.config.sessions, tokenToSignOut)
		) {
			return;
		}

		delete client.config.sessions[tokenToSignOut];

		client.save();

		_.map(client.attachedClients, (attachedClient, socketId) => {
			if (attachedClient.token !== tokenToSignOut) {
				return;
			}

			// The socket may already be gone while its detach is still pending
			const socketToRemove = manager!.sockets.of("/").sockets.get(socketId);

			socketToRemove?.emit("sign-out");
			socketToRemove?.disconnect();
		});

		// Do not send updated session list if user simply logs out
		if (tokenToSignOut !== token) {
			sendSessionList();
		}
	});

	// socket.join is a promise depending on the adapter.
	void socket.join(client.id);

	const sendInitEvent = (tokenToSend?: string) => {
		socket.emit("init", {
			active: openChannel,
			networks: client.networks.map((network) =>
				network.getFilteredClone(openChannel, lastMessage)
			),
			token: tokenToSend,
		});
		socket.emit("commands", inputs.getCommands());
	};

	if (Config.values.public) {
		sendInitEvent();
	} else if (!token) {
		client.generateToken((newToken) => {
			token = client.calculateTokenHash(newToken);

			// generateToken is asynchronous, so the socket may have disconnected while it
			// was running, in which case clientDetach has already removed the attached
			// client. There is nothing left to hand the token to: the session would record
			// a connection that is gone and sendInitEvent would emit into a closed socket.
			const attachedClient = client.attachedClients[socket.id];

			if (!attachedClient) {
				return;
			}

			attachedClient.token = token;

			client.updateSession(token, getClientIp(socket), socket.request);
			sendInitEvent(newToken);
		});
	} else {
		client.updateSession(token, getClientIp(socket), socket.request);
		sendInitEvent();
	}
}

function getClientConfiguration(): SharedConfiguration | LockedSharedConfiguration {
	const common = {
		fileUpload: Config.values.fileUpload.enable,
		ldapEnabled: Config.values.ldap.enable,
		isUpdateAvailable: changelog.isUpdateAvailable,
		applicationServerKey: manager!.webPush.vapidKeys!.publicKey,
		version: Helper.getVersionNumber(),
		gitCommit: Helper.getGitCommit(),
		themes: themes.getAll(),
		defaultTheme: Config.values.theme,
		public: Config.values.public,
		useHexIp: Config.values.useHexIp,
		prefetch: Config.values.prefetch,
		fileUploadMaxFileSize: Uploader ? Uploader.getMaxFileSize() : undefined, // TODO can't be undefined?
	};

	const defaultsOverride = {
		nick: Config.getDefaultNick(), // expand the number part

		// TODO: this doesn't seem right, if the client needs this as a buffer
		// the client ought to add it on its own
		sasl: "",
		saslAccount: "",
		saslPassword: "",
	};

	if (!Config.values.lockNetwork) {
		const defaults: ConfigNetDefaults = {
			..._.clone(Config.values.defaults),
			...defaultsOverride,
		};
		const result: SharedConfiguration = {
			...common,
			defaults: defaults,
			lockNetwork: Config.values.lockNetwork,
		};
		return result;
	}

	// Only send defaults that are visible on the client
	const defaults: LockedConfigNetDefaults = {
		..._.omit(Config.values.defaults, ["host", "port", "tls", "rejectUnauthorized"]),
		...defaultsOverride,
	};

	const result: LockedSharedConfiguration = {
		...common,
		lockNetwork: Config.values.lockNetwork,
		defaults: defaults,
	};

	return result;
}

// The password check is asynchronous, so without this a burst of auth:perform
// frames on one socket would all be checked and could all succeed together.
const pendingAuth = new WeakSet<Socket>();

// Password checks per address and per address + user name. An attempt is
// counted before it is checked, so parallel connections cannot all get in,
// and after the free attempts each one has to wait twice as long as the last.
type AuthBucket = {count: number; last: number; free: number};
const authAttempts = new Map<string, AuthBucket>();
const AUTH_FREE_ATTEMPTS = 5;
// Higher, so one guesser behind a shared address cannot lock every user out.
const AUTH_FREE_ATTEMPTS_PER_ADDRESS = 30;
const AUTH_MAX_DELAY = 15 * 60 * 1000;
const AUTH_FORGET_AFTER = 15 * 60 * 1000;

function performAuthentication(this: Socket, data: AuthPerformData) {
	if (!_.isPlainObject(data)) {
		return;
	}

	const socket = this;
	let client: Client | undefined;
	let token: string;

	const finalInit = () => {
		let lastMessage = -1;

		if (data && "lastMessage" in data && data.lastMessage) {
			lastMessage = data.lastMessage;
		}

		// TODO: bonkers, but for now good enough until we rewrite the logic properly
		// initializeClient will check for if(openChannel) and as 0 is falsey it does the fallback...
		let openChannel = 0;

		if (data && "openChannel" in data && data.openChannel) {
			openChannel = data.openChannel;
		}

		// TODO: remove this once the logic is cleaned up
		if (!client) {
			throw new Error("finalInit called with undefined client, this is a bug");
		}

		// again, as others may have signed in during the address lookup
		if (refuseExtraSocket(socket, client)) {
			return;
		}

		initializeClient(socket, client, token, lastMessage, openChannel);
	};

	const initClient = () => {
		if (!client) {
			throw new Error("initClient called with undefined client");
		}

		if (refuseExtraSocket(socket, client)) {
			return;
		}

		// Configuration does not change during runtime of TL,
		// and the client listens to this event only once
		if (data && (!("hasConfig" in data) || !data.hasConfig)) {
			socket.emit("configuration", getClientConfiguration());

			socket.emit(
				"push:issubscribed",
				token && client.config.sessions[token].pushSubscription ? true : false
			);
		}

		const clientIP = getClientIp(socket);

		client.config.browser = {
			ip: clientIP,
			isSecure: getClientSecure(socket),
			language: getClientLanguage(socket),
		};

		// If webirc is enabled perform reverse dns lookup
		if (Config.values.webirc === null) {
			return finalInit();
		}

		const cb_client = client; // ensure that TS figures out that client can't be nil
		reverseDnsLookup(clientIP, (hostname) => {
			cb_client.config.browser!.hostname = hostname;

			finalInit();
		});
	};

	if (pendingAuth.has(socket)) {
		return;
	}

	if (Config.values.public) {
		pendingAuth.add(socket);
		client = new Client(manager!);
		client.connect();
		manager!.clients.push(client);

		const cb_client = client; // ensure TS can see we never have a nil client
		socket.on("disconnect", function () {
			manager!.clients = _.without(manager!.clients, cb_client);
			cb_client.quit().catch((e: any) => {
				log.error(`Failed to shut a public client down cleanly: ${String(e)}`);
			});
		});

		initClient();

		return;
	}

	if (typeof data.user !== "string") {
		return;
	}

	const authCallback = (success: boolean) => {
		// Authorization failed
		if (!success) {
			if (!client) {
				log.warn(
					`Authentication for non existing user attempted from ${colors.bold(
						getClientIp(socket)
					)}`
				);
			} else {
				log.warn(
					`Authentication failed for user ${colors.bold(data.user)} from ${colors.bold(
						getClientIp(socket)
					)}`
				);
			}

			socket.emit("auth:failed");
			return;
		}

		// If authorization succeeded but there is no loaded user,
		// load it and find the user again (this happens with LDAP)
		if (!client) {
			client = manager!.loadUser(data.user);

			if (!client) {
				throw new Error(`authCallback: ${data.user} not found after second lookup`);
			}
		}

		initClient();
	};

	client = manager!.findClient(data.user);

	// We have found an existing user and client has provided a token
	if (client && "token" in data && typeof data.token === "string" && data.token) {
		const providedToken = client.calculateTokenHash(data.token);

		if (Object.prototype.hasOwnProperty.call(client.config.sessions, providedToken)) {
			token = providedToken;

			// with webirc the sign-in waits on a DNS lookup before it completes
			pendingAuth.add(socket);
			authCallback(true);
			return;
		}
	}

	if (!("user" in data && "password" in data) || typeof data.password !== "string") {
		logNoPassword(getClientIp(socket));
		socket.emit("auth:failed");
		return;
	}

	const ip = getClientIp(socket);
	const user = data.user;

	if (!reserveAuthAttempt(ip, user)) {
		socket.emit("auth:failed", {throttled: true});
		return;
	}

	pendingAuth.add(socket);

	Auth.initialize().then(() => {
		// Perform password checking
		Auth.auth(manager, client, user, data.password, (success: boolean) => {
			settleAuthAttempt(ip, user, success);

			if (!success) {
				pendingAuth.delete(socket);
			}

			authCallback(success);
		});
	});
}

// Token sign-ins are not throttled, and every socket has its own allowances.
// A socket whose connection died silently counts until socket.io's ping gives up.
function refuseExtraSocket(socket: Socket, client: Client) {
	const sockets = manager!.sockets.of("/").sockets;
	const connected = Object.keys(client.attachedClients).filter(
		(id) => sockets.get(id)?.connected
	).length;

	if (connected < MAX_SOCKETS_PER_USER) {
		return false;
	}

	socket.emit("auth:refused");
	socket.disconnect(true);
	return true;
}

// Attempts without a password are not throttled, so their log lines are capped instead
const noPasswordLog = {minute: 0, count: 0};

function logNoPassword(ip: string) {
	const minute = Math.floor(Date.now() / 60000);

	if (minute !== noPasswordLog.minute) {
		noPasswordLog.minute = minute;
		noPasswordLog.count = 0;
	}

	if (++noPasswordLog.count <= 10) {
		log.warn(`Authentication without a password attempted from ${colors.bold(ip)}`);
	}
}

// [address bucket, address + user bucket]
function authBucketKeys(ip: string, user: string) {
	let address = ip;

	// Whoever holds an IPv6 address usually holds its whole /64.
	if (net.isIPv6(ip)) {
		const words = Helper.ipv6Words(ip);
		const mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;

		if (!mapped) {
			address = `${words
				.slice(0, 4)
				.map((w) => w.toString(16))
				.join(":")}::/64`;
		}
	}

	return [`address ${address}`, `account ${address} ${user.toLowerCase()}`] as const;
}

function authDelay(entry: AuthBucket) {
	return entry.count < entry.free
		? 0
		: Math.min(1000 * 2 ** (entry.count - entry.free), AUTH_MAX_DELAY);
}

// Not merely past its delay: a bucket at the cap must not reset after one wait.
function isAuthBucketStale(entry: AuthBucket, now: number) {
	return now - entry.last >= authDelay(entry) + AUTH_FORGET_AFTER;
}

// Counts the attempt and returns true when it may be checked now.
export function reserveAuthAttempt(ip: string, user: string) {
	const now = Date.now();
	const keys = authBucketKeys(ip, user);

	if (
		keys.some((key) => {
			const entry = authAttempts.get(key);
			return entry && entry.last + authDelay(entry) > now;
		})
	) {
		return false;
	}

	for (const [i, key] of keys.entries()) {
		const entry = authAttempts.get(key);

		if (entry && !isAuthBucketStale(entry, now)) {
			entry.count++;
			entry.last = now;
			continue;
		}

		if (authAttempts.size >= 10000) {
			for (const [k, value] of authAttempts) {
				if (isAuthBucketStale(value, now)) {
					authAttempts.delete(k);
				}
			}

			if (authAttempts.size >= 10000) {
				authAttempts.delete(authAttempts.keys().next().value!);
			}
		}

		authAttempts.set(key, {
			count: 1,
			last: now,
			free: i === 0 ? AUTH_FREE_ATTEMPTS_PER_ADDRESS : AUTH_FREE_ATTEMPTS,
		});
	}

	return true;
}

// A successful sign-in gives its attempt back.
export function settleAuthAttempt(ip: string, user: string, success: boolean) {
	if (!success) {
		return;
	}

	const [address, account] = authBucketKeys(ip, user);
	const entry = authAttempts.get(address);

	if (entry) {
		entry.count = Math.max(0, entry.count - 1);
	}

	authAttempts.delete(account);
}

function reverseDnsLookup(ip: string, callback: (hostname: string) => void) {
	// node can throw, even if we provide valid input based on the DNS server
	// returning SERVFAIL it seems: https://github.com/thelounge/thelounge/issues/4768
	// so we manually resolve with the ip as a fallback in case something fails
	try {
		dns.reverse(ip, (reverseErr, hostnames) => {
			if (reverseErr || hostnames.length < 1) {
				return callback(ip);
			}

			dns.resolve(
				hostnames[0],
				net.isIP(ip) === 6 ? "AAAA" : "A",
				(resolveErr, resolvedIps) => {
					// TODO: investigate SoaRecord class
					if (!Array.isArray(resolvedIps)) {
						return callback(ip);
					}

					if (resolveErr || resolvedIps.length < 1) {
						return callback(ip);
					}

					for (const resolvedIp of resolvedIps) {
						if (ip === resolvedIp) {
							return callback(hostnames[0]);
						}
					}

					return callback(ip);
				}
			);
		});
	} catch (err) {
		log.error(`failed to resolve rDNS for ${ip}, using ip instead`, (err as any).toString());
		setImmediate(callback, ip); // makes sure we always behave asynchronously
	}
}
