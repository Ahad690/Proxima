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
  options, and reviews evidence. It has **no access to your machine or local files**. If
  its GitHub connector is enabled, it can read the repository you pushed; it still cannot
  run your tests or see uncommitted changes.

```powershell
# First turn: create the ChatGPT thread and record its id.
node tools/orchestrate/supervisor.cjs --provider chatgpt `
  --message-file turn1.txt --new --state .\supervisor-state.json

# Every later turn: resumes the remembered ChatGPT thread.
node tools/orchestrate/supervisor.cjs --provider chatgpt `
  --message-file turn2.txt --state .\supervisor-state.json
```

The default supervisor model is **GPT-6 Pro on the Ultra thinking lane**:
`gpt-6-pro` with `thinking_effort: "ultra"`. Pro is the guaranteed Astra lane;
`gpt-6-2-thinking` can serve Sol on some surfaces. If the account rejects `ultra`, the
engine retries the prepare call with `max` rather than failing the turn. The pair is set
in `models.json`; the engine uses it when the caller does not name a model.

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

> Exit codes: `0` ok, `2` the tool reported an error, `1` transport failure.

Inspect and control the same surface through MCP:

```powershell
# read the active thread, or one specific thread (read-only)
node $S --tool chatgpt_conversation
node $S --tool chatgpt_conversation --arg conversation_id=<uuid>

# loaded providers, active provider, RAM
node $S --tool providers --arg action=status

# free RAM without logging out; the next message reloads the tab
node $S --tool providers --arg action=lean --arg keep=chatgpt
node $S --tool providers --arg action=unload --arg "providers=gemini,claude"
```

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
  "effort": "ultra",
  "autoLatest": false,
  "models": ["gpt-6-pro", "gpt-6-2-thinking", "gpt-5-6-thinking"]
}
```

The chain is tried in order. `gpt-6-pro` is the guaranteed Astra lane and the default.
`gpt-6-2-thinking` is the GPT-6.2 thinking-lane fallback. `gpt-5-6-thinking` is the last
known-good fallback and leaves on 2026-12-23.

This order is the order in `models.json`; it is not re-sorted by family or version. A
runtime "last working" model is appended after the configured candidates. That distinction
matters because `gpt-6-pro` is a different family from the thinking models and a sort would
move it after `gpt-5-6-thinking`.

For `gpt-6-*` models the engine refuses the legacy endpoint. If `/f/conversation/prepare`
is unavailable the turn fails as model-unavailable so the chain can move to a model the
legacy lane can actually serve; an auth/rate-limit/server failure is terminal and is never
turned into a silent downgrade or a DOM send.

Explicit call arguments win over the chain:

```powershell
node $S --provider chatgpt --message-file turn.txt --model gpt-6-pro --effort ultra
node $S --provider chatgpt --message-file turn.txt --model gpt-6-2-thinking --effort max
node $S --provider chatgpt --message-file turn.txt --effort extra_high   # alias for max
node $S --provider chatgpt --message-file turn.txt --no-tag
```

The wire effort values are `min`, `standard`, `extended`, `max`, and `ultra`. The UI
labels are Instant, Light/Standard, Extended, Extra High, and Ultra. `pro` and
`extra_high` are accepted aliases for `max`; `ultra` is the GPT-6 Pro top lane. The
engine logs a warning for an effort it has never observed.

**Do not substitute `gpt-6.2-astra-wm` for `gpt-6-pro`.** The `/backend-api/models`
response lists the `-wm` slugs, but the picker does not send them and the old endpoint
silently downgrades them to the 5.6 instant lane. The engine uses the new
`/backend-api/f/conversation` + `/f/conversation/prepare` flow, which is what makes the
GPT-6 Pro / Astra lane actually serve.

---

## Why it is cheaper

ChatGPT usage is consumed per turn, not by how much work the executor did between turns.
The same checkpoint discipline as Claude applies: plan, mid-phase correction, failure
triage, final review. A forty-tool-call phase should cost a handful of supervisor turns,
not forty.

The executor owns verification. Tests, exit codes, diffs, and logs are collected locally.
The supervisor cannot run them. Send the test output and logs, and — when the project is
on GitHub and the connector is enabled — push the branch/commit and give it the repo URL
and SHA so it can inspect the code directly. A pushed commit plus test output is stronger
than a prose claim or a diff alone.

---

## What the supervisor is good at, and what it is not

Good: writing a precise spec, choosing between options, revising a design when you bring
it evidence. With the GitHub connector, it can also read a pushed repository, commit,
diff, or PR directly instead of relying on a pasted copy.

Not good: running tests, seeing uncommitted local files, or touching your machine. The
GitHub connector is optional, per-account, and only sees what you pushed; if it is off,
the supervisor sees only the message and attachments. If you tell it something worked and
send no evidence, it will believe you. Anchor each cycle to something machine-checkable:

```powershell
npm run test:automation
git diff --stat
node tools/orchestrate/preflight.cjs --provider chatgpt
```

---

## GitHub connector

Of the providers Proxima drives, only ChatGPT can have a GitHub connector. It is optional,
per-account, and must be authorized for the repository. When it is enabled, the supervisor
can read a public or authorized private repository, its branches, commits, diffs, files,
pull requests, and issues.

It still cannot:

- run your tests,
- see uncommitted local changes,
- read local files or secrets,
- access your machine.

A strong handoff has three parts:

1. Commit and push the branch. A draft PR is ideal.
2. Send the repository URL, branch, and commit SHA in the turn.
3. Attach the test output and logs.

If the connector is off, the repo is not on GitHub, or the account has not authorized it,
attach the diff instead. Do not assume a new account or session has the connector until it
has actually read the repository.

---

## Differences from the Claude supervisor

- **GitHub connector.** Only ChatGPT can have one. If enabled, it can read pushed code,
  commits, and PRs; Claude in this setup has no repository access. Neither can run tests.
- **Marker.** `ask_chatgpt` prefixes `[PROXIMA]` to each message by default, just like
  `ask_claude`. Use `--no-tag` or `tag:false` to opt out.
- **Thread resume.** ChatGPT threads are addressed by uuid or
  `https://chatgpt.com/c/<uuid>` and resumed by loading the conversation and chaining
  onto its current leaf. A temporary chat is local-only; the API returns 404 for it, so
  the engine fails instead of silently starting a new thread.
- **Endpoint.** ChatGPT uses `/backend-api/f/conversation` with a conduit token. The
  legacy `/backend-api/conversation` endpoint remains for older models; `gpt-6-*` requests
  refuse it rather than accept a silent downgrade.
- **Pinned empty body.** If a pinned or `new_chat` turn returns an early empty API body,
  the call fails explicitly. It does not fall back to scraping the visible DOM, which may
  be showing a different conversation.
- **Already-initialized mode.** `login --headed` passes an explicit `headless:false` to
  `initProvider` so the window opens immediately. If a provider is already initialized,
  restart Proxima (or unload it) before changing its headless mode.
- **Conversation id on the reply.** `main-v2` returns the ChatGPT conversation id on
  every send, so `ask_chatgpt` appends the same `_conversation_id` marker Claude does.
  The id is read from the engine only when the turn actually went through the API; a DOM
  turn reads the id from the page URL instead of reporting a stale engine id.

---

## Troubleshooting

| Symptom | What to check |
|---|---|
| First turn works but the state file stays empty | The reply had no `_conversation_id` marker. Check the reply tail; confirm the ChatGPT tab is logged in and the turn succeeded. |
| `ChatGPT API error (403)` | The sentinel/conduit token was rejected. Restart Proxima so the current engine is injected, and confirm the ChatGPT tab is logged in. |
| `ChatGPT conversation load failed (404)` | The id is wrong, the thread was deleted, or it was a temporary chat. Start a new thread with `--new`. |
| `--f/conversation unavailable` in the log | The account/deployment rejected the new endpoint. For `gpt-6-*` the engine refuses the legacy downgrade: the chain moves to a model the legacy lane can serve, or the turn fails as model-unavailable. |
| The model is not `gpt-6-pro` | Pass `--model gpt-6-pro` explicitly, or check `models.json` and the provider's model chain. |
| `MCP server exited` | Run `node src/mcp-server-v3.js` by hand to see the error; then `node tools/orchestrate/preflight.cjs --provider chatgpt`. |

---

## Handoff prompt for another agent

Use this in any project. Replace `<PROJECT_PATH>`, `<BRANCH>`, `<TURN_FILE>`, and
`<STATE_FILE>` before sending.

```text
You are continuing work in <PROJECT_PATH> on branch <BRANCH>. Use ChatGPT through
Proxima as the supervisor, not Claude.

Setup:
1. Read this project's README/AGENTS.md and any local docs first.
2. Make sure Proxima is running and the ChatGPT tab is logged in.
3. Run:
   node C:\Users\subha\Documents\PROJECTS\Proxima\tools\orchestrate\preflight.cjs --provider chatgpt
   If the ChatGPT session check fails, stop and ask the human to log in.
4. If RAM is tight:
   node C:\Users\subha\Documents\PROJECTS\Proxima\cli\proxima-providers.cjs lean chatgpt

Orchestration:
- Do the tool work locally. Call the supervisor only at checkpoints: plan approval,
  mid-phase correction, failure triage, and final review. Not once per tool call.
- Keep the state file inside the project, e.g. <STATE_FILE>,
  and do not commit it.
- First turn:
  node C:\Users\subha\Documents\PROJECTS\Proxima\tools\orchestrate\supervisor.cjs --provider chatgpt --message-file <TURN_FILE> --new --state <STATE_FILE>
- Later turns:
  node C:\Users\subha\Documents\PROJECTS\Proxima\tools\orchestrate\supervisor.cjs --provider chatgpt --message-file <TURN_FILE> --state <STATE_FILE> --attach <EVIDENCE>
- The default supervisor model is gpt-6-pro at effort ultra. Override only
  when there is a reason.

Evidence:
- ChatGPT may have a GitHub connector. If the project is on GitHub and the connector
  is authorized for it, push the branch/commit and include the repository URL,
  branch, and commit SHA in the turn so the supervisor can read the code directly.
  Do not assume the connector is enabled.
- The supervisor still cannot run tests. Attach test output, logs, and diffs.
- If the connector is off or the repo is not pushed, attach the diff instead.

Rules:
- Verify locally before asking the supervisor to judge.
- Do not merge unless the human asks.
- If a reply is empty, check the reply tail and the state file; do not silently
  start a new thread.
```

---

## Related

- [`PROXIMA_CLAUDE_ORCHESTRATION.md`](PROXIMA_CLAUDE_ORCHESTRATION.md) — the Claude twin.
- [`ORCHESTRATION_HANDOFF.md`](../ORCHESTRATION_HANDOFF.md) — provider traps and the QA
  video-review loop.
- [`README.md`](../README.md) — installation, MCP tools, and the REST/WebSocket surfaces.
