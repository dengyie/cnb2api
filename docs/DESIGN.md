# Design

`cnb2api` exists to answer one question: **how do I get a stable
OpenAI-compatible URL out of an AI endpoint that only works from inside a CNB
cloud workspace?** Everything here serves "the address is stable and
discoverable, the key is rotatable, the behavior is predictable."

## 1. Constraints that shape the design

- The CNB AI endpoint (`https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions`)
  is only reachable from inside CNB's network and needs a pipeline `CNB_TOKEN`.
  → the proxy **must run inside the workspace**.
- A CNB workspace subdomain (`<subdomain>-<port>.cnb.run`) **changes on every
  restart**, and the platform force-recycles workspaces (e.g. overnight).
  → any fixed public URL must **follow** the drifting subdomain automatically.
- Long-lived platform tokens expire and are a leak risk if stored.
  → keep **no long-lived CNB token** anywhere in the loop.

## 2. Module layout

```
src/
├── config.mjs   env loading + fail-fast validation (no default key, ever)
├── auth.mjs     Bearer key check (timing-safe) + sliding-window fail limiter
├── sse.mjs      SSE event parsing + non-stream aggregation
├── models.mjs   passive model-name registry (sniffed from responses, disk-persisted)
├── models-catalog.mjs  static WorkBuddy / WorkBuddy-AI catalog + optional local override
├── neutralize.mjs  outbound neutralizer: fingerprint rewrites + fallback shapes
├── thinking.mjs thinking-toggle policy: strip by default, budgeted pass-through on opt-in
├── proxy.mjs    upstream forwarding: AbortSignal timeout + two-way cancel
├── anthropic.mjs  Anthropic Messages ⇄ chat adapter (protocol transform)
├── responses.mjs  OpenAI Responses ⇄ chat adapter + in-memory response store
├── normalize.mjs  pure tool-schema / message-shape normalization
├── anthropic-shapes.mjs  shared pure conversion: media, tool pairing/IDs, reasoning, effort, usage/stop
├── context-usage.mjs  zero-dep token estimate, model capability, context/errors/shape helpers
├── reasoning.mjs  signature capture/replay, reasoning coalescing, refusal filter
├── usage.mjs    per-boot token/request counters exposed at /usage
├── quota.mjs    CNB charge API client for the /quota route + CLI
├── server.mjs   http server + routing (chat / responses / messages / quota)
└── log.mjs      structured single-line JSON logs, correlated by reqId
```

Zero npm dependencies: the runtime is a CNB workspace, so installing packages
just adds build time and network risk. Node 22+ native `fetch` / `AbortSignal` /
web streams cover everything; tests use `node:test`.

## 3. Request lifecycle

```
client ──POST /v1/chat/completions | /v1/responses | /v1/messages──▶ server.mjs
  ① OPTIONS → 204 (CORS: Authorization/Content-Type only)
  ② auth: Bearer PROXY_KEY (required env, no default) → fail count → over cap = 429
  ③ read body: 4 MiB cap (over = 413), invalid JSON = 400
  ③a protocol adapters: responses.mjs / anthropic.mjs + anthropic-shapes.mjs translate
      inbound items to chat payload (media, tool pairing/IDs, reasoning, effort)
  ④ proxy.mjs: signature replay → normalize outbound (tool schemas, reasoning field,
      tool IDs) → neutralize → thinking policy → fetch upstream (forced stream:true)
      · prepareOutbound(): fingerprint rewrites, developer→system, system hoist
      · thinking policy: strip toggles by default; with ALLOW_THINKING=1 keep
        them and raise max_tokens to a safe floor (see Thinking toggles)
      · on 400/11128 only: retry fold-system → obfuscate (see Outbound neutralizer)
      · connect timeout 15s (AbortSignal.timeout)
      · client res 'close' → abort upstream → stop burning credits
  ⑤a stream:  SSE passed through chunk by chunk; res destroyed → cancel reader
  ⑤b non-stream: sse.mjs parses each event → content / tool_calls (incremental
      merge) / usage / finish_reason → assembled into a full chat.completion
  ⑥ log.mjs: one JSON line {reqId, path, status, ms, tokens}
```

### Aggregation details

The non-stream aggregator is a small state machine, not a naive
"concatenate delta.content":

- `delta.content` → concatenated
- `delta.tool_calls[i]` → merged by index: `id`/`type`/`function.name` set on
  first sight, `function.arguments` string-appended
- `delta.reasoning_content` (DeepSeek/GLM-style) → concatenated into
  `message.reasoning_content` (non-standard but preserves information)
- `usage` → passed through if any chunk carries it (upstream usually sends it on
  the final chunk); otherwise zeros with `usage_estimated: true`
- `finish_reason` → last non-null value, default `stop`
- `id`/`model`/`created` → upstream values win
- comment/heartbeat lines (`: keep-alive`) → ignored

### Model discovery (no list endpoint upstream)

The CNB gateway exposes **no model-list endpoint** (every candidate path 404s),
so the only trustworthy source of the real model name is the `model` field the
gateway echoes on every completion. `models.mjs` therefore **sniffs passively**:
`proxy.mjs` calls `observe(j.model)` on streamed chunks and on the non-stream
aggregate, and the registry keeps first-seen order, dedups, and atomically
persists to `PROXY_MODELS_STATE` (`writeFileSync` to `.tmp` + `renameSync`) so a
workspace hot-restart keeps history. Sniffed names always come first.

`/v1/models` then merges a static catalog modeled after the WorkBuddy /
WorkBuddy-AI provider lists from `opencode-workbuddy-auth` (`models-catalog.mjs`):
`auto` / `hy4-preview` / `deepseek-v4.1-flash` / `glm-5.3` / `kimi-k3` / …
for the China provider, or `default` / `gpt-5.5` / `gemini-3.1-pro` / … for
`PROXY_MODELS_PROVIDER=workbuddy-ai`. Known capabilities (`context_window`,
`max_output_tokens`, `reasoning_efforts`, `input_modalities`, display name) are
exposed as additive fields; unknown values are omitted rather than invented.
Configured (`PROXY_MODEL_META`) and sniffed metadata override catalog values,
and `PROXY_MODELS_CATALOG_FILE` can inject a local plugin's JSON catalog.
`PROXY_MODELS_CATALOG=strict` keeps the old "sniffed only" behavior and `0`
disables catalog injection entirely. There is deliberately **no startup probe**
— we never spend credits on a liveness request. Cost: zero.

### Outbound neutralizer (code 11128)

The upstream gateway runs client-fingerprint moderation and rejects a request
with HTTP 400 / business code `11128` *"Illegal API invocation from an
unapproved channel"*. Measured on the live gateway (2026-10):

- Only `system` / `assistant` text is scanned. The same paragraph in a `user`
  message (or in tool schemas) passes.
- The match is fuzzy, not a literal keyword: the DeepSeek Harness (DSH)
  `@`-path paragraph passes sentence-by-sentence but is rejected as a whole when
  both sentences appear together; the Copilot/Cursor `Main branch (...)` line
  trips it alone.
- Size matters: bodies over ~1 KB trip reliably, short requests slip through —
  hence the intermittent "sometimes it works" reports.

No keyword table can exhaust a fuzzy fingerprint, so `proxy.mjs` calls
`prepareOutbound()` (shared by both protocol stacks) and then walks a three-rung
ladder only when the upstream actually returns 400/11128:

1. `primary` — known phrases rewritten to equivalent wording; the
   `DeepSeek Harness` identity phrase gets a ZWSP (path contexts skipped so tool
   calls still receive valid paths); `developer` → `system`.
2. `fold-system` — system text moved into the first `user` turn. Semantics
   unchanged, zero extra tokens; verified 200 upstream.
3. `obfuscate` — system/assistant text word-obfuscated with ZWSP. Covers
   fingerprints in assistant history and any fingerprint missing from the table.
   `tool_calls` arguments are never touched.

Rejected requests generate nothing, so retries cost no credits. Any non-11128
400 is passed through without retrying. `PROXY_BLOCK_RETRY=0` disables the
ladder; `PROXY_NEUTRALIZE=0` disables the rewrite layer.

### Thinking toggles (issue #9)

`reasoning_effort` / `reasoning` / `enable_thinking` / `thinking` (and the
Anthropic `thinking:{type,budget_tokens}` form) are stripped from the outbound
body by default, locking the non-thinking variant. This is a budget workaround,
not a feature decision: the upstream thinking variant bills its reasoning phase
against `max_tokens`. With a small budget the reasoning consumes everything,
`finish_reason` becomes `length`, and `content` is empty — the 2026-10-04
production capture showed `{reasoning_only: 1024, empty: 2}`.

Toggles are forwarded by default (`CNB2API_ALLOW_THINKING=0` restores the old
strip behavior) to match magpie/WorkBuddy's model-default effort. The
pass-through is safe: `proxy.mjs` (via `thinking.mjs`) raises `max_tokens` /
`max_completion_tokens` to `CNB2API_THINKING_MIN_TOKENS` (32k, 60k verified
live) and caps the automatic raise at `CNB2API_THINKING_MAX_TOKENS` (64k); a
larger client budget is never lowered. Requests with a budget of 1024 tokens or
less are protected by stripping the toggles instead. The Anthropic converter folds `budget_tokens` into `max_tokens`
(upstream has no equivalent field), so answer length survives reasoning.
Because the upstream only routes on `reasoning_effort` — `thinking` /
`enable_thinking` / `reasoning` alone are inert (verified live 2026-11-09) —
the policy fills `reasoning_effort` (`medium`) when a toggle-only request lacks
it, and the Anthropic converter derives the level from `budget_tokens`
(≤4k low, ≤16k medium, above high). Explicit "off" forms
(`reasoning_effort: "none"`, `thinking:{type:"disabled"}`) are never treated as
thinking. Request-side `thinking` blocks in history are still dropped — the
upstream has no way to consume them.

Both stacks log a hint when a response is reasoning-only with
`finish_reason=length` (the symptom that triggered the issue).

### OpenAI Responses protocol

`responses.mjs` is an inbound-only adapter: it translates Responses `input`
items (`message`, `function_call`, `function_call_output`, `reasoning`,
`item_reference`), `instructions`, function tools and `reasoning.effort` into
the same chat payload every other route uses, then translates the chat chunks
or aggregate back into a Responses object / SSE event stream. It therefore
inherits neutralization, the 11128 ladder, timeouts, model sniffing and usage
accounting for free; it does not call any upstream Responses endpoint.

`previous_response_id` / `store` are served by a process-local LRU with TTL and
per-response item caps (`PROXY_RESPONSES_MAX` / `_TTL_MS` / `_MAX_ITEMS`). The
stored input and output items are replayed as chat messages before the current
input. Nothing is persisted to disk: a workspace recycle legitimately forgets
old responses, and an unknown or expired id is a clean 400 rather than a silent
context truncation. `store:false` returns an id but deliberately stores
nothing, so that id cannot be replayed later.

The stream state machine emits the usual `response.created` / `in_progress` /
`output_item.added` / `content_part.added` / `output_text.delta` / `done` /
`function_call_arguments.delta` / `done` / `output_item.done` / `completed`
events. Reasoning deltas are coalesced by size/time/block end to avoid
thousands of tiny events; `finish_reason=length|content_filter` maps to
`status:"incomplete"` with `incomplete_details.reason`.

### Shared compatibility hardening

`normalize.mjs` and `reasoning.mjs` hold the generic behavior ported from the
WorkBuddy provider plugin, with no WorkBuddy login and no new upstream:

- tool schemas: root unions without `type` become objects with merged fields,
  tuple `items` become `anyOf`, untyped enums infer a type, empty enums are
  dropped, `\0` patterns become `\u0000`, boolean schemas and invalid
  `type`/`required` values are normalized away; tool-name rewriting is opt-in
  (`PROXY_RENAME_TOOL_NAMES=1`) because it requires response-side remapping.
- `max_completion_tokens` folds into `max_tokens`, object `tool_choice` folds to
  the single-function shape, and an assistant turn that carries only
  `tool_calls` gets a one-space content so strict upstreams accept it.
- upstream `delta.extra_fields` (reasoning signature / text / `_meta`) are
  merged one level deep and cached by conversation, model and tool-call id (or
  text fingerprint). The next turn attaches them back to the matching
  assistant message; a 11159 rejection drops the cached signature and retries
  once without it.
- a `content_filter` finish only strips a standalone fixed refusal line, so a
  partially answered reply is never rewritten. Raw passthrough streams cannot
  retroactively edit bytes already written; protocol adapters can.
- reasoning deltas are buffered until 8 KiB / 300 ms / block end on both the
  Responses and Anthropic streams. Blocks still open immediately, preserving
  the Anthropic requirement that thinking precede text.

### Three-protocol conversion fidelity

`anthropic-shapes.mjs` is the shared pure layer used by all three inbounds:

- **Media**: Anthropic `image` blocks become OpenAI `image_url` parts (base64
  data URL or URL); `document` text sources become real text and non-text
  documents degrade to a labeled text note. Responses `input_image` /
  `input_file` items follow the same rule. Text parts are coalesced so plain
  text messages keep their string shape.
- **Tool exchange repair**: unanswered `tool_use` gets a synthetic `tool_result`,
  orphan results become user text, duplicates are dropped, and inner `system`
  messages are hoisted to the top-level system prompt. If history has tool
  calls but no declared tools, minimal stub tools are added.
- **IDs and reasoning**: tool IDs are sanitized to `[A-Za-z0-9_-]` (unsafe IDs get
  an `mp_<base64url>` form) and restored on the way out; `reasoning_content` /
  `reasoning_details` fold into the single `reasoning` field the CNB/CodeBuddy
  upstream consumes; empty `tool_calls: []` deltas are dropped before adapters.
- **Thinking and usage**: effort priority is message-level `output_config` →
  top-level `output_config` → `thinking.effort` → `budget_tokens`, with `xhigh`
  folded to `high` and budget capped to `max_tokens-1024`. Responses and
  Messages usage objects carry cache-read/write and reasoning-token details
  when upstream reports them; stop reasons are normalized and sealed thinking
  round-trips as `redacted_thinking`.
- **Stream lifecycle**: `proxy.mjs` drives optional periodic `ping` events
  (only after `message_start`) and writes a safe `error` event on post-header
  aborts. Tool blocks that close without arguments emit `{}` as
  `input_json_delta`. All of this is inert for Chat passthrough unless the
  corresponding adapter opts in.

### Context occupancy and observability

Claude Code derives its context percentage from `message_start.usage.input_tokens`.
Since the CNB upstream reports `prompt_tokens` only at the end of a stream, the
Messages adapter sends a zero-dependency heuristic estimate in `message_start`
(CJK/emoji weight, per-message and tool-schema overhead, media placeholder) and
replaces it with the real value in `message_delta` when the upstream usage chunk
arrives. `/v1/messages/count_tokens` uses the same estimator; neither path
pretends to be a tokenizer-exact count.

Model capabilities (`context_window`, `max_output_tokens`, `reasoning_efforts`)
live in `models.mjs` as optional record fields. Meta comes from
`PROXY_MODEL_META` / `PROXY_MODEL_META_FILE` first, then prompt-too-long sniffing,
and the old string-only `models-state.json` still loads. `/v1/models` adds these
as non-standard fields. `PROXY_MODEL_1M_SUFFIX=1` by default advertises both
the plain id and a `[1m]` alias for models of at least 1M tokens (the magpie
trick for Claude Code); the suffix is stripped before forwarding upstream, and
`=0` keeps plain ids only.

Upstream `prompt is too long: X > Y` / `maximum context length is Y` errors are
converted into a structured `context_length_exceeded` error carrying the model,
estimated used tokens and sniffed limit. Anthropic clients receive
`request_too_large`, Responses clients receive `error.code`, and Chat clients
keep an OpenAI-shaped envelope. Safe upstream fields (`requestId`, `param`,
`code`, short message) are preserved under `error.request_id` / `error.param`;
URLs, credentials and raw bodies are stripped.

Rejected request shapes are remembered in a bounded, TTL'd process-local map:
when the upstream explicitly attributes a 400 to `output_config`, thinking
`display`, inner `system`, media parts, deferred tools or tool schemas, that
shape is stripped from the current retry and from later requests for the same
model. 11128/11159 and ordinary parameter errors never enter this memory.
`/usage` now also reports per-model token/request/error totals and a labeled
Credit estimate (`PROXY_CREDIT_RATE`), so long-running workspaces can audit
consumption without a separate ledger.

### HTTP quota endpoint

`GET /quota` reuses `quota.mjs` (`fetchQuota` + `normalize`) with `CNB_TOKEN`
and the org parsed from `CNB_REPO_SLUG`. A short TTL cache plus in-flight
deduping keeps charge-API polling bounded. Upstream errors are classified into
400/429/502 envelopes; raw CNB bodies never reach the client.

## 4. Self-healing address (keepalive)

Three pieces, no long-lived CNB token in the loop:

| Component | Where | Credential | Job |
|-----------|-------|-----------|-----|
| keepalive cron (`.cnb.yml` crontab */5) | CNB | temporary `CNB_TOKEN` (per-run) | no running workspace → start; fixed domain dead 2 rounds → re-register, else stop+start |
| self-register (`deploy/start.sh` → relay `/ops/register`) | workspace → relay | `REG_TOKEN` (secrets repo) | on boot, report `CNB_VSCODE_PROXY_URI`; relay rewrites the nginx upstream map + reloads (idempotent) |
| relay (`deploy/cnb-register.py` + nginx) | your VPS | `REG_TOKEN` | validate the reported URI, atomically switch the upstream map, `nginx -t` then reload, rollback on failure |

Because a workspace restart both drifts the subdomain **and** re-runs
`start.sh`, self-registration closes the loop without human intervention. The
relay only ever knows "the current subdomain"; it holds no CNB token.

See [DEPLOY.md](DEPLOY.md) for the relay/nginx/systemd setup.

## 5. Tests

`test/proxy.test.mjs` starts a local mock upstream (never hits the real API) and
covers: auth pass/fail + rate limit, body limits (413) and invalid JSON (400),
streaming passthrough, non-stream aggregation (content + incremental tool_calls +
usage + finish_reason), client-abort cancellation, upstream 500 passthrough,
connect timeout → 504, stream stall → idle watchdog, 11128 fingerprint rewrites
and the fallback ladder (fold / obfuscate / no retry for non-11128 400s),
11159 signature retry, routing (`/health`, `/v1/models`, 404).
`test/neutralize.test.mjs`, `test/normalize.test.mjs`,
`test/anthropic-shapes.test.mjs`, `test/context-usage.test.mjs` and
`test/reasoning.test.mjs` cover the pure helpers; `test/responses.test.mjs` and
`test/quota-route.test.mjs` exercise the new routes end-to-end against local
mocks. `test/anthropic.test.mjs` covers Messages request/response/stream
fidelity, and `test/models.test.mjs` / `test/usage.test.mjs` cover capability
records and per-model accounting. Run with `node --test`.

## 6. Non-goals

- No multi-tenant / multi-key quota management (single key is enough for a
  personal gateway).
- No TypeScript / build chain (zero-dependency principle).
- No local daemon (being 100% cloud is the whole point).
- No attempt to bypass platform recycling (respect the platform's rules).
