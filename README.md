<!-- markdownlint-disable-file MD033 MD045 -->
<div align="center">

# CNB2API

**Production-Ready Dual-Protocol Gateway Bridging CNB Cloud Models into OpenAI & Anthropic Claude APIs**

[![License](https://img.shields.io/badge/license-MIT-green.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![OpenAI](https://img.shields.io/badge/Protocol-OpenAI-412991.svg?style=flat-square&logo=openai&logoColor=white)](https://platform.openai.com/)
[![OpenAI Responses](https://img.shields.io/badge/Protocol-OpenAI%20Responses-412991.svg?style=flat-square)](https://platform.openai.com/docs/api-reference/responses)
[![Anthropic](https://img.shields.io/badge/Protocol-Anthropic%20Claude-D97706.svg?style=flat-square&logo=anthropic&logoColor=white)](https://docs.anthropic.com/)
[![Tests](https://img.shields.io/badge/tests-169%20passed-brightgreen.svg?style=flat-square)]()

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Core Features](#core-features) · [Architecture](#system-architecture) · [Quick Start](#quick-start) · [Claude Code Integration](#claude-code-integration) · [Quota Dashboard](#terminal-quota-dashboard)

<br>

<p align="center">
  <b>Terminates network isolation barriers and ephemeral token expiration for CNB cloud workspace models.</b><br>
  Converts intranet-locked DeepSeek completion streams into production-grade OpenAI and Anthropic Claude APIs with zero runtime npm dependencies.<br>
  Features native Claude Code direct connection with anti-block rewrites, automated dual-watchdog self-healing with dynamic subdomain registration, and real-time ANSI quota dashboards.
</p>

</div>

---

## Motivation & Architecture Comparison

CNB provides verified organizations with 500 to 1,166 AI Credits and 1,600 compute core-hours monthly for free. Combined with upstream prompt caching discounts, organizations can unlock up to 200 million free DeepSeek tokens per month. However, the completion endpoint is locked inside isolated workspace networks using ephemeral tokens, and containers are recycled daily:

| Evaluation Dimension | CNB2API Gateway | Community Web Scrapers | Direct Public Cloud Access |
| :--- | :--- | :--- | :--- |
| **Monthly Free Capacity** | Up to ~200M DeepSeek tokens (1,166 credits + 30x prompt cache) | Unstable, prone to immediate rate-limiting | 0 (Blocked by network isolation policy) |
| **Network Reachability** | Intranet proxy + dynamic relay for stable public egress | Requires headless browser and residential proxies | Blocked by network policy (HTTP 403) |
| **Authentication Flow** | Ephemeral `CNB_TOKEN` minted via pipeline (zero static secret leakage) | Scraping session cookies and frontend tokens | Personal access tokens rejected (pipeline-only) |
| **Dual Protocols** | Full OpenAI (`/v1/chat/completions`) + Anthropic (`/v1/messages`) | Partial text-only OpenAI imitation | None |
| **Claude Code Direct** | Native direct connection with 11128 billing header neutralizer | Unsupported (no tool-calling, immediate block) | Unsupported |
| **Tool Calling / Functions** | Full pass-through (incremental streaming JSON delta assembly) | Unsupported | None |
| **Runtime Dependencies** | True Zero Dependencies (Node.js 22+ native primitives, instant boot) | Heavy dependencies (Chromium, Puppeteer, Python) | None |
| **High Availability** | v5.2 Dual-watchdog self-healing (internal cron + external watchdog) | Single point of failure on DOM changes | None |
| **Telemetry & Quota** | Built-in CLI dashboard (`cnb2api-quota`) + `/usage` endpoint | Black-box without consumption tracking | Buried deep inside web console |

---

## Core Features

| Module | Feature Highlight | Technical Implementation & Advantage |
| :--- | :--- | :--- |
| **Three-Protocol Engine** | OpenAI Chat + OpenAI Responses + Anthropic Claude | Maps `/v1/chat/completions`, `/v1/responses` and `/v1/messages` onto the same CNB upstream, with streaming, tool calls, reasoning items and usage tracking. |
| **Responses Sessions** | `previous_response_id` / `store` without an upstream session API | Process-local LRU + TTL replays stored input/output items as chat messages; `store:false` and unknown ids fail cleanly instead of silently truncating context. |
| **Compatibility Hardening** | Tool schemas, reasoning signatures and refusal filtering | Normalizes unusual tool schemas / tool choices, replays signed reasoning blocks with a 11159 retry, coalesces reasoning deltas and drops standalone `content_filter` refusals. |
| **Three-Protocol Fidelity** | Media, tool exchange and reasoning across Chat / Responses / Messages | Forwards real images and text documents, repairs tool-call pairing and IDs, normalizes `reasoning` fields, maps effort/budget, and enriches usage / stop reasons with periodic stream pings. |
| **Context Awareness** | Correct context-occupancy display | `message_start` carries a zero-dependency token estimate, `message_delta` backfills real upstream usage, `/v1/models` exposes context/output limits, and prompt-too-long errors become structured `context_length_exceeded` responses. |
| **Operational Observability** | Per-model usage and actionable errors | `/usage` reports per-model tokens/requests plus a labeled Credit estimate; upstream `requestId`/`param` survive sanitization; rejected request shapes are remembered and stripped on later requests. |
| **Outbound Neutralizer** | 3-layer anti-blocking defense | Rewrites client billing headers/prompts, normalizes `developer` to `system`, and implements an automated fallback ladder on HTTP 400/11128 rejections. |
| **Zero-Dependency Core** | Minimal attack surface & instant cold start | Built strictly with Node.js 22+ built-in primitives (`fetch`, `ReadableStream`, `crypto.timingSafeEqual`), requiring no `npm install`. |
| **v5.2 HA Self-Healing** | Zero static credentials & auto-registration | Workspace boots with ephemeral `CNB_TOKEN`, POSTs its new subdomain to `/ops/register`, and auto-reloads Nginx upstream configurations in ~2m 13s. |
| **Dormancy Watchdog** | Anti-idle cron fail-safe | External probe detects pipeline dormancy caused by inactive repositories and issues automated OpenAPI startup triggers. |
| **Streaming Tool Calls** | Faithful incremental function calling | Reassembles streaming `input_json_delta` chunks and aggregates non-streaming `tool_calls` structures transparently. |
| **Dynamic Model Discovery** | Sniffed names + WorkBuddy static catalog | Sniffs the actual upstream model from completion responses (first in `/v1/models`) and fills the list from a WorkBuddy / WorkBuddy-AI catalog with context, output, effort and modality metadata. |
| **Terminal Quota Monitor** | Instant resource audit from CLI | Bundled `cnb2api-quota` CLI displays ANSI bar meters for AI credits, development core-hours, and CI compute quotas. |
| **HTTP Quota Endpoint** | `GET /quota` for dashboards | Authenticated, short-cached normalized quota snapshot; upstream errors are classified and never leaked verbatim. |

---

## System Architecture

```text
Client (OpenAI Client / Claude Code / API Gateway)
  │  https://ai.example.com/v1 (Fixed domain, self-hosted Nginx relay)
  ▼
https://<dynamic-subdomain>-9001.cnb.run (CNB port-proxy, auto-synced via /ops/register on boot)
  │
  ▼
node src/server.mjs (Workspace port 9001, cnb2api reverse proxy)
  │  Bearer CNB_TOKEN (Auto-minted by CNB pipeline, internal network)
  ▼
https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions (Official AI core endpoint)
```

### Self-Healing Lifecycle

1. **Automated Recovery**: An internal cron pipeline checks workspace connectivity and triggers start sequences if stopped.
2. **Subdomain Sync**: On boot, `deploy/start.sh` registers the new assigned subdomain with `/ops/register`, immediately updating the Nginx routing upstream.
3. **External Fail-safe**: An external watchdog (`cnb-watchdog.sh`) monitors the fixed domain to guard against CI platform cron dormancy.

---

## Quick Start

### 1. Deployment Steps

1. **Fork Private**: Fork this repository as a private repository on CNB.
2. **Configure API Key**: In `.cnb.yml`, define your custom `PROXY_KEY` in the `env:` configuration block (e.g., generated via `openssl rand -hex 24`).
3. **Launch Cloud Workspace**: Click "Start Cloud Development" on CNB. The build console outputs `PROXY_URI=https://<subdomain>-9001.cnb.run` once online.

### 2. curl Verification

```bash
curl https://<subdomain>-9001.cnb.run/v1/chat/completions \
  -H "Authorization: Bearer your-proxy-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": false
  }'
```

Responses API (Codex-style clients) works on the same key and model:

```bash
curl https://<subdomain>-9001.cnb.run/v1/responses \
  -H "Authorization: Bearer your-proxy-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash",
    "input": "Hello!",
    "stream": false,
    "store": false
  }'
```

Set `"stream": true` for SSE events (`response.created`, `response.output_text.delta`,
`response.completed`, …). Omit `store:false` to keep the response id replayable via
`previous_response_id` within the process-local TTL.

---

## Claude Code Integration

Connect Anthropic Claude Code directly to your CNB DeepSeek endpoints:

```bash
export ANTHROPIC_BASE_URL="https://ai.example.com"
export ANTHROPIC_AUTH_TOKEN="your-proxy-key"
export ANTHROPIC_MODEL="deepseek-v4.1-flash"

claude -p "Explain the actor model in distributed computing."
```

---

## Quota & Cost Estimates: 200M Free Monthly Tokens

Production billing data measured over months of live operations:

| Resource Allowance | Free Monthly Quota | Capacity & Economics |
| :--- | :--- | :--- |
| **AI Credits** | 500 base, up to 1,166 credits | Every response reports exact credit consumption. Combined with Prompt Caching, delivers ~200M tokens/month. |
| **Compute Core-Hours** | 1,600 core-hours (shared pool) | A 2-CPU workspace running 24/7 for 30 days consumes 1,440 core-hours, operating safely within the free limit. |

### Capacity Calculation

1. **Uncached Base Rate**: On `deepseek-v4.1-flash`, an uncached 9,000-token prompt costs ~0.39 credit (~23,000 tokens/credit).
2. **Prompt Cache Discount**: When prompt prefixes hit the cache, cost falls to ~0.01 credit per request (a 30x discount, yielding ~700,000 tokens/credit).
3. **Blended Real-World Workloads**: In typical coding assistant, Claude Code, and multi-turn Agent conversations with ~90% prompt cache hit rates:
   $$\text{Blended Cost} = 10\% \times 1 + 90\% \times \frac{1}{30} \approx 13\% \text{ of base cost} \implies \approx 177,000\text{ tokens / credit}$$
   $$\text{Monthly Total} = 1,166\text{ credits} \times 177,000\text{ tokens} \approx \mathbf{206\text{ Million tokens / month}}$$

---

## Terminal Quota Dashboard

Inspect real-time quota balances and settled consumption directly from your shell:

```bash
npm run quota
# or: npx cnb2api-quota
```

```text
  CNB Quota Balance  org-slug

  Credits  ███████▋───────────────────  32%   320.0 / 1,000.0 cr
  Dev      ██████▏─────────────────────  25%   406.4 / 1,600.0 core-h
  CI       █▋──────────────────────────   8%    13.0 / 160.0 core-h

  In-flight (unsettled): 12.0 cr, 0.8 core-h
  Remaining balance:     680.0 cr as of 2026-11-09 08:30:00 UTC
```

- `cnb2api-quota --line`: Single-line summary, ideal for prompt status lines.
- `cnb2api-quota --json`: Structured JSON stream for external automation monitors.

---

## Configuration Reference

| Environment Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PROXY_KEY` | None (Required) | Secret token required in `Authorization: Bearer` or `x-api-key` headers. |
| `CNB_TOKEN` | None (Required) | Injected automatically by the CNB pipeline environment. |
| `CNB_REPO_SLUG` | Built-in | Format `org/repo` targeting upstream routing. Populated by CNB. |
| `PROXY_MODELS` | `deepseek-v4.1-flash,glm-5.3-flash,kimi-k3` | Initial fallback model list until dynamic discovery detects upstream models. |
| `PROXY_MODELS_STATE` | `models-state.json` | Path where discovered model names persist across restarts. |
| `PROXY_MODELS_PROVIDER` | `workbuddy` | Static catalog to merge: `workbuddy` (China) or `workbuddy-ai` (international). |
| `PROXY_MODELS_CATALOG` | `1` | `1`=merge catalog with sniffed models; `strict`=sniffed only when available; `0`=no catalog. |
| `PROXY_MODELS_CATALOG_FILE` | None | JSON file with local plugin model entries to add/override the built-in catalog. |
| `PROXY_PORT` | `9001` | Local listening port for the proxy service. |
| `PROXY_UPSTREAM_TIMEOUT_MS`| `15000` | Upstream connection and first-byte timeout in milliseconds. |
| `PROXY_IDLE_TIMEOUT_MS` | `300000` | Inactivity watchdog timeout for long-lived streams. |
| `PROXY_NEUTRALIZE` | `1` | Outbound client-fingerprint neutralization. Set to `0` to send raw payloads. |
| `PROXY_NEUTRALIZE_AGGRESSIVE` | `0` | Aggressive brand token neutralization. |
| `PROXY_BLOCK_RETRY` | `1` | 11128 fallback ladder: folds system prompts and word-obfuscates on rejection. |
| `PROXY_ENSURE_SYSTEM` | `1` | Normalizes `developer` role to `system`. |
| `PROXY_SYNTHETIC_SYSTEM` | `0` | Prepends synthetic system prompt when absent. |
| `CNB2API_ALLOW_THINKING` | `1` | Forward thinking toggles by default (magpie behavior). Set to `0` to strip them. The proxy raises `max_tokens` to a safe floor, except for ≤1024-token requests. |
| `CNB2API_THINKING_MIN_TOKENS` | `32768` | Floor for the automatic `max_tokens` raise when thinking is forwarded. |
| `CNB2API_THINKING_MAX_TOKENS` | `64000` | Ceiling for the automatic raise; larger client-supplied budgets are kept. |
| `PROXY_RESPONSES_TTL_MS` | `21600000` | Lifetime (6h) of stored `/v1/responses` conversation items (in-memory only). |
| `PROXY_RESPONSES_MAX` | `512` | Maximum number of retained responses. |
| `PROXY_RESPONSES_MAX_ITEMS` | `256` | Maximum input/output items replayed for one `previous_response_id`. |
| `PROXY_NORMALIZE_TOOLS` | `1` | Normalize tool schemas, tool choices and tool-only assistant turns. Set to `0` to pass them through. |
| `PROXY_RENAME_TOOL_NAMES` | `0` | Sanitize tool names to `[A-Za-z0-9_-]` and map calls back. Off by default. |
| `PROXY_REASONING_MERGE` | `1` | Coalesce streaming reasoning deltas (8 KiB / 300 ms / block end). |
| `PROXY_SIGNATURE_REPLAY` | `1` | Capture and replay `extra_fields` reasoning signatures; retries once without them on 11159. |
| `PROXY_SIGNATURE_MAX` / `PROXY_SIGNATURE_TTL_MS` | `2048` / `21600000` | Bounds of the in-memory signature cache (2048 turns / 6h). |
| `PROXY_QUOTA_CACHE_MS` | `180000` | Cache TTL (3 min, magpie's usage refresh cadence) for `GET /quota`. |
| `PROXY_QUOTA_BASE` | `https://api.cnb.cool` | Charge API base URL; override only for private deployments/tests. |
| `PROXY_ANTHROPIC_MEDIA` | `1` | Forward Anthropic image/document blocks as real OpenAI content parts. Set to `0` for text placeholders. |
| `PROXY_RESPONSES_MEDIA` | `1` | Forward Responses `input_image` / `input_file` as real chat content parts. |
| `PROXY_SHAPE_FIX` | `1` | Hoist inner system messages, repair tool pairing, add stub tools and normalize effort/display. |
| `PROXY_TOOL_ID_SAFE` | `1` | Sanitize tool IDs to `[A-Za-z0-9_-]`, encode unsafe IDs as `mp_…` and restore them in responses. |
| `PROXY_REASONING_FIELD` | `1` | Fold `reasoning_content` / `reasoning_details` into the upstream's `reasoning` field. |
| `PROXY_STRIP_EMPTY_TOOLS` | `1` | Drop `tool_calls: []` deltas that prematurely end reasoning blocks in OpenAI-compatible clients. |
| `PROXY_USAGE_DETAILS` | `1` | Expose cache read/write and reasoning-token details when upstream reports them. |
| `PROXY_ANTHROPIC_PING_MS` | `15000` | Periodic Messages SSE ping interval; `0` keeps only the initial ping. |
| `PROXY_MODEL_META` | None | JSON map of model capabilities, e.g. `{"deepseek-v4.1-flash":{"context_window":1000000,"max_output_tokens":8192}}`. |
| `PROXY_MODEL_META_FILE` | None | Path to the same JSON map; takes precedence over `PROXY_MODEL_META`. |
| `PROXY_CONTEXT_ESTIMATE` | `1` | Estimate input tokens for `message_start` / `count_tokens`; `0` reports 0. |
| `PROXY_CONTEXT_ERROR_HINT` | `1` | Turn prompt-too-long into structured `context_length_exceeded` errors and sniff the limit. |
| `PROXY_ERROR_DETAILS` | `1` | Preserve safe upstream `requestId` / `param` / `code` in error envelopes. |
| `PROXY_SHAPE_MEMORY` | `1` | Remember explicitly rejected request shapes per model and strip them on later requests. |
| `PROXY_SHAPE_MEMORY_TTL_MS` / `_MAX` | `21600000` / `256` | Bounded process-local refusal-shape memory (6h / 256 entries). |
| `PROXY_CREDIT_RATE` | `23000` | Tokens per credit used for the labeled `/usage` estimate. |
| `PROXY_MODEL_1M_SUFFIX` | `1` | Advertise both plain ids and `[1m]` aliases for ≥1M-context models; the suffix is stripped upstream. Set `0` to keep plain ids only. |
| `REGISTER_URL` | None (Optional) | Target relay endpoint (`/ops/register`) for dynamic registration. |
| `REG_TOKEN` | None (Optional) | Shared secret token authorizing registration calls. |

---

## Frequently Asked Questions

**Why does the model list include GLM or Kimi?**  
The upstream CNB gateway has no model-list API. Sniffed models from completion responses come first; the rest come from a static catalog modeled after the WorkBuddy / WorkBuddy-AI provider lists, with known context/output/effort/modality metadata. Unknown capabilities are omitted, never guessed. Use `PROXY_MODELS_PROVIDER=workbuddy-ai` for the international catalog, `PROXY_MODELS_CATALOG=strict` to advertise only sniffed models, or `PROXY_MODELS_CATALOG_FILE` to load a local plugin catalog.

**Are streaming tool calls and multi-turn functions supported?**  
Yes. In streaming mode, partial `input_json_delta` chunks are assembled into complete JSON arguments. In non-streaming mode, standard OpenAI `tool_calls` payloads are emitted.

**How does the Outbound Neutralizer mitigate 11128 errors?**  
Upstream gateways enforce client-fingerprint moderation on `system` and `assistant` texts. CNB2API mitigates this via a three-layer pipeline: ① rewriting signature phrases and adding zero-width spaces to identity tokens; ② normalizing `developer` roles to `system`; ③ executing an automated retry ladder folding system prompts into user messages on HTTP 400/11128.

**Why does the model not think / reasoning never appear?**  
Thinking toggles (`reasoning_effort`, `thinking`, `enable_thinking`, …) are forwarded by default, matching magpie/WorkBuddy's model-default effort behavior. The proxy raises `max_tokens` to `CNB2API_THINKING_MIN_TOKENS` (32k) and folds Anthropic `thinking.budget_tokens` into it; larger client budgets are kept. Requests with a budget of 1024 tokens or less are protected by stripping the toggles, so title/classification calls never spend the whole budget on reasoning. Set `CNB2API_ALLOW_THINKING=0` to restore the old strip-by-default behavior.

**Does `/v1/responses` keep conversation state across restarts?**  
No. `previous_response_id` is served from a process-local LRU with TTL and item caps (`PROXY_RESPONSES_*`). A workspace recycle forgets it by design; no prompt text is written to disk. With `store:false`, the returned id cannot be replayed later.

**What do tool-schema normalization and signature replay do?**  
Unusual JSON Schema shapes (root unions, tuples, untyped enums, boolean schemas) are folded into forms the upstream accepts; tool-name rewriting is opt-in. Reasoning signatures (`delta.extra_fields`) learned from a reply are attached to the matching assistant turn on the next request, and a 11159 rejection triggers one retry without them. `PROXY_NORMALIZE_TOOLS=0` / `PROXY_SIGNATURE_REPLAY=0` disable either behavior.

**Can monitoring read quota over HTTP?**  
Yes. `GET /quota` (same `PROXY_KEY`) returns the normalized credits / core-hours snapshot with a short cache. It never forwards raw CNB error bodies.

**Does real media forwarding always work upstream?**  
It is best effort: image blocks are sent as OpenAI `image_url` parts and text documents as text. Non-text documents degrade to a labeled text note because the CNB chat endpoint has no generic file part. If the upstream rejects a payload, the existing error classification and retry ladder apply; `PROXY_ANTHROPIC_MEDIA=0` / `PROXY_RESPONSES_MEDIA=0` restore placeholders.

**Why does Claude Code show a context percentage, and is it exact?**  
The Messages adapter estimates input tokens at `message_start` (no tokenizer dependency) and replaces that number with the upstream's real `prompt_tokens` in `message_delta`. `/v1/models` also advertises `context_window` when configured or sniffed from a prompt-too-long error. The estimate is for display and auditing only, never for billing.

**What happens when the prompt is too long?**  
The gateway returns a structured `context_length_exceeded` error with `model`, `used` and `limit` (plus a safe `request_id`), so clients can ask you to compress the conversation instead of showing an opaque 400. The sniffed limit is reused for subsequent `/v1/models` responses.

**Does this service violate CNB platform policies?**  
No. CNB2API runs within your own authorized cloud workspace, calls documented platform completion APIs using platform-issued ephemeral tokens, and strictly consumes your own allocated organization quotas.

---

## Contributing & License

Contributions and improvements are welcome. Please ensure that all test suites pass before submitting changes:

```bash
node --test test/*.test.mjs
```

Licensed under the [MIT License](LICENSE).
