import {expect} from "chai";

import ScramSha256 from "../../server/plugins/scram";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

// RFC 7677 section 3 test vector
const NONCE = "rOprNGfwEbeRWgbNEkqO";
const SERVER_FIRST =
	"r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";

function setup(account = "user") {
	const sent: string[] = [];
	const failures: string[] = [];
	const scram = new ScramSha256(
		account,
		"pencil",
		(p) => sent.push(p),
		(r) => failures.push(r),
		NONCE
	);
	return {scram, sent, failures};
}

const until = async (check: () => boolean) => {
	for (let i = 0; i < 200 && !check(); i++) {
		await new Promise((r) => setTimeout(r, 5));
	}
};

describe("SASL SCRAM-SHA-256", function () {
	it("matches the RFC 7677 exchange", async function () {
		const {scram, sent, failures} = setup();

		scram.receive("+");
		expect(unb64(sent[0])).to.equal(`n,,n=user,r=${NONCE}`);

		scram.receive(b64(SERVER_FIRST));
		await until(() => sent.length === 2);
		expect(unb64(sent[1])).to.equal(
			"c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0," +
				"p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ="
		);

		scram.receive(b64("v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4="));
		expect(sent[2]).to.equal("+");
		expect(failures).to.be.empty;
	});

	it("escapes the account name", function () {
		const {scram, sent} = setup("a=b,c");
		scram.receive("+");
		expect(unb64(sent[0])).to.equal(`n,,n=a=3Db=2Cc,r=${NONCE}`);
	});

	it("aborts on a forged server signature", async function () {
		const {scram, sent, failures} = setup();
		scram.receive("+");
		scram.receive(b64(SERVER_FIRST));
		await until(() => sent.length === 2);
		scram.receive(b64("v=AAAA"));
		expect(sent[2]).to.equal("*");
		expect(failures).to.have.lengthOf(1);
	});

	for (const challenge of [
		"r=someoneelse,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
		`r=${NONCE},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096`,
		`r=${NONCE}x,s=,i=4096`,
		`r=${NONCE}x,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=999999999`,
		`r=${NONCE}x,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=abc`,
		"garbage",
	]) {
		it(`aborts on challenge ${challenge.slice(0, 40)}`, function () {
			const {scram, sent, failures} = setup();
			scram.receive("+");
			scram.receive(b64(challenge));
			expect(sent[1]).to.equal("*");
			expect(failures).to.have.lengthOf(1);
		});
	}

	it("refuses an endless chunked reply", function () {
		const {scram, sent} = setup();
		scram.receive("+");

		for (let i = 0; i < 20; i++) {
			scram.receive("A".repeat(400));
		}

		expect(sent[1]).to.equal("*");
	});
});
