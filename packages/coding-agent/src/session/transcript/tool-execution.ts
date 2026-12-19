import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { PerFileDiffPreview } from "../../tools/details/edit";

/** Resolves the canonical renderer key while retaining the provider's wire name in message history. */
export function toolRenderName(wireName: string, tool: AgentTool | undefined): string {
	return tool?.name ?? wireName;
}

/** The background job state a tool result reports (`details.async.state`: running, completed, failed, cancelled). */
export function asyncJobState(details: unknown): string | undefined {
	if (!isRecord(details) || !isRecord(details.async)) return undefined;
	return typeof details.async.state === "string" ? details.async.state : undefined;
}

/** Whether a frame is a background job's last one: it completed, failed or was cancelled. */
export function isSettledJobFrame(details: unknown): boolean {
	const state = asyncJobState(details);
	return state === "completed" || state === "failed" || state === "cancelled";
}

/**
 * How a returned call's card follows the background job it started: `always` on every surface,
 * `native` only on Tern, `viewport` on Tern and, on a plain terminal, until the card's first content
 * row enters scrollback (see {@link followsViewportOnly}).
 */
const JOB_CARD_TOOLS: Record<string, "always" | "native" | "viewport"> = {
	task: "always",
	bash: "viewport",
	eval: "native",
};

/**
 * Whether a call that returned with `details.async.state === "running"` keeps its card subscribed
 * to job frames. Shared by the live event path and the rebuild.
 */
export function parksAsBackground(toolName: string, details: unknown, native: boolean): boolean {
	const mode = JOB_CARD_TOOLS[toolName];
	if (mode === undefined || (mode === "native" && !native)) return false;
	return asyncJobState(details) === "running";
}

/**
 * Whether a parked card of `toolName` takes job frames only while none of its content is in plain
 * terminal scrollback. Such a card stays settled (its rows may retire) and draws each frame as a
 * static result, so the rows it leaves in history match what it showed. A rebuild replays history
 * and draws the card from the job's latest frame, following it again while it is in view.
 */
export function followsViewportOnly(toolName: string, native: boolean): boolean {
	return !native && JOB_CARD_TOOLS[toolName] === "viewport";
}

/** A tool result frame as the session reports it. */
export interface ToolResultFrame {
	readonly content: readonly {
		readonly type: string;
		readonly text?: string;
		readonly data?: string;
		readonly mimeType?: string;
	}[];
	readonly details?: unknown;
	readonly isError?: boolean;
}

/** Read a pushed edit preview. Empty batches leave the previous non-empty batch in place. */
export function editPreviewFiles(update: unknown): readonly PerFileDiffPreview[] | undefined {
	if (!isRecord(update) || !Array.isArray(update.files) || update.files.length === 0) return undefined;
	const files: PerFileDiffPreview[] = [];
	for (const file of update.files) {
		if (!isRecord(file) || typeof file.path !== "string") continue;
		files.push({
			path: file.path,
			diff: typeof file.diff === "string" ? file.diff : undefined,
			firstChangedLine: typeof file.firstChangedLine === "number" ? file.firstChangedLine : undefined,
			error: typeof file.error === "string" ? file.error : undefined,
			notice: typeof file.notice === "string" ? file.notice : undefined,
		});
	}
	return files.length > 0 ? files : undefined;
}

/** A refused edit keeps only its first location. A final diff (even empty) replaces the preview. */
export function settleEditPreview(
	files: readonly PerFileDiffPreview[],
	result: ToolResultFrame,
): readonly PerFileDiffPreview[] | undefined {
	if (result.isError === true) {
		const first = files[0];
		if (!first?.firstChangedLine || first.error) return undefined;
		if (files.length === 1 && first.diff === undefined && first.notice === undefined) return files;
		return [{ path: first.path, firstChangedLine: first.firstChangedLine }];
	}
	const details = result.details;
	return details == null || (isRecord(details) && "errorKind" in details) ? files : undefined;
}

/**
 * A job's last frame ({@link isSettledJobFrame}) as its call's result: a completed or failed job is
 * final; a cancelled one keeps the output it got to, unfinished (`partial`).
 */
export function jobFrameResult(frame: ToolResultFrame): {
	result: ToolResultFrame & { isError: boolean };
	partial: boolean;
} {
	const state = asyncJobState(frame.details);
	return state === "cancelled"
		? { result: { ...frame, isError: frame.isError ?? false }, partial: true }
		: { result: { ...frame, isError: state === "failed" }, partial: false };
}

/**
 * Settle a parked card ({@link parksAsBackground}) with its job's last frame ({@link jobFrameResult}),
 * sealing a cancelled job's card.
 */
export function settleWithJobFrame(
	tool: {
		updateResult(result: ToolResultFrame & { isError: boolean }, partial: boolean, toolCallId: string): void;
		seal(): void;
	},
	frame: ToolResultFrame,
	toolCallId: string,
): void {
	const { result, partial } = jobFrameResult(frame);
	tool.updateResult(result, partial, toolCallId);
	if (partial) tool.seal();
}

/**
 * `customType` of the session entry holding the last frame of a job that settled after its call
 * returned. The call's persisted result is the job's "running" start, so this frame is the call's final
 * state: transcripts rebuilt from the session settle its card with it and draw the files it changed.
 * `AgentSession` writes it.
 */
export const JOB_RESULT_CUSTOM_TYPE = "job_result";

/** A {@link JOB_RESULT_CUSTOM_TYPE} entry's data. */
export interface JobResultData {
	toolCallId: string;
	toolName: string;
	/** The job's last frame ({@link isSettledJobFrame}). */
	result: ToolResultFrame;
}

/** `entry`'s data when it holds a job's last frame ({@link JOB_RESULT_CUSTOM_TYPE}). */
export function jobResultOf(entry: {
	readonly type: string;
	readonly customType?: string;
	readonly data?: unknown;
}): JobResultData | undefined {
	if (entry.type !== "custom" || entry.customType !== JOB_RESULT_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { toolCallId, toolName, result } = entry.data;
	if (typeof toolCallId !== "string" || typeof toolName !== "string") return undefined;
	if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
	return {
		toolCallId,
		toolName,
		result: { content: result.content, details: result.details, isError: result.isError === true },
	};
}

/** The last frames of jobs that settled after their calls returned, by call id, as `entries` recorded them. */
export function jobResults(
	entries: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
): Map<string, JobResultData> {
	const recorded = new Map<string, JobResultData>();
	for (const entry of entries) {
		const data = jobResultOf(entry);
		if (data) recorded.set(data.toolCallId, data);
	}
	return recorded;
}

/** The disk file a tool result's image was read from (`read` details `mediaPath`), when it has one. */
export function readMediaPath(details: unknown): string | undefined {
	if (!isRecord(details)) return undefined;
	const mediaPath = details.mediaPath;
	return typeof mediaPath === "string" && mediaPath.length > 0 ? mediaPath : undefined;
}
