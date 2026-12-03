import { describe, expect, test } from "bun:test";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Transcript } from "../../../src/ui/shell/transcript";
import "../../../src/ui/styles/tools";
import "../../../src/ui/tools";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../../src/ui/transcript/tool-block";

const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });
const path = "/tmp/mod.ts";

function preview(text: string, generation = 1) {
	return { generation, streaming: true, files: [{ path, diff: `-42|old\n+42|${text}`, firstChangedLine: 42 }] };
}

function fixture() {
	const call = new ToolCall({ id: "edit", name: "edit", args: { path } });
	call.setRenderContext({ editMode: "replace" });
	const transcript = new Transcript();
	const mount = () => transcript.append(() => ToolBlock({ call }), { spacedBelow: true });
	let block = mount();
	return {
		call,
		rows: (width = 100) => paintNode(env, block.node, width).rows,
		native: () => describeTree(block.node, env),
		remount: () => {
			transcript.clear();
			block = mount();
		},
		dispose: () => transcript.clear(),
	};
}

describe("transcript edit previews", () => {
	test("new batches replace the preview and empty batches retain it", () => {
		const f = fixture();
		try {
			f.call.updateStreamPreview(preview("FIRST_PREVIEW"));
			const rows = f.rows();
			expect(Bun.stripANSI(rows.join("\n"))).toContain("FIRST_PREVIEW");
			f.remount();
			expect(f.rows()).toEqual(rows);

			f.call.updateStreamPreview({ generation: 2, streaming: true, files: [] });
			expect(f.rows()).toEqual(rows);
			f.call.updateStreamPreview(preview("NEXT_PREVIEW", 3));
			const updated = Bun.stripANSI(f.rows().join("\n"));
			expect(updated).toContain("NEXT_PREVIEW");
			expect(updated).not.toContain("FIRST_PREVIEW");
		} finally {
			f.dispose();
		}
	});

	const finalResults: {
		name: string;
		result: ToolCallResult;
		expected?: string;
		nativeExpected?: string;
		keepsPreview?: boolean;
	}[] = [
		{
			name: "authoritative final diff",
			result: { content: [], details: { diff: "-1|old\n+1|FINAL_ONLY", firstChangedLine: 1 } },
			expected: "FINAL_ONLY",
		},
		{
			name: "authoritative no-op details",
			result: { content: [], details: { diff: "" } },
			expected: "No changes were made",
		},
		{
			name: "success without details",
			result: { content: [{ type: "text", text: "ok" }] },
			expected: "PREVIEW_ONLY",
			keepsPreview: true,
		},
		{
			name: "success with classification-only details",
			result: { content: [], details: { errorKind: "unseen_lines" } },
			nativeExpected: "PREVIEW_ONLY",
			keepsPreview: true,
		},
		...[
			{ name: "failure without details", details: undefined },
			{ name: "failure with classification-only details", details: { diff: "", errorKind: "unseen_lines" } },
			{ name: "failure with authoritative details", details: { diff: "" } },
		].map(({ name, details }) => ({
			name,
			result: { content: [{ type: "text", text: "REFUSED_ONLY" }], details, isError: true },
			expected: "REFUSED_ONLY",
		})),
	];

	for (const { name, result, expected, nativeExpected, keepsPreview } of finalResults) {
		test(`replays ${name} when the card remounts`, () => {
			const f = fixture();
			try {
				f.call.updateStreamPreview({ ...preview("PREVIEW_ONLY"), streaming: false });
				expect(JSON.stringify(f.native())).toContain("PREVIEW_ONLY");
				f.call.updateResult(result, false);
				if (result.isError || result.details != null) f.call.updateStreamPreview(preview("LATE_PREVIEW", 2));
				for (const expanded of [false, true]) {
					f.call.setExpanded(expanded);
					const rows = f.rows();
					const narrow = f.rows(48);
					const native = f.native();
					const text = Bun.stripANSI(rows.join("\n"));
					const wire = JSON.stringify(native);
					if (expected) expect(text).toContain(expected);
					const expectedWire = nativeExpected ?? expected;
					if (expectedWire) expect(wire).toContain(expectedWire);
					if (!keepsPreview) {
						expect(text).not.toContain("PREVIEW_ONLY");
						expect(wire).not.toContain("PREVIEW_ONLY");
					}
					expect(wire).not.toContain("LATE_PREVIEW");
					if (result.isError) expect(native).toMatchObject({ p: { target: `${path}:42` } });
					f.remount();
					expect(f.rows()).toEqual(rows);
					expect(f.rows(48)).toEqual(narrow);
					expect(f.native()).toEqual(native);
					if (result.isError) {
						f.call.updateResult(result, false);
						expect(f.native()).toMatchObject({ p: { target: `${path}:42` } });
					}
				}
			} finally {
				f.dispose();
			}
		});
	}
});
