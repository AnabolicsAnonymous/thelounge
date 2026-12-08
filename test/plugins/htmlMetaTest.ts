import path from "path";
import {spawnSync} from "child_process";
import {expect} from "chai";
import {parseHtmlMeta} from "../../server/plugins/htmlMeta";

describe("parseHtmlMeta", function () {
	it("lets a process that made one preview exit on its own", function () {
		const script = `
			require(${JSON.stringify(path.resolve("server/plugins/htmlMeta.ts"))})
				.parseHtmlMeta(Buffer.from("<title>done</title>"))
				.then((meta) => process.stdout.write(meta.title));
		`;
		const started = Date.now();
		const child = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
			timeout: 20000,
			encoding: "utf8",
		});

		expect(child.signal, "the process did not exit").to.equal(null);
		expect(child.stdout).to.equal("done");
		expect(Date.now() - started).to.be.below(15000);
	});

	it("reads the tags previews use", async function () {
		const meta = await parseHtmlMeta(
			Buffer.from(
				"<title>plain</title><meta property='og:title' content='og'>" +
					"<meta name='description' content='desc'>" +
					"<meta property='og:type' content='video.other'>" +
					"<meta property='og:video' content='https://x.test/v.mp4'>" +
					"<meta property='og:video:type' content='video/mp4'>" +
					"<link rel='image_src' href='/i.png'>"
			)
		);

		expect(meta).to.deep.equal({
			ogType: "video.other",
			video: [{type: "video/mp4", url: "https://x.test/v.mp4"}],
			audio: [],
			title: "og",
			description: "desc",
			image: "/i.png",
		});
	});

	it("does not parse on the calling thread", async function () {
		let ticked = false;
		setImmediate(() => {
			ticked = true;
		});

		// Parsed here, the answer would be ready before the event loop turns
		await parseHtmlMeta(Buffer.from("<title>t</title>"));
		expect(ticked).to.be.true;
	});

	it("gives up on a page that takes too long to parse, and keeps parsing others", async function () {
		// Starts the workers, so the timing below is the parse alone
		await parseHtmlMeta(Buffer.from("<title>warm</title>"));
		const started = Date.now();

		expect(await parseHtmlMeta(Buffer.from("<div>".repeat(60000)))).to.equal(null);
		expect(Date.now() - started).to.be.at.least(1900);

		const meta = await parseHtmlMeta(Buffer.from("<title>after</title>"));
		expect(meta?.title).to.equal("after");
	});

	it("answers a burst of pages, refusing only what does not fit the queue", async function () {
		const page = Buffer.from("<title>t</title><meta name='description' content='d'>");
		const results = await Promise.all(Array.from({length: 150}, () => parseHtmlMeta(page)));
		const parsed = results.filter((meta) => meta?.title === "t").length;

		// at most 4 parse at once and 100 wait; the rest is refused straight away
		expect(parsed).to.be.within(100, 104);
		expect(results.filter((meta) => meta === null)).to.have.lengthOf(150 - parsed);
	});
});
