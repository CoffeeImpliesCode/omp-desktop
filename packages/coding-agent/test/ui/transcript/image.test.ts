import { afterEach, expect, test } from "bun:test";
import {
	createRoot,
	isUiNode,
	nativeRendering,
	setNativeRenderingForTest,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { bindEffects } from "../../../src/config/registry";
import { Settings } from "../../../src/config/settings";
import { cfgTuiMaxInlineImageColumns, cfgTuiMaxInlineImageRows } from "../../../src/modes/settings";
import { Transcript } from "../../../src/ui/shell/transcript";
import "../../../src/ui/styles/tools/block";
import "../../../src/ui/styles/tools/read";
import "../../../src/ui/styles/tools/write";
import "../../../src/ui/styles/transcript/exec-run";
import { readPresenter } from "../../../src/ui/tools/read";
import { writePresenter } from "../../../src/ui/tools/write";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import { followInlineImageLimits, ImageNode } from "../../../src/ui/transcript/messages/image";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../../src/ui/transcript/tool-block";
import { withLargeMetadata } from "../../helpers/jpeg-metadata";

const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const caps: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: false,
	images: "iterm",
	kittyKeyboard: true,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: { w: 10, h: 20 },
	cellAspect: null,
	multiplexer: null,
	textSizing: false,
	tsp: false,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
	glyphs: false,
};

const cleanups: Array<() => void> = [];
let restoreNative: boolean | undefined;
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	if (restoreNative !== undefined) setNativeRenderingForTest(restoreNative);
	restoreNative = undefined;
});

/** Settings bound to the image effects, with inline caps following `viewport`; `caps` overrides the column/row caps. */
function sizingSettings(viewport: () => number, caps: { columns?: number; rows?: number } = {}): Settings {
	const settings = Settings.isolated();
	const release = bindEffects(settings);
	const unfollow = followInlineImageLimits(viewport);
	cleanups.push(() => {
		cfgTuiMaxInlineImageColumns.override(settings, cfgTuiMaxInlineImageColumns.default);
		cfgTuiMaxInlineImageRows.override(settings, cfgTuiMaxInlineImageRows.default);
		unfollow();
		release();
	});
	if (caps.columns !== undefined) cfgTuiMaxInlineImageColumns.override(settings, caps.columns);
	if (caps.rows !== undefined) cfgTuiMaxInlineImageRows.override(settings, caps.rows);
	return settings;
}

/** Builds a node inside a reactive root disposed after the test. */
function mount(build: () => unknown): UiNode {
	return createRoot(dispose => {
		cleanups.push(dispose);
		const node = build();
		if (!isUiNode(node)) throw new Error("expected a UI node");
		return node;
	});
}

function nativeRenderingOn(): void {
	restoreNative = nativeRendering();
	setNativeRenderingForTest(true);
}

async function largeImage() {
	const data = await new Bun.Image(Buffer.from(RED_PNG, "base64")).resize(1200, 600).png().toBase64();
	return { data, mimeType: "image/png" };
}

function readBlock(path: string, result: ToolCallResult): UiNode {
	return mount(() => {
		const call = new ToolCall({ id: "read", name: "read", args: { path }, presenter: readPresenter });
		call.updateResult(result, false);
		return ToolBlock({ call });
	});
}

function paintRows(node: UiNode): () => readonly string[] {
	const capabilities = () => caps;
	const images = new TerminalImages({ capabilities, placeholders: () => false });
	const env = staticEnvironment(currentTheme(), { images: driverImages(images, capabilities) });
	return () => paintNode(env, node, 160).rows;
}

function expectPicture(rows: readonly string[], columns: number, height: number): void {
	expect(rows).toHaveLength(height);
	expect(rows.at(-1)).toContain(`File=inline=1;width=${columns};height=${height}:`);
}

const CAPPED = "File=inline=1;width=40;height=10:";

test("a mounted transcript picture follows both configured caps without remounting", async () => {
	const image = await largeImage();
	const settings = sizingSettings(() => 60);
	const rows = paintRows(mount(() => ImageNode({ image })));
	expectPicture(rows(), 80, 20);

	cfgTuiMaxInlineImageColumns.override(settings, 40);
	cfgTuiMaxInlineImageRows.override(settings, 10);
	expectPicture(rows(), 40, 10);
	cfgTuiMaxInlineImageRows.override(settings, 8);
	expectPicture(rows(), 32, 8);
	cfgTuiMaxInlineImageRows.override(settings, 20);
	expectPicture(rows(), 40, 10);
	cfgTuiMaxInlineImageColumns.override(settings, 0);
	expectPicture(rows(), 80, 20);
});

test("a row cap of zero follows sixty percent of the viewport", async () => {
	const image = await largeImage();
	const viewport = signal(21);
	const settings = sizingSettings(viewport, { rows: 0 });
	const rows = paintRows(mount(() => ImageNode({ image })));
	expectPicture(rows(), 48, 12);
	viewport.set(34);
	expectPicture(rows(), 80, 20);
	cfgTuiMaxInlineImageRows.override(settings, 30);
	expectPicture(rows(), 80, 20);
});

test("a read picture draws once beneath the details card and only while images are on", async () => {
	const image = await largeImage();
	sizingSettings(() => 50, { columns: 40, rows: 10 });
	let call: ToolCall | undefined;
	const rows = paintRows(
		mount(() => {
			call = new ToolCall({ id: "read", name: "read", args: { path: "/tmp/read.png" }, presenter: readPresenter });
			call.updateResult(
				{
					content: [
						{ type: "image", ...image },
						{ type: "text", text: "Picture detail" },
					],
				},
				false,
			);
			return ToolBlock({ call });
		}),
	);
	const drawn = rows();
	const graphics = drawn.findIndex(row => row.includes(CAPPED));
	expect(graphics).toBeGreaterThan(0);
	expect(drawn.slice(0, graphics).join("\n")).toContain("Picture detail");
	expect(drawn.filter(row => row.includes("File=inline=1;"))).toHaveLength(1);

	call?.setShowImages(false);
	const hidden = rows().join("\n");
	expect(hidden).toContain("Picture detail");
	expect(hidden).not.toContain("File=inline=1;");
});

test.each([
	["jpeg", "jpeg"],
	["webp", "webp"],
	["jpeg with its SOF behind large metadata", "jpeg-metadata"],
] as const)("a %s tool result draws inline instead of its placeholder", async (_label, format) => {
	const source = new Bun.Image(Buffer.from(RED_PNG, "base64")).resize(1200, 600);
	const data =
		format === "webp"
			? await source.webp().toBase64()
			: format === "jpeg"
				? await source.jpeg().toBase64()
				: withLargeMetadata(Buffer.from(await source.jpeg().bytes())).toString("base64");
	const mimeType = format === "webp" ? "image/webp" : "image/jpeg";
	sizingSettings(() => 50, { columns: 40, rows: 10 });
	const node = mount(() => {
		const call = new ToolCall({ id: "shot", name: "eval", args: {} });
		call.updateResult({ content: [{ type: "image", data, mimeType }] }, false);
		return ToolBlock({ call });
	});
	const drawn = paintRows(node)().join("\n");
	expect(drawn).toContain(CAPPED);
	expect(drawn).not.toContain("[Image:");
});

test("replays old device-dispatched write images in Kitty and on the native transcript", async () => {
	const jpeg = await new Bun.Image(Buffer.from(RED_PNG, "base64")).resize(17, 11).jpeg().toBase64();
	const call = new ToolCall({
		id: "generate-image",
		name: "write",
		args: { path: "xd://generate_image" },
		presenter: writePresenter,
	});
	call.updateResult(
		{
			content: [{ type: "text", text: "Generated 1 image" }],
			details: {
				xdev: {
					mode: "execute",
					tool: "generate_image",
					inner: { images: [{ data: jpeg, mimeType: "image/jpeg" }] },
				},
			},
		},
		false,
	);
	const transcript = new Transcript();
	const capabilities = (): TerminalCapabilities => ({ ...caps, images: "kitty" });
	const images = new TerminalImages({ capabilities, placeholders: () => false });
	const env = staticEnvironment(currentTheme(), { images: driverImages(images, capabilities) });
	const mount = () => transcript.append(() => ToolBlock({ call }), { spacedBelow: true });
	try {
		const block = mount();
		paintNode(env, block.node, 80);
		await images.whenEncoded();
		const rows = paintNode(env, block.node, 80).rows;
		expect(rows.join("")).toContain("\x1b_Ga=p");
		expect(images.takeSequences("main", rows).uploads).toContain("\x1b_Ga=t");
		const native = describeTree(block.node, env) as { c: { k: string; p: { blob: string } }[] };
		const blob = native.c.find(child => child.k === "image")?.p.blob;
		if (!blob) throw new Error("expected a result image");
		expect(Buffer.from(getBlob(blob)!.bytes).toString("base64")).toBe(jpeg);
		expect(getBlob(blob)?.mime).toBe("image/jpeg");
		transcript.clear();
		expect(getBlob(blob)).toBeUndefined();
		const replayed = mount();
		expect(describeTree(replayed.node, env)).toEqual(native);
		const replayedRows = paintNode(env, replayed.node, 80).rows;
		expect(replayedRows.join("")).toContain("\x1b_Ga=p");
		expect(images.takeSequences("main", replayedRows).uploads).toBe("");
	} finally {
		transcript.clear();
	}
});

test("a bash run paints a capped picture or its placeholder according to the terminal and display setting", async () => {
	const image = await largeImage();
	sizingSettings(() => 50, { columns: 40, rows: 10 });
	const run = new ExecRun({ kind: "bash", source: "print-picture" });
	run.setComplete(0, false, { images: [image] });
	const node = mount(() => ExecRunBlock({ run }));
	const rows = paintRows(node);
	const drawn = rows().join("\n");
	expect(drawn).toContain(CAPPED);
	expect(drawn).not.toContain("[Image:");

	const plain = paintNode(staticEnvironment(currentTheme()), node, 160).rows.join("\n");
	expect(plain).toContain("[Image: [image/png] 1200x600]");
	expect(plain).not.toContain("File=inline=1;");

	run.setComplete(0, false, { images: [image], showImages: false });
	const hidden = rows().join("\n");
	expect(hidden).toContain("[Image: [image/png] 1200x600]");
	expect(hidden).not.toContain("File=inline=1;");
});

test("a native file preview has a height limit but its fallback blob has no max box", () => {
	const settings = sizingSettings(() => 50, { columns: 40, rows: 10 });
	nativeRenderingOn();
	const path = "/tmp/read.png";
	const node = readBlock(path, {
		content: [{ type: "image", mimeType: "image/png", data: RED_PNG }],
		details: { mediaPath: path },
	});
	const env = staticEnvironment(currentTheme());
	const media = (h: string) => ({ c: [expect.objectContaining({ k: "media", p: { max: { h }, path } })] });
	expect(describeTree(node, env)).toMatchObject(media("10lines"));
	cfgTuiMaxInlineImageRows.override(settings, 0);
	expect(describeTree(node, env)).toMatchObject(media("30lines"));

	setNativeRenderingForTest(false);
	const [image] = node.children();
	if (!image) throw new Error("expected a fallback image");
	expect(describeTree(image, env)).toEqual({
		k: "image",
		p: { role: "omp.tool.read.image", alt: expect.any(String), blob: expect.any(String), w: 1, h: 1 },
	});
});

test("a native read puts the capped non-image file preview before its content and footer", () => {
	sizingSettings(() => 50, { rows: 12 });
	nativeRenderingOn();
	const path = "/tmp/report.pdf";
	const node = readBlock(path, {
		content: [{ type: "text", text: "Extracted page" }],
		details: { mediaPath: path, resolvedPath: path },
	});
	expect(node.children().map(child => child.kind)).toEqual(["media", "code", "text"]);
	expect(describeTree(node.children()[0]!, staticEnvironment(currentTheme()))).toEqual({
		k: "media",
		key: "media",
		p: { path, max: { h: "12lines" } },
	});
	setNativeRenderingForTest(false);
	expect(node.children().map(child => child.kind)).toEqual(["code", "text"]);
});
