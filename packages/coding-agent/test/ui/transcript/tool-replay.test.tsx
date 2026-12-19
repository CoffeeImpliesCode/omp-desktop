/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { onCleanup, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Transcript, type TranscriptBlock } from "../../../src/ui/shell/transcript";
import "../../../src/ui/styles/messages";
import "../../../src/ui/styles/tools";
import "../../../src/ui/tools";
import { defaultPresenter } from "../../../src/ui/tools/default";
import { legacyPresenter } from "../../../src/ui/tools/legacy";
import { AssistantMessageBlock } from "../../../src/ui/transcript/messages/assistant-message";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { COLLECT_DEADLINE_MS, collected } from "../../helpers/gc";
import { assistant } from "../../helpers/t-coding-agen-1";

const dark = staticEnvironment(loadThemeSync("dark"), { now: 0 });
const light = staticEnvironment(loadThemeSync("light"), { now: 0 });
const content = Array.from({ length: 24 }, (_, i) => ({
	type: "text",
	text: `REPLAY_ROW_${i} with enough text to wrap in a narrow terminal.`,
}));

function mount(transcript: Transcript, call: ToolCall) {
	return transcript.append(() => <ToolBlock call={call} />, { spacedBelow: true });
}

describe("transcript replay after clear", () => {
	for (const name of ["unknown_replay_tool", "bash", "eval", "custom_replay_tool"]) {
		it(`rebuilds ${name} rows across widths, fold states and themes`, () => {
			const transcript = new Transcript();
			const call = new ToolCall({
				id: "replay",
				name,
				args: { command: "printf REPLAY_COMMAND" },
				presenter:
					name === "custom_replay_tool"
						? legacyPresenter(
								{
									renderCall: () => ({ render: () => ["REPLAY_COMMAND"] }),
									renderResult: () => ({
										render: (width: number) => content.map(block => block.text.slice(0, width)),
									}),
								},
								defaultPresenter,
							)
						: undefined,
			});
			call.updateResult({ content }, false);
			let block = mount(transcript, call);
			try {
				for (const expanded of [false, true]) {
					call.setExpanded(expanded);
					const capture = () => ({
						wide: paintNode(dark, block.node, 80).rows,
						narrow: paintNode(light, block.node, 43).rows,
						native: describeTree(block.node, dark),
					});
					const original = capture();
					expect(Bun.stripANSI(original.narrow.join("\n"))).toContain("REPLAY_ROW_");
					transcript.clear();
					expect(block.node.disposed).toBe(true);
					block = mount(transcript, call);
					expect(capture()).toEqual(original);
				}
			} finally {
				transcript.clear();
			}
		});
	}

	it("keeps a live task snapshot's retry countdown and native age across a rebuild", () => {
		const transcript = new Transcript();
		let now = 100_000;
		const call = new ToolCall({ id: "task", name: "task", args: {}, now: () => now });
		call.updateResult(
			{
				content: [],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 0,
					progress: [
						{
							index: 0,
							id: "ReplayAgent",
							agent: "task",
							agentSource: "bundled",
							status: "running",
							task: "Synthetic retry assignment",
							recentTools: [],
							recentOutput: [],
							toolCount: 0,
							requests: 0,
							tokens: 0,
							cost: 0,
							durationMs: 0,
							retryState: {
								attempt: 1,
								maxAttempts: 3,
								startedAtMs: 90_000,
								delayMs: 60_000,
								errorMessage: "Synthetic provider retry",
							},
						},
					],
				},
			},
			true,
		);
		try {
			const original = mount(transcript, call);
			const rows = paintNode(dark, original.node, 100).rows;
			const native = describeTree(original.node, dark);
			expect(Bun.stripANSI(rows.join("\n"))).toContain("retrying 1/3");
			expect(JSON.stringify(native)).toContain('"age":10000');
			transcript.clear();
			now += 30_000;
			// The host can replace its render context when attaching a rebuilt view.
			call.setRenderContext({});
			const replayed = mount(transcript, call);
			expect(paintNode(dark, replayed.node, 100).rows).toEqual(rows);
			expect(describeTree(replayed.node, dark)).toEqual(native);
		} finally {
			transcript.clear();
		}
	});

	it("resumes assistant and write streams after remounting their live state", () => {
		const transcript = new Transcript();
		const call = new ToolCall({
			id: "write",
			name: "write",
			args: { path: "src/values.ts", content: "const before = 1;" },
		});
		const message = signal(assistant("Initial reply"));
		const finalized = signal(false);
		const append = () => {
			const reply = transcript.append(() => (
				<AssistantMessageBlock model={{ message, finalized, transient: () => !finalized() }} />
			));
			return [reply, mount(transcript, call)];
		};
		const rows = (blocks: readonly TranscriptBlock[], width: number) =>
			blocks.flatMap(block => paintNode(dark, block.node, width).rows);
		try {
			const first = append();
			const initial = rows(first, 80);
			transcript.clear();
			const replayed = append();
			expect(rows(replayed, 80)).toEqual(initial);

			message.set(assistant("Final reply after rebuild"));
			finalized.set(true);
			call.updateArgs({ path: "src/values.ts", content: "const after = 2;" });
			call.setExecutionStarted();
			call.updateResult(
				{ content: [{ type: "text", text: "Successfully wrote src/values.ts" }], details: {} },
				false,
			);
			const final = rows(replayed, 43);
			const text = Bun.stripANSI(final.join("\n"));
			expect(text).toContain("Final reply after rebuild");
			expect(text).toContain("const after = 2;");
			expect(text).not.toContain("Initial reply");
			expect(text).not.toContain("const before = 1;");
			transcript.clear();
			expect(rows(append(), 43)).toEqual(final);
		} finally {
			transcript.clear();
		}
	});

	it(
		"disposes shown and staged blocks and releases the insertion anchor",
		async () => {
			const transcript = new Transcript();
			const disposed: string[] = [];
			function build(text: string) {
				return transcript.append(
					() => {
						onCleanup(() => disposed.push(text));
						return <text text={text} />;
					},
					{ compact: () => true },
				);
			}
			function clear(): WeakRef<object> {
				const anchor = build("anchor");
				build("compact sibling");
				const [wrapper] = transcript.nativeNodes();
				transcript.setInsertionPoint(anchor);
				transcript.stage();
				build("staged");
				transcript.clear();
				expect(wrapper?.disposed).toBe(true);
				return new WeakRef(anchor);
			}
			const anchor = clear();
			expect(disposed).toEqual(["staged", "anchor", "compact sibling"]);
			expect(await collected(anchor, COLLECT_DEADLINE_MS)).toBe(true);
			expect(transcript.staged).toBe(false);
			expect(transcript.nodes()).toEqual([]);
			expect(transcript.nativeNodes()).toEqual([]);
			transcript.clear();
			expect(transcript.blocks()).toEqual([]);
			const next = build("replacement");
			expect(transcript.blocks()).toEqual([next]);
			transcript.clear();
		},
		COLLECT_DEADLINE_MS + 5_000,
	);

	it("disposes the remaining transcript when one detached block's cleanup throws", () => {
		const transcript = new Transcript();
		const broken = transcript.append(
			() => {
				onCleanup(() => {
					throw new Error("broken cleanup");
				});
				return <text text="broken" />;
			},
			{ spacedBelow: true, compact: () => true },
		);
		const healthy = transcript.append(() => <text text="healthy" />, { compact: () => true });
		const [wrapper] = transcript.nativeNodes();

		transcript.clear();

		expect(broken.node.disposed).toBe(true);
		expect(healthy.node.disposed).toBe(true);
		expect(wrapper?.disposed).toBe(true);
		expect(transcript.blocks()).toEqual([]);
		expect(transcript.nativeNodes()).toEqual([]);
	});
});
