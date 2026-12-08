/**
 * pi-local-worker: HTTP worker mode for pi.
 *
 * Starts a small HTTP server inside a running pi session so another process
 * (or another AI agent on the LAN) can send prompts and get final answers.
 *
 * Endpoints:
 *   GET  /health   -> { ok, busy, port, timeoutMs, model?, thinking? }
 *   POST /prompt   -> body { "message": "...", "model"?: "provider/id",
 *                     "thinking"?: "off|minimal|low|medium|high|xhigh|max" }
 *                     ; blocks until the agent settles; returns { "text": "..." }
 *                     model/thinking are per-prompt overrides, restored after.
 *   POST /abort    -> cancels the running prompt; returns { ok, aborted }
 *   POST /reset    -> fresh session (drops conversation history); returns { ok }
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
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

interface Pending {
	resolve: (text: string) => void;
	reject: (err: Error) => void;
	texts: string[];
	timer: ReturnType<typeof setTimeout>;
	cleanup: (err?: Error) => void;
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
	let ctx: ExtensionContext | null = null;

	pi.on("session_start", async (_event, c) => {
		ctx = c;
	});

	pi.registerCommand("worker-reset", {
		description: "Reset the worker session (drops conversation history)",
		handler: async (_args, c) => {
			await c.newSession();
		},
	});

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
			send(200, {
				ok: true,
				busy,
				port,
				timeoutMs,
				model: ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinking: ctx?.thinkingLevel,
			});
			return;
		}

		if (req.method === "POST" && req.url === "/abort") {
			if (!busy) {
				send(200, { ok: true, aborted: false, note: "nothing running" });
				return;
			}
			try {
				ctx?.abort();
			} catch (err) {
				send(500, { error: err instanceof Error ? err.message : String(err) });
				return;
			}
			send(200, { ok: true, aborted: true });
			return;
		}

		if (req.method === "POST" && req.url === "/reset") {
			if (busy) {
				send(409, { error: "agent busy; abort first" });
				return;
			}
			try {
				// Runs the registered command with a full ExtensionCommandContext
				// (newSession is command-only; deadlock risk in event handlers).
				pi.sendUserMessage("/worker-reset", { expandPromptTemplates: true });
			} catch (err) {
				send(500, { error: err instanceof Error ? err.message : String(err) });
				return;
			}
			send(200, { ok: true, note: "session reset" });
			return;
		}

		if (req.method === "POST" && req.url === "/prompt") {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", async () => {
				// Check AFTER body read: two concurrent requests both pass the
				// early check, but only the first to finish reading gets the slot.
				if (busy || pending) {
					send(409, { error: "agent busy" });
					return;
				}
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

				// Optional per-prompt model/thinking overrides (restored after).
				const parsed = JSON.parse(body) as { model?: unknown; thinking?: unknown };
				const modelSpec = typeof parsed.model === "string" ? parsed.model.trim() : "";
				const thinkingSpec = typeof parsed.thinking === "string" ? parsed.thinking.trim() : "";
				if (thinkingSpec && !THINKING_LEVELS.has(thinkingSpec)) {
					send(400, { error: `invalid thinking level; one of: ${[...THINKING_LEVELS].join(", ")}` });
					return;
				}

				let prevModel: unknown;
				let prevThinking: string | undefined;
				if (modelSpec || thinkingSpec) {
					if (!ctx) {
						send(500, { error: "session context not ready" });
						return;
					}
					prevModel = ctx.model;
					prevThinking = pi.getThinkingLevel();
					if (modelSpec) {
						const slash = modelSpec.indexOf("/");
						if (slash <= 0 || slash === modelSpec.length - 1) {
							send(400, { error: "model must be 'provider/modelId'" });
							return;
						}
						const found = ctx.modelRegistry.find(modelSpec.slice(0, slash), modelSpec.slice(slash + 1));
						if (!found) {
							send(400, { error: `model not found: ${modelSpec}` });
							return;
						}
						const ok = await pi.setModel(found);
						if (!ok) {
							send(400, { error: `no auth configured for model: ${modelSpec}` });
							return;
						}
					}
					if (thinkingSpec) pi.setThinkingLevel(thinkingSpec as Parameters<typeof pi.setThinkingLevel>[0]);
				}

				const restore = async () => {
					if (!ctx) return;
					try {
						if (prevModel && prevModel !== ctx.model) await pi.setModel(prevModel as never);
						if (prevThinking) pi.setThinkingLevel(prevThinking as Parameters<typeof pi.setThinkingLevel>[0]);
					} catch {
						// best-effort restore; worker keeps running
					}
				};

				const state = {
					texts: [],
					resolve: () => {},
					reject: () => {},
					timer: setTimeout(() => {
						state.cleanup(new Error("prompt timed out"));
						ctx?.abort(); // stop the runaway run; free the slot
					}, timeoutMs),
					cleanup: (_err?: Error) => {},
				} as Pending;
				state.cleanup = (err?: Error) => {
					if (pending !== state) return;
					pending = null;
					clearTimeout(state.timer);
					if (err) state.reject(err);
					else state.resolve(state.texts.join("\n"));
				};

				const promise = new Promise<string>((resolve, reject) => {
					state.resolve = resolve;
					state.reject = reject;
				});
				pending = state;
				busy = true; // synchronous, before sendUserMessage — closes the race

				const originalCleanup = state.cleanup;
				state.cleanup = (err?: Error) => {
					originalCleanup(err);
					void restore();
				};

				try {
					pi.sendUserMessage(message);
				} catch (err) {
					state.cleanup(err instanceof Error ? err : new Error(String(err)));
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

	const finish = (err: Error) => {
		pending?.cleanup(err);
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
		pending?.cleanup();
	});

	pi.on("session_shutdown", () => {
		finish(new Error("pi shutting down"));
		delete g[WORKER_FLAG]; // allow restart after /reload or session switch
	});
}