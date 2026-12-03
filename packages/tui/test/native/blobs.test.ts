import { expect, it } from "bun:test";
import { getBlob, registerBlob, releaseBlob, retainBlob } from "@oh-my-pi/pi-tui/native/blobs";

it("keeps a shared image until its last view and explicit registration release it", () => {
	const bytes = new Uint8Array([19, 4, 1]);
	const handoff = retainBlob(bytes, "image/png");
	const second = retainBlob(bytes, "image/png");
	const id = registerBlob(bytes, "image/png");
	try {
		expect(handoff.id).toBe(id);
		expect(second.id).toBe(id);
		handoff.release();
		handoff.release();
		releaseBlob(id);
		expect(getBlob(id)?.bytes).toBe(bytes);
		second.release();
		expect(getBlob(id)).toBeUndefined();
	} finally {
		handoff.release();
		second.release();
		releaseBlob(id);
	}
});
