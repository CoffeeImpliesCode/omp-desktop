/**
 * Content-addressed blobs (image bytes) shared by both backends.
 *
 * A program puts a content address (the SHA-256 of the bytes) in an `image`
 * node or editor decoration. Both backends read the bytes by that id. Use
 * {@link retainBlob} to keep bytes only while a view owns them.
 */

/** A registered blob. */
export interface BlobEntry {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

interface BlobState {
	readonly entry: BlobEntry;
	registered: boolean;
	owners: number;
}

const registry = new Map<string, BlobState>();

function intern(bytes: Uint8Array, mime: string): { id: string; state: BlobState } {
	const id = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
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
