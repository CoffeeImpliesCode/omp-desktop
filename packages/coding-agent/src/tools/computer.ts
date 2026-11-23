import { type Type, type } from "@oh-my-pi/omptype";
import type { AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import type { DesktopCapabilities } from "@oh-my-pi/pi-natives";
import { logger, once } from "@oh-my-pi/pi-utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { callSessionTool } from "../eval/js/tool-bridge";
import type { EvalPreludeCell, EvalPreludeContext, HostEvalPreludeDefinition } from "../eval/preludes";
import computerUsePrompt from "../prompts/system/computer-use.md" with { type: "text" };
import { enforceInlineByteCap } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { type ComputerCallStep, isReadOnlyComputerCall, renderComputerCall } from "./computer/call";
import {
	type ComputerScreenshot,
	type ComputerSessionSnapshot,
	modelChoosesTakeover,
	type RunErrorPayload,
	screenStateNotice,
	secureInputNotice,
} from "./computer/protocol";
import {
	type ComputerController,
	ComputerSupervisor,
	computerTurnInFlight,
	registerComputerController,
} from "./computer/supervisor";
import type { ToolSession } from "./index";
import { renderFunctionRun, renderStatusCallChain } from "./run-code";
import { throwIfAborted } from "./tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { clampTimeout } from "./tool-timeouts";

import {
	cfgComputerTakeover,
	cfgComputerDisplay,
	cfgComputerEnabled,
	cfgComputerMaxHeight,
	cfgComputerMaxWidth,
	cfgToolsMaxTimeout,
} from "./settings";

// Image transports that cannot preserve native screenshot detail resize frames
// without returning transformed dimensions. Keep their native coordinate frames
// below the empirically verified threshold so pointer actions match what the
// model sees. Claude paths predate the resolved transport capability and retain
// their established model-family fallback.
const COORDINATE_SAFE_MAX_CAPTURE_WIDTH = 1280;
const COORDINATE_SAFE_MAX_CAPTURE_HEIGHT = 896;

function usesCoordinateSafeImageSizing(model: Model | undefined): boolean {
	if (!model) return false;
	const compat = model.compat;
	return (
		(!!compat && "supportsImageDetailOriginal" in compat && compat.supportsImageDetailOriginal === false) ||
		model.identity.class === "anthropic" ||
		(model.requestModelId !== undefined &&
			classifyModel(model.provider, model.requestModelId, { lenient: true }).class === "anthropic")
	);
}

interface ComputerRunParams {
	action: "run";
	code?: string;
	fn?: string;
	args?: unknown[];
	read_only?: boolean;
	timeout?: number;
}

interface ComputerCallParams {
	action: "call";
	chain: ComputerCallStep[];
	timeout?: number;
}

type ComputerParams = ComputerRunParams | ComputerCallParams | { action: "capabilities" } | { action: "close" };
type ComputerParamsSchema = Type<ComputerParams>;

const getComputerParamsSchema: () => ComputerParamsSchema = once(() =>
	type({
		action: "'run'",
		"code?": type("string").describe(
			"JavaScript executed in the persistent computer session; top-level await allowed; `desktop`, `wait`, `assert` in scope",
		),
		"fn?": type("string").describe("serialized function receiving the computer run scope and positional args"),
		"args?": type("unknown[]").describe("positional function arguments"),
		"read_only?": type("boolean").describe(
			"true = desktop inspection only: screenshots and ax reads allowed, desktop input/mutation blocked",
		),
		"timeout?": type("number").describe("run budget in seconds"),
		"+": "reject",
	})
		.or({
			action: "'call'",
			chain: type({ method: "string", args: "unknown[]" })
				.array()
				.describe("desktop helper invocation with at most one window/element handle hop"),
			"timeout?": type("number").describe("run budget in seconds"),
			"+": "reject",
		})
		.or({ action: "'capabilities'", "+": "reject" })
		.or({ action: "'close'", "+": "reject" }),
);

interface ComputerPreludeDetails {
	code?: string;
	readOnly?: boolean;
	screenshots: ComputerScreenshot[];
	error?: RunErrorPayload;
	value?: unknown;
	backend?: string;
	capturePermission?: string;
	inputPermission?: string;
	axPermission?: string;
}

/** Creates the session-scoped controller used by the computer prelude. */
export type ComputerControllerFactory = (session: ToolSession) => ComputerController;

/** Capability inspection, explicitly read-only runs, and inspection-only direct calls use read approval. */
export function computerApproval(args: unknown): ToolApprovalDecision {
	if (args === null || typeof args !== "object" || Array.isArray(args) || !("action" in args)) return "exec";
	if (args.action === "capabilities") return "read";
	if (args.action === "call") {
		// Malformed chains fall to exec here and fail schema validation at invoke time.
		try {
			return "chain" in args && Array.isArray(args.chain) && isReadOnlyComputerCall(args.chain) ? "read" : "exec";
		} catch {
			return "exec";
		}
	}
	return args.action === "run" && "read_only" in args && args.read_only === true ? "read" : "exec";
}

/**
 * Computer prompts rendered for who decides takeover: the model, under the default `computer.takeover` modes, or
 * omp, under `foreground` and `always`. Each template has those two variants, rendered once.
 */
const modelTakeoverRenders = new Map<string, string>();
const ompTakeoverRenders = new Map<string, string>();

function renderComputerPrompt(template: string, mode: ComputerSessionSnapshot["takeover"]): string {
	const ompTakeover = !modelChoosesTakeover(mode);
	const renders = ompTakeover ? ompTakeoverRenders : modelTakeoverRenders;
	let rendered = renders.get(template);
	if (rendered === undefined) {
		rendered = prompt.render(template, { ompTakeover });
		renders.set(template, rendered);
	}
	return rendered;
}

/** Create the enabled-only computer host prelude for one tool session. */
export function createComputerPrelude(
	session: ToolSession,
	createController: ComputerControllerFactory = currentSession =>
		new ComputerSupervisor(currentSession, undefined, undefined, callSessionTool),
): HostEvalPreludeDefinition {
	const controller = createController(session);
	const unregisterOwner = registerComputerController(session.getEvalKernelOwnerId?.() ?? undefined, controller);
	// Eval-first-use boundary: source/declaration assets stay unloaded until a
	// JavaScript or Python kernel actually asks for its enabled preludes.
	const { computerPreludeAssets } = require("./computer/prelude-definition");
	let closed = false;
	/** The post-input report of a cell that reached the desktop. */
	const settleReport = async (
		cell: EvalPreludeCell,
		output: string,
	): Promise<{ text?: string; images?: ImageContent[] } | undefined> => {
		if (closed || !controller.settle) return undefined;
		try {
			const report = await controller.settle(
				buildComputerSnapshot(session, true, cellIdFor(cell)),
				output,
				cell.signal,
			);
			if (cell.signal.aborted || !report) return undefined;
			// Every computer frame is already the capped capture saved on disk.
			return { text: report.text, images: report.images?.map(image => ({ ...image, detail: "original" })) };
		} catch (error) {
			// Cancellation of the turn needs no report; anything else leaves the
			// model without its post-input observation, so it is told to look.
			if (cell.signal.aborted) return undefined;
			const message = error instanceof Error ? error.message : String(error);
			logger.debug("Computer cell settle failed", { error: message });
			return {
				text: `No post-input report for this cell (${message}); read the windows it touched before continuing.`,
			};
		}
	};
	// Keep cancellation coverage until Eval accepts all prelude reports, not
	// merely until this computer settlement returns.
	const watching = new Set<() => void>();
	const detachers = new WeakMap<EvalPreludeCell, () => void>();
	const watched = new WeakSet<EvalPreludeCell>();
	const watchCell = (cell: EvalPreludeCell): void => {
		const cellId = cellIdFor(cell);
		if (!cellId) return;
		if (cell.signal.aborted) {
			controller.discardCell?.(cellId);
			return;
		}
		const onAbort = (): void => {
			detachCell(cell);
			controller.discardCell?.(cellId);
		};
		const detach = (): void => {
			cell.signal.removeEventListener("abort", onAbort);
			watching.delete(detach);
			detachers.delete(cell);
		};
		cell.signal.addEventListener("abort", onAbort, { once: true });
		watching.add(detach);
		detachers.set(cell, detach);
	};
	const detachCell = (cell: EvalPreludeCell): void => {
		detachers.get(cell)?.();
	};
	const detachAll = (): void => {
		for (const detach of watching) detach();
	};
	// Cells whose code reached the desktop; only these are settled.
	const cells = new WeakSet<EvalPreludeCell>();
	const lifetime: ComputerLifetime = {
		isClosed: () => closed,
		close: async () => {
			if (closed) return;
			closed = true;
			detachAll();
			unregisterOwner();
			unregisterDisposal?.();
			await controller.close();
		},
	};
	const unregisterDisposal = session.registerDisposeCallback?.(() => {
		void lifetime.close();
	});

	return {
		name: "computer",
		// Read when the prompt is built, so a changed computer.takeover re-announces the prelude with the new text.
		get documentation() {
			return renderComputerPrompt(computerPreludeAssets.documentation, cfgComputerTakeover.get(session.settings));
		},
		inlineDocumentation: true,
		javascript: computerPreludeAssets.javascript,
		python: computerPreludeAssets.python,
		exports: ["computer"],
		get guidance() {
			return renderComputerPrompt(computerUsePrompt, cfgComputerTakeover.get(session.settings));
		},
		approval: computerApproval,
		enabled: () => cfgComputerEnabled.get(session.settings) === true,
		invoke: async (parameters, context) => {
			const parsed = getComputerParamsSchema()(parameters);
			if (parsed instanceof type.errors) {
				throw new ToolError(`computer received invalid arguments: ${parsed.summary}`);
			}
			if (context.cell && (parsed.action === "run" || parsed.action === "call")) {
				cells.add(context.cell);
				if (!watched.has(context.cell)) {
					watched.add(context.cell);
					watchCell(context.cell);
				}
			}
			return await invokeComputer(session, controller, parsed, context, lifetime);
		},
		status: describeComputerCall,
		settleCell: async (cell, { output }) => {
			if (!cells.has(cell)) return undefined;
			cells.delete(cell);
			return await settleReport(cell, output);
		},
		finishCell: (cell, { published }) => {
			cells.delete(cell);
			const cellId = cellIdFor(cell);
			if (cellId) {
				if (published) controller.acceptCell?.(cellId);
				else controller.discardCell?.(cellId);
			}
			detachCell(cell);
		},
	};
}

/** Status-tree line for a completed computer call: `desktop.window(3).focus()`, `run(fn)`, `close`. */
function describeComputerCall(parameters: unknown): string | undefined {
	const parsed = getComputerParamsSchema()(parameters);
	if (parsed instanceof type.errors) return undefined;
	switch (parsed.action) {
		case "call":
			// Text `type`, `setValue` and `clipboard.write` enter is their first argument.
			return `desktop.${renderStatusCallChain(parsed.chain, step =>
				step.method === "type" || step.method === "setValue" || step.method === "clipboard.write" ? 0 : undefined,
			)}`;
		case "run":
			return `run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
		case "capabilities":
		case "close":
			return parsed.action;
	}
}

interface ComputerLifetime {
	isClosed(): boolean;
	close(): Promise<void>;
}

/** Opaque identity per eval cell, stable for as long as the prelude lives. */
const cellIdentities = new WeakMap<EvalPreludeCell, string>();
let mintedCells = 0;

/**
 * The worker's identity of an eval cell, shared by that cell's native runs and
 * its settle. Never a native request or run id: those are per call, and two
 * cells overlap on the same worker.
 */
function cellIdFor(cell: EvalPreludeCell | undefined): string | undefined {
	if (!cell) return undefined;
	let id = cellIdentities.get(cell);
	if (id === undefined) cellIdentities.set(cell, (id = `eval-cell-${++mintedCells}`));
	return id;
}

async function invokeComputer(
	session: ToolSession,
	controller: ComputerController,
	params: ComputerParams,
	context: EvalPreludeContext,
	lifetime: ComputerLifetime,
): Promise<AgentToolResult<unknown>> {
	throwIfAborted(context.signal);

	switch (params.action) {
		case "run":
		case "call":
			if (lifetime.isClosed()) throw new ToolError("Computer session is closed");
			return await runComputer(session, controller, params, context);
		case "capabilities": {
			// A disposed session has no controller left to ask; the closed state is the whole answer.
			const capabilities = lifetime.isClosed()
				? undefined
				: await controller.capabilities(buildComputerSnapshot(session, true), context.signal);
			throwIfAborted(context.signal);
			return {
				content: [
					{
						type: "text",
						text: capabilities ? stringifyReturnValue(capabilities) : "Computer capabilities unavailable",
					},
				],
				details: capabilities,
			};
		}
		case "close":
			await controller.reset();
			throwIfAborted(context.signal);
			return { content: [{ type: "text", text: "Closed computer session" }] };
	}
}

const COMPUTER_RUN_SCOPE: readonly string[] = ["desktop", "wait", "assert"];

function resolveComputerRunCode(params: ComputerRunParams | ComputerCallParams): string {
	if (params.action === "call") return renderComputerCall(params.chain);
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	const hasCode = code !== undefined && code.length > 0;
	const hasFunction = fn !== undefined && fn.length > 0;
	if (hasCode === hasFunction) {
		throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	}
	if (hasFunction && fn !== undefined) {
		return renderFunctionRun(fn, COMPUTER_RUN_SCOPE, params.args ?? []);
	}
	if (hasCode && code !== undefined) return code;
	throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
}

/** Freezes the current session settings into the snapshot every worker command carries. */
function buildComputerSnapshot(session: ToolSession, readOnly: boolean, cellId?: string): ComputerSessionSnapshot {
	const coordinateSafe = usesCoordinateSafeImageSizing(session.getActiveModel?.());
	const configuredMaxWidth = cfgComputerMaxWidth.get(session.settings);
	const configuredMaxHeight = cfgComputerMaxHeight.get(session.settings);
	return {
		cwd: session.cwd,
		sessionId: session.getEvalSessionId?.() ?? session.getSessionId?.() ?? "computer",
		agentId: session.getAgentId?.() ?? undefined,
		captureMaxWidth: coordinateSafe
			? Math.min(configuredMaxWidth, COORDINATE_SAFE_MAX_CAPTURE_WIDTH)
			: configuredMaxWidth,
		captureMaxHeight: coordinateSafe
			? Math.min(configuredMaxHeight, COORDINATE_SAFE_MAX_CAPTURE_HEIGHT)
			: configuredMaxHeight,
		display: cfgComputerDisplay.get(session.settings),
		readOnly,
		cellId,
		takeover: cfgComputerTakeover.get(session.settings),
		displayTurn: computerTurnInFlight(session.getEvalKernelOwnerId?.() ?? undefined),
	};
}

async function runComputer(
	session: ToolSession,
	controller: ComputerController,
	params: ComputerRunParams | ComputerCallParams,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	const signal = context.signal;
	const code = resolveComputerRunCode(params);
	const readOnly = params.action === "call" ? isReadOnlyComputerCall(params.chain) : params.read_only === true;
	const timeoutSeconds = clampTimeout("computer", params.timeout, cfgToolsMaxTimeout.get(session.settings));
	const snapshot = buildComputerSnapshot(session, readOnly, cellIdFor(context.cell));
	const run = await controller.run(code, timeoutSeconds * 1000, snapshot, signal, context.context);
	throwIfAborted(signal);

	const details: ComputerPreludeDetails = {
		code,
		readOnly: snapshot.readOnly,
		screenshots: run.screenshots,
		error: run.error,
	};
	if (run.returnValue !== undefined) details.value = run.returnValue;
	populateCapabilityDetails(details, run.capabilities);

	const text = run.displays
		.filter((content): content is { type: "text"; text: string } => content.type === "text")
		.map(content => content.text)
		.join("\n");
	const cappedText = await enforceInlineByteCap(text, {
		saveArtifact: full => saveComputerOutputArtifact(session, full),
	});
	const content: AgentToolResult<ComputerPreludeDetails>["content"] = [];
	const notice = screenStateNotice(run.capabilities);
	if (notice) content.push({ type: "text", text: notice });
	const secure = secureInputNotice(run.capabilities);
	if (secure) content.push({ type: "text", text: secure });
	if (cappedText) content.push({ type: "text", text: cappedText });
	for (const image of run.displays) {
		if (image.type === "image") content.push({ ...image, detail: "original" });
	}
	if (run.error) content.push({ type: "text", text: `${run.error.name}: ${run.error.message}` });
	return { content, details, ...(run.error ? { isError: true } : {}) };
}

function stringifyReturnValue(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

function populateCapabilityDetails(
	details: ComputerPreludeDetails,
	capabilities: DesktopCapabilities | undefined,
): void {
	if (!capabilities) return;
	details.backend = capabilities.backend;
	details.capturePermission = capabilities.capturePermission;
	details.inputPermission = capabilities.inputPermission;
	details.axPermission = capabilities.axPermission;
}

/** Persist over-cap computer run output as a session artifact; mirrors the browser run save path. */
async function saveComputerOutputArtifact(session: ToolSession, fullText: string): Promise<string | undefined> {
	try {
		const alloc = await session.allocateOutputArtifact?.();
		if (!alloc?.path || !alloc.id) return undefined;
		await Bun.write(alloc.path, fullText);
		return alloc.id;
	} catch {
		return undefined;
	}
}
