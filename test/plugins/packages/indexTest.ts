import path from "path";
import log from "../../../server/log";
import {expect, vi} from "vitest";
import TestUtil from "../../util";
import sinon from "ts-sinon";
import Config from "../../../server/config";

type PackagesModule = typeof import("../../../server/plugins/packages").default;

let packages: PackagesModule;

describe("packages", function () {
	let logInfoStub: sinon.SinonStub<string[], void>;

	beforeEach(async function () {
		logInfoStub = sinon.stub(log, "info");

		// Reset modules to get fresh packages state, then re-setup Config
		vi.resetModules();

		// Re-import config and set home so packages can find the fixture
		const freshConfig = (await import("../../../server/config")).default;
		const home = path.join(process.cwd(), "test", "fixtures", ".thelounge");
		freshConfig.setHome(home);

		packages = (await import("../../../server/plugins/packages")).default;
	});

	afterEach(function () {
		logInfoStub.restore();
		vi.restoreAllMocks();
	});

	describe(".getStylesheets", function () {
		it("should contain no stylesheets before packages are loaded", function () {
			expect(packages.getStylesheets()).to.be.empty;
		});

		it("should return the list of registered stylesheets for loaded packages", function () {
			packages.loadPackages();

			expect(packages.getStylesheets()).to.deep.equal(["thelounge-package-foo/style.css"]);
		});
	});

	describe(".getPackage", function () {
		it("should contain no reference to packages before loading them", function () {
			expect(packages.getPackage("thelounge-package-foo")).to.be.undefined;
		});

		it("should return details of a registered package after it was loaded", function () {
			packages.loadPackages();

			expect(packages.getPackage("thelounge-package-foo")).to.have.key("onServerStart");
		});
	});

	describe(".outdated", function () {
		it("should run one check for callers that arrive while it runs", async function () {
			const Utils = (await import("../../../server/command-line/utils")).default;
			let finish!: () => void;
			const run = vi
				.spyOn(Utils, "executeYarnCommand")
				.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(true))));

			const checks = [packages.outdated(0), packages.outdated(0), packages.outdated(0)];
			finish();

			expect(await Promise.all(checks)).to.deep.equal([false, false, false]);
			expect(run).toHaveBeenCalledTimes(1);
		});

		it("should not end the process when yarn cannot be started", async function () {
			const Utils = (await import("../../../server/command-line/utils")).default;
			const exit = vi.spyOn(process, "exit").mockImplementation((() => {
				throw new Error("process.exit called");
			}) as any);
			const errorStub = sinon.stub((await import("../../../server/log")).default, "error");
			const execPath = process.execPath;

			try {
				process.execPath = path.join(process.cwd(), "no-such-node-binary");
				await expect(Utils.executeYarnCommand("outdated")).rejects.toThrow();
				expect(exit).not.toHaveBeenCalled();
			} finally {
				process.execPath = execPath;
				errorStub.restore();
			}
		});
	});

	describe(".loadPackages", function () {
		it("should display report about loading packages", async function () {
			// Need to stub the fresh log instance from the re-imported module
			logInfoStub.restore();

			const freshLog = (await import("../../../server/log")).default;
			let stdout = "";
			logInfoStub = sinon
				.stub(freshLog, "info")
				.callsFake(TestUtil.sanitizeLog((str) => (stdout += str)));
			packages.loadPackages();

			expect(stdout).to.deep.equal(
				"Package thelounge-package-foo vdummy loaded\nThere are packages using the experimental plugin API. Be aware that this API is not yet stable and may change in future The Lounge releases.\n"
			);
		});
	});
});
