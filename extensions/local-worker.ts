/**
 * pi-local-worker: HTTP worker mode for pi.
 *
 * Starts a small HTTP server inside a running pi session so another process
 * (or another AI agent on the LAN) can send prompts and get final answers.
 *
 * Endpoints:
 *   GET  /health            -> { ok, busy, port }
 *   POST /prompt            -> body { "message": "..." } ; blocks until the
 *                              agent settles; returns { "text": "..." }
 *
 * Env:
 *   PI_LOCAL_WORKER_PORT        (default 8900)
 *   PI_LOCAL_WORKER_TOKEN       optional; if set, requires
 *                               "Authorization: Bearer <token>"
 *   PI_LOCAL_WORKER_TIMEOUT_MS  prompt timeout (default 600000 = 10 min)
 *
 * Run:
 *   pi -e /path/to/pi-local-worker --mode rpc --no-session
 *   (or inside tmux: pi -e /path/to/pi-local-worker)
 */

import http from "node:http";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface Pending {
	resolve: (text: string) => void;
	reject: (err: Error) => void;
	texts: string[];
	timer: ReturnType<typeof setTimeout>;
}

const WORKER_FLAG = "__piLocalWorkerStarted";

export default function (pi: ExtensionAPI) {
	const g = globalThis as Record<string, unknown>;
	if (g[WORKER_FLAG]) return; // server already up across /reload
	g[WORKER_FLAG] = true;

	const port = Number(process.env.PI_LOCAL_WORKER_PORT ?? 8900);
	const token = process.env.PI_LOCAL_WORKER_TOKEN ?? "";
	const timeoutMs = Number(process.env.PI_LOCAL_WORKER_TIMEOUT_MS ?? 600_000);

	let busy = false;
	let pending: Pending | null = null;

	const server = http.createServer((req, res) => {
		const send = (status: number, body: unknown) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};

		if (token) {
			const auth = req.headers.authorization ?? "";
			if (auth !== `Bearer ${token}`) {
				send(401, { error: "unauthorized" });
				return;
			}
		}

		if (req.method === "GET" && req.url === "/health") {
			send(200, { ok: true, busy, port });
			return;
		}

		if (req.method === "POST" && req.url === "/prompt") {
			if (busy || pending) {
				send(409, { error: "agent busy" });
				return;
			}
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				let message = "";
				try {
					message = String((JSON.parse(body) as { message?: unknown }).message ?? "");
				} catch {
					send(400, { error: "invalid JSON body; expected {\"message\": \"...\"}" });
					return;
				}
				if (!message.trim()) {
					send(400, { error: "empty message" });
					return;
				}

				const state: Pending = {
					texts: [],
					resolve: () => {},
					reject: () => {},
					timer: setTimeout(() => {
						cleanup(new Error("prompt timed out"));
					}, timeoutMs),
				};
				const promise = new Promise<string>((resolve, reject) => {
					state.resolve = resolve;
					state.reject = reject;
				});
				pending = state;
				busy = true;

				const cleanup = (err?: Error) => {
					if (pending !== state) return;
					pending = null;
					clearTimeout(state.timer);
					if (err) state.reject(err);
					else state.resolve(state.texts.join("\n"));
				};
				(state as Pending & { cleanup?: (err?: Error) => void }).cleanup = cleanup;

				try {
					pi.sendUserMessage(message);
				} catch (err) {
					cleanup(err instanceof Error ? err : new Error(String(err)));
				}

				promise
					.then((text) => send(200, { text }))
					.catch((err: Error) => send(504, { error: err.message }));
			});
			return;
		}

		send(404, { error: "not found" });
	});

	server.on("error", (err) => {
		// Port in use etc. Report loudly on stderr; protocol stdout untouched.
		process.stderr.write(`[pi-local-worker] server error: ${err.message}\n`);
	});

	server.listen(port, "0.0.0.0", () => {
		process.stderr.write(`[pi-local-worker] listening on http://0.0.0.0:${port}${token ? " (token required)" : " (NO TOKEN — anyone on LAN can drive this agent)"}\n`);
	});

	const finish = () => {
		const state = pending as (Pending & { cleanup?: (err?: Error) => void }) | null;
		state?.cleanup?.(new Error("pi shutting down"));
		server.close();
	};

	pi.on("agent_start", () => {
		busy = true;
		if (pending) pending.texts = [];
	});

	pi.on("message_end", (event) => {
		const message = (event as { message?: { role?: string; content?: unknown } }).message;
		if (!message || message.role !== "assistant") return;
		const content = message.content;
		if (!Array.isArray(content)) return;
		for (const block of content) {
			const b = block as { type?: string; text?: string };
			if (b.type === "text" && typeof b.text === "string") {
				pending?.texts.push(b.text);
			}
		}
	});

	pi.on("agent_settled", () => {
		busy = false;
		const state = pending as (Pending & { cleanup?: (err?: Error) => void }) | null;
		state?.cleanup?.();
	});

	pi.on("session_shutdown", () => {
		finish();
		delete g[WORKER_FLAG]; // allow restart after /reload or session switch
	});
}