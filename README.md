# pi-local-worker

HTTP worker mode for [pi](https://github.com/earendil-works/pi): control a running pi agent from another process or AI agent on your LAN — no SSH, no tmux scraping.

A pi extension that starts a tiny HTTP server inside the session. POST a prompt, get the final answer back as JSON.

## Sibling project

This repo is the **server side** of a hand-in-hand pair:

- [pi-local-worker](https://github.com/kitcChu/pi-local-worker) (here) — HTTP server inside a pi session
- [dsh-pi-worker](https://github.com/kitcChu/dsh-pi-worker) — DSH/DeepSeek-harness client plugin that registers `pi_worker_status`, `pi_worker_prompt`, `pi_worker_abort`, `pi_worker_reset` tools against this server

They were developed together and versioned in lockstep (both at v0.3.0). The client repo's `HANDOFF.md`-style docs and smoke test exercise this server's exact API contract.

## Install

```bash
pi install git:github.com/kitcChu/pi-local-worker
# or local:
pi install /path/to/pi-local-worker
# or one-shot:
pi -e /path/to/pi-local-worker
```

## Run

Keep pi alive as a worker (RPC mode stays resident; or run in tmux):

```bash
PI_LOCAL_WORKER_TOKEN=yourtoken pi --mode rpc --no-session \
  -e pi-local-worker --provider <provider> --model <model>
```

## API

| Endpoint | Body | Response |
|---|---|---|
| `GET /health` | — | `{ ok, busy, port }` |
| `POST /prompt` | `{ "message": "...", "model"?: "provider/id", "thinking"?: "off\|minimal\|low\|medium\|high\|xhigh\|max" }` | `{ "text": "final answer" }` |

`model`/`thinking` are per-prompt overrides: applied before the run, restored after it settles. Unknown model or invalid thinking level → `400`. `GET /health` reports the current `model` and `thinking`.

`/prompt` blocks until the agent fully settles (including retries/compaction/follow-ups). Returns `409` while busy, `504` on timeout.

## Env

| Var | Default | Meaning |
|---|---|---|
| `PI_LOCAL_WORKER_PORT` | `8900` | Listen port (binds `0.0.0.0`) |
| `PI_LOCAL_WORKER_TOKEN` | — | If set, requires `Authorization: Bearer <token>`; if unset, **anyone on the LAN can drive the agent** |
| `PI_LOCAL_WORKER_TIMEOUT_MS` | `600000` | Per-prompt timeout; on expiry the run is aborted |

## v0.2.0 endpoints

| Endpoint | Body | Response |
|---|---|---|
| `POST /abort` | — | `{ ok, aborted }` — cancels running prompt |
| `POST /reset` | — | `{ ok }` — fresh session, drops history; `409` if busy |

## Security

The agent has shell/file tools. Anyone who can reach the port gets them. Set a token and/or bind behind a firewall. LAN-only, no auth by default is intentional-but-dangerous: the startup banner warns on stderr.

## Example (from another agent)

```bash
curl -X POST http://192.168.x.x:8900/prompt \
  -H 'Authorization: Bearer yourtoken' \
  -H 'Content-Type: application/json' \
  -d '{"message":"fix the failing tests in this repo"}'
```