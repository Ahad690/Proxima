# Proxima ChatGPT orchestration loop

A self-contained guide to using a ChatGPT subscription as a **supervisor** while a local
coding agent does the tool work. This is the ChatGPT twin of
[`PROXIMA_CLAUDE_ORCHESTRATION.md`](PROXIMA_CLAUDE_ORCHESTRATION.md): the same turn
contract, the same state file, the same attachment handling. The only difference is the
provider flag and the model/effort defaults.

The loop is verified against the code in this repository — mainly
`tools/orchestrate/supervisor.cjs`, `src/mcp-server-v3.js`,
`electron/providers/chatgpt-engine.js`, and `tools/orchestrate/preflight.cjs`.

---

## TL;DR

- **Executor** — the agent with tools. It reads files, edits code, runs tests, deploys,
  and collects evidence. OpenCode, Claude Code, or another tool-using agent can do this.
- **Supervisor** — a long-lived chatgpt.com conversation. It plans, chooses between
  options, and reviews evidence. It has **no access to your machine** and cannot verify
  anything itself.

```powershell
# First turn: create the ChatGPT thread and record its id.
node tools/orchestrate/supervisor.cjs --provider chatgpt `
  --message-file turn1.txt --new --state .\supervisor-state.json

# Every later turn: resumes the remembered ChatGPT thread.
node tools/orchestrate/supervisor.cjs --provider chatgpt `
  --message-file turn2.txt --state .\supervisor-state.json
```

The default supervisor model is **GPT-6.2 on the Extra High thinking lane**:
`gpt-6-2-thinking` with `thinking_effort: "max"`. That is the exact pair the live
chatgpt.com picker sends for "GPT-6.2 / Extra High" (captured 2026-12-06). It is set in
`models.json`; the engine uses it when the caller does not name a model.

---

## Prerequisites

| Requirement | Why | Verify with |
|---|---|---|
| A ChatGPT subscription with chatgpt.com access | The supervisor is a real chatgpt.com conversation | Log in at chatgpt.com in a normal browser first |
| Proxima cloned | The supervisor and MCP server live here | `git rev-parse --show-toplevel` |
| Node.js 18 or newer | Runs the supervisor and the MCP server | `node -v` |
| Dependencies installed | `@modelcontextprotocol/sdk`, `zod`, `ws` | `npm install` in the repo root |
| Proxima running | It owns the logged-in ChatGPT tab | `npm start`, then leave the window running |
| ChatGPT logged in **inside Proxima** | The session is the one Proxima drives | Open the ChatGPT tab in Proxima |
| Preflight passes for ChatGPT | Catches a stale process, a dead socket, a logged-out tab | `node tools/orchestrate/preflight.cjs --provider chatgpt` |

The preflight treats the selected provider's session and engine build as **FAIL** and the
other provider's as **WARN**, so a ChatGPT run is not blocked by a logged-out Claude tab
(and vice versa). The free-memory line is advisory by default; it is a good-to-have
warning, not a strict boundary. If RAM is tight, unload the tabs you are not using:

```powershell
.\proxima-providers.ps1 lean chatgpt
.\proxima-providers.ps1 list
```

---

## One turn

```powershell
S = C:/Users/subha/Documents/PROJECTS/Proxima/tools/orchestrate/supervisor.cjs

# First turn — creates the thread and records its id.
node $S --provider chatgpt --message-file turn1.txt --new --state .\supervisor-state.json

# Every turn after — resumes the remembered thread.
node $S --provider chatgpt --message-file turn2.txt --state .\supervisor-state.json

# With real uploads.
node $S --provider chatgpt --message-file turn3.txt `
  --attach .\report.md --attach .\review.json --state .\supervisor-state.json

# Pin an existing thread by id or URL.
node $S --provider chatgpt --message-file turn4.txt `
  --conversation-id https://chatgpt.com/c/00000000-0000-0000-0000-000000000000 `
  --state .\supervisor-state.json

# Call any other Proxima MCP tool through the same transport.
node $S --tool ask_chatgpt --arg "message=Reply with PONG only." --arg new_chat=true
```

Exit codes: `0` ok, `2` the tool reported an error, `1` transport failure.

### State file

A single state file keeps both supervisors apart:

```json
{
  "providers": {
    "claude": {
      "conversationId": "…",
      "turns": 3,
      "updatedAt": "2026-12-06T12:00:00.000Z"
    },
    "chatgpt": {
      "conversationId": "…",
      "turns": 2,
      "updatedAt": "2026-12-06T12:05:00.000Z"
    }
  },
  "conversationId": "…",
  "turns": 3,
  "updatedAt": "2026-12-06T12:00:00.000Z"
}
```

`providers.chatgpt` is authoritative for ChatGPT. The flat `conversationId`/`turns`
fields are kept in sync for Claude so an existing Claude-only state file keeps working.
The id is learned from the `_conversation_id` marker both tools append to a successful
reply. A failed turn never overwrites the remembered id.

---

## Model and effort

`models.json` ships:

```json
"chatgpt": {
  "effort": "max",
  "autoLatest": false,
  "models": ["gpt-6-2-thinking", "gpt-6-pro", "gpt-5-6-thinking"]
}
```

The chain is tried in order. `gpt-6-2-thinking` is the GPT-6.2 thinking lane and is the
default. `gpt-6-pro` is the picker's "6 Pro" alias. `gpt-5-6-thinking` is the last
known-good fallback and leaves on 2026-12-23.

Explicit call arguments win over the chain:

```powershell
node $S --provider chatgpt --message-file turn.txt --model gpt-6-2-thinking --effort max
node $S --provider chatgpt --message-file turn.txt --effort extra_high   # alias for max
node $S --provider chatgpt --message-file turn.txt --no-tag
```

The wire effort values are `min`, `standard`, `extended`, `max`. The UI labels are
Instant, Light/Standard, Extended, and Extra High. `pro` and `extra_high` are accepted
aliases for `max`; the engine logs a warning for an effort it has never observed.

**Do not substitute `gpt-6.2-astra-wm` for `gpt-6-2-thinking`.** The `/backend-api/models`
response lists both, but the picker sends `gpt-6-2-thinking` and the old endpoint silently
downgrades the `-wm` slugs to the 5.6 instant lane. The engine uses the new
`/backend-api/f/conversation` + `/f/conversation/prepare` flow, which is what makes the
GPT-6.2 lane actually serve.

---

## Why it is cheaper

ChatGPT usage is consumed per turn, not by how much work the executor did between turns.
The same checkpoint discipline as Claude applies: plan, mid-phase correction, failure
triage, final review. A forty-tool-call phase should cost a handful of supervisor turns,
not forty.

The executor owns verification. Tests, exit codes, diffs, and logs are collected locally.
The supervisor only judges the evidence it is handed. Send artifacts, not claims.

---

## What the supervisor is good at, and what it is not

Good: writing a precise spec, choosing between options, revising a design when you bring
it evidence.

Not good: anything requiring verification. It has no tools and no filesystem. If you tell
it something worked, it will believe you. Anchor each cycle to something machine-checkable:

```powershell
npm run test:automation
git diff --stat
node tools/orchestrate/preflight.cjs --provider chatgpt
```

---

## Differences from the Claude supervisor

- **Marker.** `ask_chatgpt` prefixes `[PROXIMA]` to each message by default, just like
  `ask_claude`. Use `--no-tag` or `tag:false` to opt out.
- **Thread resume.** ChatGPT threads are addressed by uuid or
  `https://chatgpt.com/c/<uuid>` and resumed by loading the conversation and chaining
  onto its current leaf. A temporary chat is local-only; the API returns 404 for it, so
  the engine fails instead of silently starting a new thread.
- **Endpoint.** ChatGPT uses `/backend-api/f/conversation` with a conduit token. The
  legacy `/backend-api/conversation` endpoint is kept as a fallback; on that path the
  GPT-6 models may downgrade.
- **Already-initialized mode.** `login --headed` passes an explicit `headless:false` to
  `initProvider` so the window opens immediately. If a provider is already initialized,
  restart Proxima (or unload it) before changing its headless mode.
- **Conversation id on the reply.** `main-v2` returns the ChatGPT conversation id on
  every send, so `ask_chatgpt` appends the same `_conversation_id` marker Claude does.

---

## Troubleshooting

| Symptom | What to check |
|---|---|
| First turn works but the state file stays empty | The reply had no `_conversation_id` marker. Check the reply tail; confirm the ChatGPT tab is logged in and the turn succeeded. |
| `ChatGPT API error (403)` | The sentinel/conduit token was rejected. Restart Proxima so the current engine is injected, and confirm the ChatGPT tab is logged in. |
| `ChatGPT conversation load failed (404)` | The id is wrong, the thread was deleted, or it was a temporary chat. Start a new thread with `--new`. |
| `--f/conversation unavailable` in the log | The account/deployment rejected the new endpoint; the engine fell back to the legacy path. GPT-6 may downgrade; check the reply's model. |
| The model is not `gpt-6-2-thinking` | Pass `--model gpt-6-2-thinking` explicitly, or check `models.json` and the provider's model chain. |
| `MCP server exited` | Run `node src/mcp-server-v3.js` by hand to see the error; then `node tools/orchestrate/preflight.cjs --provider chatgpt`. |

---

## Related

- [`PROXIMA_CLAUDE_ORCHESTRATION.md`](PROXIMA_CLAUDE_ORCHESTRATION.md) — the Claude twin.
- [`ORCHESTRATION_HANDOFF.md`](../ORCHESTRATION_HANDOFF.md) — provider traps and the QA
  video-review loop.
- [`README.md`](../README.md) — installation, MCP tools, and the REST/WebSocket surfaces.
