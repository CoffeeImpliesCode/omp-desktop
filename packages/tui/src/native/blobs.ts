/**
 * Content-addressed blobs (image bytes) shared by both backends.
 *
 * A program puts a content address (the SHA-256 of the bytes) in an `image`
 * node or editor decoration. Both backends read the bytes by that id. Use
 * {@link retainBlob} to keep bytes only while a view owns them.
 *
 * A host that keeps blobs on disk installs {@link BlobFiles} ({@link setBlobFiles}).
 * A terminal that reads images from files (kitty `t=f`) then receives file paths
 * instead of bytes.
 */

/** A registered blob. */
export interface BlobEntry {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

/** Files holding blob bytes, for terminals that read images from disk. */
export interface BlobFiles {
	/**
	 * The canonical path (no symlinks) of a regular file holding exactly `bytes`, whose content
	 * address ({@link blobId}) is `id`: an existing one, or one written now. Null when none can be had.
	 */
	file(id: string, bytes: Uint8Array, mime: string): Promise<string | null>;
}

interface BlobState {
	readonly entry: BlobEntry;
	registered: boolean;
	owners: number;
}

const registry = new Map<string, BlobState>();
let files: BlobFiles | null = null;

/** The content address of `bytes`: their SHA-256, hex. */
export function blobId(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function intern(bytes: Uint8Array, mime: string): { id: string; state: BlobState } {
	const id = blobId(bytes);
	let state = registry.get(id);
	if (!state) {
		state = { entry: { bytes, mime }, registered: false, owners: 0 };
		registry.set(id, state);
	}
	return { id, state };
}

function dropIfUnowned(id: string, state: BlobState): void {
	if (!state.registered && state.owners === 0) registry.delete(id);
}

/** Register bytes until {@link releaseBlob}; use this for assets shared outside any view. */
export function registerBlob(bytes: Uint8Array, mime: string): string {
	const { id, state } = intern(bytes, mime);
	state.registered = true;
	return id;
}

/** Retain bytes while a view uses them; call `release` at disposal or replacement. */
export function retainBlob(bytes: Uint8Array, mime: string): { id: string; release(): void } {
	const { id, state } = intern(bytes, mime);
	state.owners++;
	let released = false;
	return {
		id,
		release() {
			if (released) return;
			released = true;
			state.owners--;
			dropIfUnowned(id, state);
		},
	};
}

/** Install (or with null remove) where blob bytes live as files. */
export function setBlobFiles(next: BlobFiles | null): void {
	files = next;
}

/** The installed {@link BlobFiles}, if any. */
export function blobFiles(): BlobFiles | null {
	return files;
}

/** The bytes registered under `id`, if any. */
export function getBlob(id: string): BlobEntry | undefined {
	return registry.get(id)?.entry;
}

/** Drop a registration; bytes still in use by a view stay available. */
export function releaseBlob(id: string): void {
	const state = registry.get(id);
	if (!state) return;
	state.registered = false;
	dropIfUnowned(id, state);
}
