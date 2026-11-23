import * as path from "node:path";
import { writeRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";

/** Use the real extension and relay bridge without registering a native host in Chrome. */
export async function writeRelayFixtureExtension(dir: string, port: number, prelude = ""): Promise<void> {
	await writeRelayExtension(dir, VERSION);
	const backgroundPath = path.join(dir, "background.js");
	const background = await Bun.file(backgroundPath).text();
	await Bun.write(
		backgroundPath,
		`chrome.runtime.connectNative = () => {
	const socket = new WebSocket("ws://127.0.0.1:${port}/ext");
	let receive;
	let disconnected;
	socket.addEventListener("open", () => receive({ t: "linked" }));
	socket.addEventListener("message", event => receive({ t: "relay", line: event.data }));
	socket.addEventListener("close", () => disconnected());
	return {
		onMessage: { addListener(listener) { receive = listener; } },
		onDisconnect: { addListener(listener) { disconnected = listener; } },
		postMessage(message) {
			if (message.t === "relay") socket.send(message.line);
			else if (message.t !== "link") throw new Error("Unexpected native message " + message.t);
		},
		disconnect() { socket.close(); },
	};
};
${prelude}
${background}`,
	);
}
