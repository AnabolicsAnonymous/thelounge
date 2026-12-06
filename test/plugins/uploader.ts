import fs from "fs";
import os from "os";
import path from "path";
import {spawnSync} from "child_process";
import {expect} from "vitest";

const ASF_HEADER_GUID = [
	0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
];

// Runs in a child process: file-type is loaded with a real dynamic import, which
// the test runner does not provide, and a parser that never returns can be killed.
function typesOf(files: Record<string, Buffer>, before = "") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thelounge-uploader-"));
	const paths = Object.keys(files).map((name) => {
		const filePath = path.join(dir, name);
		fs.writeFileSync(filePath, files[name]);
		return filePath;
	});

	try {
		const script = `
			${before}
			const Uploader = require(${JSON.stringify(path.resolve("server/plugins/uploader.ts"))}).default;
			(async () => {
				const types = [];
				for (const file of process.argv.slice(1)) types.push(await Uploader.getFileType(file));
				process.stdout.write(JSON.stringify(types));
			})();
		`;
		const child = spawnSync(process.execPath, ["--import", "tsx", "-e", script, ...paths], {
			timeout: 20000,
			encoding: "utf8",
		});

		expect(child.signal, "file type detection did not finish").to.equal(null);
		return JSON.parse(child.stdout.slice(child.stdout.lastIndexOf("["))) as string[];
	} finally {
		fs.rmSync(dir, {recursive: true, force: true});
	}
}

describe("Uploader.getFileType", function () {
	it("should not hang on an ASF header with a zero object size, also behind an ID3 tag", function () {
		const asf = Buffer.alloc(5120);
		Buffer.from(ASF_HEADER_GUID).copy(asf);

		const id3Asf = Buffer.alloc(5120);
		// "ID3", version 3, no flags, tag size 0
		Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]).copy(id3Asf);
		Buffer.from(ASF_HEADER_GUID).copy(id3Asf, 10);

		const [asfType, id3AsfType, pngType, wavType, textType] = typesOf({
			asf,
			id3Asf,
			png: fs.readFileSync("client/public/img/logo-grey-bg-120x120px.png"),
			wav: fs.readFileSync("client/audio/pop.wav"),
			text: Buffer.from("hello world"),
		});

		expect(asfType).to.equal("application/octet-stream");
		expect(id3AsfType).to.be.oneOf(["application/octet-stream", "audio/mpeg"]);
		expect(pngType).to.equal("image/png");
		expect(wavType).to.equal("audio/wav");
		expect(textType).to.equal("text/plain");
	});

	it("should load file-type again after a failed load", function () {
		// A module loader hook that makes the first import of file-type fail
		const hook = encodeURIComponent(`
			let failed = false;
			export async function resolve(specifier, context, next) {
				if (specifier === "file-type" && !failed) {
					failed = true;
					throw new Error("file-type is not installed");
				}
				return next(specifier, context);
			}
		`);
		const png = fs.readFileSync("client/public/img/logo-grey-bg-120x120px.png");

		const types = typesOf(
			{first: png, second: png},
			`require("node:module").register("data:text/javascript,${hook}");
			require(${JSON.stringify(path.resolve("server/log.ts"))}).default.warn = () => {};`
		);

		expect(types).to.deep.equal([null, "image/png"]);
	});
});
