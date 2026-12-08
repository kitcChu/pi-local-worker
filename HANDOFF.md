# HANDOFF: pi-local-worker — development task for deepseek-harness

## Goal
Build the **client side** of a LAN bridge: deepseek-harness (you) controls a
running `pi` coding agent over HTTP. The server side already exists and is
running. Your job: integrate with it (or build a richer protocol layer on top).

## What already exists (server side, DONE)
- Repo: https://github.com/kitcChu/pi-local-worker (public, MIT)
- A pi extension that runs an HTTP server inside a live pi session.
- Currently running on this machine:
  - tmux session: `pi-worker`
  - URL: `http://<your-lan-ip>:8900` (this box's LAN IP; verify with `ip -4 addr`)
  - Auth token: read `/home/kit/pi-local-worker/.worker-token` (single line)
  - Provider: `headroom` (local router model), session: stateless per run but
    conversation history accumulates within the process.

## API contract

### GET /health
No body. Response:
```json
{ "ok": true, "busy": false, "port": 8900 }
```
`busy: true` means a prompt is currently executing.

### POST /prompt
Headers: `Authorization: Bearer <token>`, `Content-Type: application/json`
Body: `{ "message": "<prompt text>" }`

Behavior:
- **Blocks** until the pi agent fully settles (retries, compaction,
  follow-ups included). Then returns:
  ```json
  { "text": "<final assistant text>" }
  ```
- `409 {"error":"agent busy"}` — another prompt is running. Retry later or
  poll `/health`.
- `504 {"error":"prompt timed out"}` — exceeded 10 min (server-side default).
- `401` — bad/missing token.
- `400` — malformed body or empty message.

### Semantics you must respect
1. One prompt at a time. The server serializes; you get 409 if you overlap.
2. The pi agent has **real shell/file tools**. Prompts like "fix the tests"
   actually execute. Treat the worker as a remote dev machine.
3. Conversation context persists across prompts within the process lifetime.
   "another" after a counting task = "count again". Start fresh by restarting
   the worker (tmux) if you need a clean session.
4. Response is the **final** text only. No streaming. If you need streaming,
   that is a feature request for the server side (SSE endpoint).

## Example (Python)
```python
import requests

BASE = "http://<your-lan-ip>:8900"
TOKEN = open("/home/kit/pi-local-worker/.worker-token").read().strip()
H = {"Authorization": f"Bearer {TOKEN}"}

def ask(prompt: str, timeout: int = 600) -> str:
    r = requests.post(f"{BASE}/prompt", headers=H,
                      json={"message": prompt}, timeout=timeout)
    if r.status_code == 409:
        raise RuntimeError("pi busy; retry after polling /health")
    r.raise_for_status()
    return r.json()["text"]

print(ask("Reply with exactly: WORKER_OK"))
```

## Example (curl)
```bash
TOKEN=$(cat /home/kit/pi-local-worker/.worker-token)
curl -X POST http://<your-lan-ip>:8900/prompt \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"message":"list the files in ~/projects and summarize each"}'
```

## Operating the worker (this machine)
```bash
tmux attach -t pi-worker          # watch it live
# restart with clean session:
tmux kill-session -t pi-worker
tmux new-session -d -s pi-worker \
  "PI_LOCAL_WORKER_TOKEN=$(cat /home/kit/pi-local-worker/.worker-token) \
   pi --mode rpc --no-session -e /home/kit/pi-local-worker \
   --provider headroom --model router"
```

## Possible next tasks (server side, if you want them)
- `GET /events` SSE stream of agent events (tool calls, progress)
- `POST /abort` to cancel a running prompt
- Multi-session routing (separate pi sessions per task)
- Request queue instead of 409

## Security notes
- Port binds `0.0.0.0`. Token is mandatory in production; without it anyone
  on the LAN gets a shell.
- Token file `.worker-token` is gitignored-by-convention; never commit it.