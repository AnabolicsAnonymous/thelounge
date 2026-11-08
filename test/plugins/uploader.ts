import fs from "fs";
import os from "os";
import path from "path";
import {expect} from "vitest";
import Uploader from "../../server/plugins/uploader";

describe("Uploader.getFileType", function () {
	it("should not hang on an ASF header with a zero object size", async function () {
		const filePath = path.join(os.tmpdir(), `thelounge-asf-${process.pid}.bin`);
		const data = Buffer.alloc(5120);
		Buffer.from([
			0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62,
			0xce, 0x6c,
		]).copy(data);
		fs.writeFileSync(filePath, data);

		try {
			expect(await Uploader.getFileType(filePath)).to.equal("application/vnd.ms-asf");
		} finally {
			fs.unlinkSync(filePath);
		}
	});
});
