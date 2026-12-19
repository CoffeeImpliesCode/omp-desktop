import { afterEach, describe, expect, it, vi } from "bun:test";
import { adaptDesktopSession } from "../native/desktop-adapter.js";
import { desktopEscapeStops, forgetDesktopEscapeStops } from "../native/desktop.js";
import * as loaderState from "../native/loader-state.js";

class CurrentDesktopSession {
	static abiVersion() {
		return 1;
	}
	drag() {
		return { selection: undefined, focusReturn: undefined };
	}
	click() {}
	capture() {}
	captureRegion() {}
	cancel() {}
	retire() {}
	setRunDeadline() {}
	observe() {}
	listApplications() {}
	openApplication() {}
	menuItems() {}
	menuSelect() {}
	holdKeys() {}
	holdMouse() {}
	acquireControl() {}
	releaseControl() {}
	controlState() {}
	bringToCurrentSpace() {}
	axSelectText() {}
	axFind() {}
	holdDisplayUntilReleased() {}
	releaseDisplayAwake() {}
	control() {}
	listWorkspaces() {}
	windowState() {}
	get escapeStops() {
		return 0;
	}
}

/** A native session class shape whose prototype has exactly `methods`. */
const abi = (...methods: string[]) => ({ prototype: Object.fromEntries(methods.map(name => [name, () => {}])) });

describe("desktop native ABI requirements", () => {
	it("permits current ABI construction without constructing during adaptation", () => {
		let constructions = 0;
		class Compatible extends CurrentDesktopSession {
			constructor() {
				super();
				constructions++;
			}
		}
		const Session = adaptDesktopSession(Compatible);
		expect(constructions).toBe(0);
		new Session();
		expect(constructions).toBe(1);
	});

	it.each([
		undefined,
		() => 0,
		() => 2,
		() => "1",
		() => {
			throw new Error("old");
		},
	])("rejects a method-complete old fork before construction with incompatible ABI %s", abiVersion => {
		let constructions = 0;
		class OldFork extends CurrentDesktopSession {
			constructor() {
				super();
				constructions++;
			}
		}
		Object.defineProperty(OldFork, "abiVersion", { value: abiVersion });
		Object.defineProperty(OldFork.prototype, "drag", {
			value: () => ({ app: "old flat focus return" }),
		});
		// The gate itself must remain safe when the shared entrypoint is imported.
		const Session = adaptDesktopSession(OldFork);
		expect(constructions).toBe(0);
		expect(() => new Session()).toThrow(/^Unsupported: .*desktop ABI/);
		expect(constructions).toBe(0);
	});

	it.each([
		["missing desktop export", undefined, /^Unsupported:/],
		["legacy execute ABI", abi("execute"), /^Unsupported:/],
		["pre-zoom ABI", abi("click", "cancel"), /captureRegion/],
		["uncancellable ABI", abi("click", "captureRegion"), /cancel/],
	])("defers rejection of a %s until desktop use", (_label, NativeSession, message) => {
		// Importing the shared native module must remain safe for non-desktop tools.
		const DesktopSession = adaptDesktopSession(NativeSession);
		expect(() => new DesktopSession({ display: "active" })).toThrow(message);
	});

	it("rejects an addon built before the turn-scoped display hold", () => {
		class StaleDesktopSession extends CurrentDesktopSession {}
		Object.defineProperties(StaleDesktopSession.prototype, {
			holdDisplayUntilReleased: { value: undefined },
			releaseDisplayAwake: { value: undefined },
		});
		const Stale = adaptDesktopSession(StaleDesktopSession);
		expect(() => new Stale({ display: "active" })).toThrow(/holdDisplayUntilReleased, releaseDisplayAwake/);
	});

	it.each(["drag", "control", "listWorkspaces", "windowState", "axFind"])("rejects an addon missing %s", method => {
		class StaleDesktopSession extends CurrentDesktopSession {}
		Object.defineProperty(StaleDesktopSession.prototype, method, { value: undefined });
		const Stale = adaptDesktopSession(StaleDesktopSession);
		expect(() => new Stale({ display: "active" })).toThrow(`missing ${method}`);
	});

	it.each(["captureScoped", "canvasBasis"])("refuses a partial scoped-control upgrade (%s)", method => {
		class PartialScopedSession extends CurrentDesktopSession {}
		Object.defineProperty(PartialScopedSession.prototype, method, { value: () => {} });
		const Session = adaptDesktopSession(PartialScopedSession);
		expect(() => new Session({})).toThrow(/missing featureCapabilities/);
	});

	it("rejects an addon built before the Escape stop count", () => {
		// Every method present, so only the getter decides; without it the worker reads each run as stopped.
		const prototype = (escapeStops: boolean) =>
			new Proxy({}, { get: () => () => {}, has: (_target, key) => escapeStops || key !== "escapeStops" });
		const Current = { prototype: prototype(true), abiVersion: () => 1 };
		expect<unknown>(adaptDesktopSession(Current)).toBe(Current);
		const Stale = adaptDesktopSession({ prototype: prototype(false), abiVersion: () => 1 });
		expect(() => new Stale({ display: "active" })).toThrow(/^Unsupported: .*\(missing escapeStops\)/);
	});

	it("names the loaded addon file, its release and the rebuild when the addon predates the host", () => {
		const addon = {
			path: "/w/packages/natives/native/pi_natives.darwin-arm64.node",
			version: "18.8.7",
			packageVersion: "18.12.1",
			stale: true,
		};
		const Session = adaptDesktopSession(abi("drag", "click", "capture"), addon);
		let message = "";
		try {
			new Session({});
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toStartWith(
			"Unsupported: the desktop native addon is older than this host (missing captureRegion,",
		);
		expect(message).toContain(`Loaded ${addon.path} (@oh-my-pi/pi-natives@18.8.7; this host is @18.12.1)`);
		expect(message).toContain("bun run build:native");
		expect(message).not.toContain("click,");
		const Missing = adaptDesktopSession(undefined, { ...addon, version: null });
		expect(() => new Missing({})).toThrow("(missing DesktopSession). Loaded");
		expect(() => new Missing({})).toThrow("no release stamp");
	});
});

describe("lazy desktop exports", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("report a stale addon's missing Escape exports with the stale-addon stub", () => {
		const missingNativeExport = loaderState.missingNativeExport;
		const stale = {
			path: "/w/packages/natives/native/pi_natives.darwin-arm64.node",
			version: "18.8.7",
			packageVersion: "18.12.1",
			stale: true,
		};
		vi.spyOn(loaderState, "loadNative").mockReturnValue({});
		vi.spyOn(loaderState, "missingNativeExport").mockImplementation(name => missingNativeExport(name, stale));
		for (const [name, call] of [
			["desktopEscapeStops", () => desktopEscapeStops("k")],
			["forgetDesktopEscapeStops", () => forgetDesktopEscapeStops("k")],
		] as const) {
			expect(call).toThrow(`\`${name}\` is missing`);
			expect(call).toThrow("bun run build:native");
		}
	});
});
