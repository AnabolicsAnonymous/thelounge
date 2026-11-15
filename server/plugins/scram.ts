import crypto from "crypto";

// SASL SCRAM-SHA-256 client (RFC 5802, RFC 7677), run over AUTHENTICATE lines.
// https://ircv3.net/specs/extensions/sasl-3.1#the-authenticate-command
// Passwords are used as given; SASLprep is not applied.

const CHUNK = 400;
// PBKDF2 runs on the thread pool, but a hostile server must not pick the cost
const MAX_ITERATIONS = 600000;
const MAX_REPLY = 4096;

const hmac = (key: Buffer, data: string) => crypto.createHmac("sha256", key).update(data).digest();
const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest();
const b64 = (data: string | Buffer) => Buffer.from(data).toString("base64");

function parseAttributes(message: string) {
	const attributes = new Map<string, string>();

	for (const part of message.split(",")) {
		const eq = part.indexOf("=");

		if (eq === 1) {
			attributes.set(part[0], part.slice(2));
		}
	}

	return attributes;
}

export default class ScramSha256 {
	private stage = 0;
	private buffer = "";
	private clientFirstBare = "";
	private serverSignature: Buffer | null = null;

	private account: string;
	private password: string;
	private send: (payload: string) => void;
	private fail: (reason: string) => void;
	private nonce: string;

	constructor(
		account: string,
		password: string,
		send: (payload: string) => void,
		fail: (reason: string) => void,
		nonce = crypto.randomBytes(18).toString("base64")
	) {
		this.account = account;
		this.password = password;
		this.send = send;
		this.fail = fail;
		this.nonce = nonce;
	}

	// Feed the parameter of one AUTHENTICATE line from the server.
	receive(param: string) {
		// Long payloads arrive in 400-byte pieces, the last one shorter or "+"
		if (param !== "+") {
			this.buffer += param;

			if (this.buffer.length > MAX_REPLY) {
				return this.abort("server reply too long");
			}

			if (param.length === CHUNK) {
				return;
			}
		}

		const payload = Buffer.from(this.buffer, "base64").toString("utf8");
		this.buffer = "";

		switch (this.stage++) {
			case 0:
				return this.clientFirst();
			case 1:
				return this.clientFinal(payload);
			case 2:
				return this.verify(payload);
			default:
				return this.abort("unexpected message");
		}
	}

	private clientFirst() {
		const name = this.account.replace(/=/g, "=3D").replace(/,/g, "=2C");
		this.clientFirstBare = `n=${name},r=${this.nonce}`;
		this.send(b64(`n,,${this.clientFirstBare}`));
	}

	private clientFinal(serverFirst: string) {
		const attributes = parseAttributes(serverFirst);
		const nonce = attributes.get("r") ?? "";
		const salt = Buffer.from(attributes.get("s") ?? "", "base64");
		const iterations = Number(attributes.get("i"));

		if (
			!nonce.startsWith(this.nonce) ||
			nonce.length === this.nonce.length ||
			salt.length === 0 ||
			!Number.isInteger(iterations) ||
			iterations < 1 ||
			iterations > MAX_ITERATIONS
		) {
			return this.abort("invalid server challenge");
		}

		crypto.pbkdf2(this.password, salt, iterations, 32, "sha256", (err, salted) => {
			if (err) {
				return this.abort(err.message);
			}

			const withoutProof = `c=biws,r=${nonce}`;
			const authMessage = `${this.clientFirstBare},${serverFirst},${withoutProof}`;
			const clientKey = hmac(salted, "Client Key");
			const signature = hmac(sha256(clientKey), authMessage);
			const proof = Buffer.from(clientKey.map((byte, i) => byte ^ signature[i]));

			this.serverSignature = hmac(hmac(salted, "Server Key"), authMessage);
			this.send(b64(`${withoutProof},p=${proof.toString("base64")}`));
		});
	}

	private verify(serverFinal: string) {
		const attributes = parseAttributes(serverFinal);
		const signature = Buffer.from(attributes.get("v") ?? "", "base64");

		if (
			!this.serverSignature ||
			signature.length !== this.serverSignature.length ||
			!crypto.timingSafeEqual(signature, this.serverSignature)
		) {
			return this.abort(attributes.get("e") ?? "server signature mismatch");
		}

		this.send("+");
	}

	private abort(reason: string) {
		this.stage = 3;
		this.send("*");
		this.fail(reason);
	}
}
