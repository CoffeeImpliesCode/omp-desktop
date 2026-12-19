import { expect, it } from "bun:test";
import {
	DESKTOP_METHODS,
	ELEMENT_METHODS,
	isReadOnlyComputerCall,
	renderComputerCall,
	WINDOW_METHODS,
} from "@oh-my-pi/pi-coding-agent/tools/computer/call";

type Chain = Parameters<typeof renderComputerCall>[0];
const method = (method: string, ...args: unknown[]): Chain[number] => ({ method, args });
const window = method("window", "42");
const ref = method("ref", "e5");

it.each<[Chain, string]>([
	[[method("windows", { app: "Code" })], 'return await desktop.windows({"app":"Code"});'],
	[[method("clipboard.write", "hi")], 'return await desktop.clipboard.write("hi");'],
	[
		[window, method("click", 10, 20, { button: "right" })],
		'return await (await desktop.window("42")).click(10, 20, {"button":"right"});',
	],
	[[ref, method("setValue", "todo")], 'return await desktop.ref("e5").setValue("todo");'],
	[[window, method("ax")], 'return await desktop.windowAccess("42").ax();'],
	[
		[method("window", 42), method("menu.select", ["File", "Save"])],
		'return await desktop.windowAccess("42").menu.select(["File","Save"]);',
	],
	[[method("window", { title: "Test" }), method("ax")], 'return await (await desktop.window({"title":"Test"})).ax();'],
	[[method("workspaces")], "return await desktop.workspaces();"],
	[[window, method("state")], 'return await (await desktop.window("42")).state();'],
	[[window, method("close")], 'return await (await desktop.window("42")).close();'],
	[
		[window, method("moveTo", { x: 120, y: 64 })],
		'return await (await desktop.window("42")).moveTo({"x":120,"y":64});',
	],
	[
		[window, method("resize", { width: 1280, height: undefined })],
		'return await (await desktop.window("42")).resize({"width":1280});',
	],
	[
		[window, method("moveToWorkspace", { workspaceId: "niri-workspace:3", focus: true })],
		'return await (await desktop.window("42")).moveToWorkspace({"workspaceId":"niri-workspace:3","focus":true});',
	],
	[[method("focusDisplay", { displayId: "DP-2" })], 'return await desktop.focusDisplay({"displayId":"DP-2"});'],
	[
		[method("moveWorkspaceToDisplay", { workspaceId: "niri-workspace:3", displayId: "DP-2" })],
		'return await desktop.moveWorkspaceToDisplay({"workspaceId":"niri-workspace:3","displayId":"DP-2"});',
	],
])("renders chain %j for evaluation", (chain, code) => {
	expect(renderComputerCall(chain)).toBe(code);
});

it.each<[Chain, boolean]>([
	[[method("type", "x")], false],
	[[window, method("focus")], false],
	[[window, method("canvasBasis")], true],
	[[window, method("raise")], false],
	[[window, method("close")], false],
	[[ref, method("bounds")], true],
	[[ref, method("press")], false],
	[[method("display", "active"), method("screenshot")], true],
	[[method("display", "active"), method("holdMouse")], false],
])("classifies chain %j by its terminal helper", (chain, readOnly) => {
	expect(isReadOnlyComputerCall(chain)).toBe(readOnly);
});

it("limits read approval to inspection helpers across the window and desktop allowlists", () => {
	expect(
		Object.keys(WINDOW_METHODS)
			.filter(name => isReadOnlyComputerCall([window, method(name)]))
			.sort(),
	).toEqual([
		"ax",
		"axDelta",
		"canvasBasis",
		"canvases",
		"captureScoped",
		"find",
		"frames",
		"observe",
		"ref",
		"renderCanvas",
		"screenshot",
		"state",
		"viewerScreenshot",
		"zoom",
	]);
	expect(
		Object.keys(DESKTOP_METHODS)
			.filter(name => isReadOnlyComputerCall([method(name)]))
			.sort(),
	).toEqual([
		"apps.list",
		"capabilities",
		"clipboard.read",
		"control.state",
		"display",
		"displays",
		"elementAt",
		"features",
		"focusedElement",
		"focusedWindow",
		"ref",
		"screenshot",
		"systemAudio.backend",
		"window",
		"windows",
		"workspaces",
		"zoom",
	]);
});

it.each<[Chain, string]>([
	[[], "requires a non-empty 'chain'"],
	[[window, method("find", {}), method("press")], "one handle hop at most"],
	[
		[method("launch")],
		`Unknown desktop method "launch". Desktop helpers support: ${Object.keys(DESKTOP_METHODS).join(", ")}.`,
	],
	[[method("close")], 'Unknown desktop method "close"'],
	[[method("raise")], 'Unknown desktop method "raise"'],
	[[method("toString")], 'Unknown desktop method "toString"'],
	[
		[method("windows"), method("click", 1, 2)],
		"Only desktop.window(id)/desktop.display(id)/desktop.ref(ref) results accept a chained call; got desktop.windows().",
	],
	[[method("workspaces"), method("focusWorkspace", { workspaceId: "niri-workspace:3" })], "got desktop.workspaces()"],
	[
		[window, method("setValue", "x")],
		`Unknown window method "setValue". Window handles support: ${Object.keys(WINDOW_METHODS).join(", ")}.`,
	],
	[[method("display", "display-1"), method("canvasBasis")], 'Unknown display method "canvasBasis"'],
	[[method("canvasBasis")], 'Unknown desktop method "canvasBasis"'],
	[[window, method("toString")], 'Unknown window method "toString"'],
	[
		[ref, method("raise")],
		`Unknown element method "raise". Element handles support: ${Object.keys(ELEMENT_METHODS).join(", ")}.`,
	],
	[[ref, method("resize", {})], 'Unknown element method "resize"'],
])("rejects invalid chain %j", (chain, message) => {
	expect(() => renderComputerCall(chain)).toThrow(message);
});

it("rejects an unknown helper instead of assigning it an approval tier", () => {
	expect(() => isReadOnlyComputerCall([method("launch")])).toThrow('Unknown desktop method "launch"');
});
