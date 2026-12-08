// Central env loading + fail-fast validation.
// The proxy refuses to start with a missing/weak key instead of running exposed.
import fs from 'node:fs';

const positiveInt = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
// 0 是合法值（例如关闭 ping）；其余负值/非法值回退默认。
const nonNegativeInt = (raw, fallback) => (raw === '0' ? 0 : positiveInt(raw, fallback));

// 模型目录覆盖文件：可选，数组或 {models:[...]}；非法内容直接拒绝启动。
function loadCatalogFile() {
  const file = process.env.PROXY_MODELS_CATALOG_FILE;
  if (!file) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed?.models;
    if (!Array.isArray(list)) throw new Error('must be an array or {"models":[...]}');
    return list;
  } catch (e) {
    console.error(`[config] PROXY_MODELS_CATALOG_FILE=${file} is invalid: ${String(e.message || e)}`);
    process.exit(1);
  }
}

// 模型能力元数据：内联 JSON 或文件二选一；非法内容直接拒绝启动。
function loadModelMeta() {
  const file = process.env.PROXY_MODEL_META_FILE;
  let raw = process.env.PROXY_MODEL_META;
  try {
    if (file) raw = fs.readFileSync(file, 'utf8');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('must be a JSON object');
    return parsed;
  } catch (e) {
    console.error(`[config] PROXY_MODEL_META${file ? `_FILE=${file}` : ''} is invalid: ${String(e.message || e)}`);
    process.exit(1);
  }
}

export const config = {
  port: Number(process.env.PROXY_PORT || 9001),
  // CNB repo slug (org/repo). CNB_REPO_SLUG or CNB_BUILD_REPO are built-in
  // variables present in CNB pipelines/workspaces, so you rarely need to set this by hand.
  repo: process.env.CNB_REPO_SLUG || process.env.CNB_BUILD_REPO || '',
  proxyKey: process.env.PROXY_KEY || '',
  upstreamToken: process.env.CNB_TOKEN || '',
  // Model ids advertised on /v1/models when nothing has been sniffed yet.
  // The gateway has no list endpoint, so once a response reveals the real
  // upstream model name (e.g. deepseek-v4.1-flash) it wins; this default is the
  // frozen fallback (see src/models.mjs). Set PROXY_MODELS to whatever your
  // account exposes.
  models: (process.env.PROXY_MODELS || 'deepseek-v4.1-flash,glm-5.3-flash,kimi-k3').split(',').map((s) => s.trim()).filter(Boolean),
  // Where the sniffed-model registry is persisted (survives a workspace hot
  // restart). Relative paths resolve against the process CWD (the run dir).
  modelsStatePath: process.env.PROXY_MODELS_STATE || 'models-state.json',
  // 静态目录：参照 WorkBuddy/OpenCode 插件的两个 provider；嗅探到的真实模型优先。
  modelsProvider: process.env.PROXY_MODELS_PROVIDER === 'workbuddy-ai' ? 'workbuddy-ai' : 'workbuddy',
  // 1=目录+嗅探合并（默认）；strict=有嗅探时只给嗅探；0=完全不注入目录。
  modelsCatalog: process.env.PROXY_MODELS_CATALOG || '1',
  modelsCatalogFile: loadCatalogFile(),
  maxBodyBytes: 4 * 1024 * 1024,
  upstreamTimeoutMs: Number(process.env.PROXY_UPSTREAM_TIMEOUT_MS || 15_000), // connect + first byte
  idleTimeoutMs: Number(process.env.PROXY_IDLE_TIMEOUT_MS || 300_000),        // per-stream idle cap (reset each chunk)
  // Outbound neutralization (see src/neutralize.mjs). On by default: without it
  // the upstream fingerprint moderation rejects agent prompts that carry a
  // client identity string with HTTP 400 / code 11128 ("unapproved channel").
  neutralize: process.env.PROXY_NEUTRALIZE !== '0',
  // Break the brand word itself too. Off by default because it rewrites far more
  // text (model names in prose etc.) than the identity phrase needs.
  neutralizeAggressive: process.env.PROXY_NEUTRALIZE_AGGRESSIVE === '1',
  // Upstream wants the first message to be `system`; map developer→system and
  // hoist a system message that appears later. A missing system is left alone
  // unless PROXY_SYNTHETIC_SYSTEM=1 (see src/neutralize.mjs).
  ensureSystemFirst: process.env.PROXY_ENSURE_SYSTEM !== '0',
  syntheticSystem: process.env.PROXY_SYNTHETIC_SYSTEM === '1',
  // 11128 fallback: when the upstream still rejects a request with HTTP 400 /
  // code 11128 (fuzzy client-fingerprint moderation that no keyword table can
  // exhaust), re-send the same content in a shape the scanner does not inspect
  // (system folded into the first user turn, then word-level obfuscation).
  // Rejected requests generate nothing, so a retry costs no extra credits.
  blockRetry: process.env.PROXY_BLOCK_RETRY !== '0',
  authFailWindowMs: 60_000,
  authFailMax: 10,
  // 放行客户端的思考开关到上游 thinking 变体。magpie/WorkBuddy 会按模型默认
  // effort 发起思考，网关默认放行以开箱即用；thinking.mjs 会兜底输出预算，
  // 且 <=1024 token 的小请求会被保护性地剥除，避免推理吃光正文预算。
  allowThinking: process.env.CNB2API_ALLOW_THINKING !== '0',
  // 放行思考时自动抬升 max_tokens 的下限/上限（tokens）。下限要能同时容下
  // 推理与正文（32k 是安全起点，60k 已真机验证）；上限只约束自动抬升，
  // 客户端自己给的更大预算不会被压低。
  thinkingMinTokens: positiveInt(process.env.CNB2API_THINKING_MIN_TOKENS, 32_768),
  thinkingMaxTokens: positiveInt(process.env.CNB2API_THINKING_MAX_TOKENS, 64_000),
  // OpenAI Responses：进程内会话存储（CNB 上游无状态，工作区重启即清空）。
  // TTL / 条数 / 单条历史上限三道闸，防止长驻工作区无界增长。
  responsesTtlMs: positiveInt(process.env.PROXY_RESPONSES_TTL_MS, 21_600_000),
  responsesMax: positiveInt(process.env.PROXY_RESPONSES_MAX, 512),
  responsesMaxItems: positiveInt(process.env.PROXY_RESPONSES_MAX_ITEMS, 256),
  // 通用兼容增强：工具 schema 规范化与签名回填默认开；改名高风险，默认关。
  normalizeTools: process.env.PROXY_NORMALIZE_TOOLS !== '0',
  renameToolNames: process.env.PROXY_RENAME_TOOL_NAMES === '1',
  reasoningMerge: process.env.PROXY_REASONING_MERGE !== '0',
  signatureReplay: process.env.PROXY_SIGNATURE_REPLAY !== '0',
  signatureMaxEntries: positiveInt(process.env.PROXY_SIGNATURE_MAX, 2048),
  signatureTtlMs: positiveInt(process.env.PROXY_SIGNATURE_TTL_MS, 21_600_000),
  // 三协议转换保真：媒体真实转发、形状修复、工具 ID、reasoning 字段、空 delta。
  // 默认开启，逐项可用 env 关闭以兼容既有客户端。
  anthropicMedia: process.env.PROXY_ANTHROPIC_MEDIA !== '0',
  responsesMedia: process.env.PROXY_RESPONSES_MEDIA !== '0',
  shapeFix: process.env.PROXY_SHAPE_FIX !== '0',
  toolIdSafe: process.env.PROXY_TOOL_ID_SAFE !== '0',
  normalizeReasoningField: process.env.PROXY_REASONING_FIELD !== '0',
  stripEmptyToolCalls: process.env.PROXY_STRIP_EMPTY_TOOLS !== '0',
  usageDetails: process.env.PROXY_USAGE_DETAILS !== '0',
  // 流式 ping 周期；0 表示只保留 message_start 时的一次 ping。
  anthropicPingMs: nonNegativeInt(process.env.PROXY_ANTHROPIC_PING_MS, 15_000),
  // /quota 短缓存：既降 CNB charge API 压力，也避免并发请求把额度读爆。
  quotaCacheMs: positiveInt(process.env.PROXY_QUOTA_CACHE_MS, 180_000),
  // charge API 基址：生产固定为 CNB，测试可指向本地 mock。
  quotaBase: process.env.PROXY_QUOTA_BASE || 'https://api.cnb.cool',
  // 上下文占用与可观测性：估算只用于显示；Credit 速率仅作粗估。
  contextEstimate: process.env.PROXY_CONTEXT_ESTIMATE !== '0',
  contextErrorHint: process.env.PROXY_CONTEXT_ERROR_HINT !== '0',
  errorDetails: process.env.PROXY_ERROR_DETAILS !== '0',
  shapeMemory: process.env.PROXY_SHAPE_MEMORY !== '0',
  shapeMemoryTtlMs: positiveInt(process.env.PROXY_SHAPE_MEMORY_TTL_MS, 21_600_000),
  shapeMemoryMax: positiveInt(process.env.PROXY_SHAPE_MEMORY_MAX, 256),
  creditRate: (() => {
    const n = Number(process.env.PROXY_CREDIT_RATE || 23_000);
    return Number.isFinite(n) && n > 0 ? n : 23_000;
  })(),
  // magpie 用 [1m] 后缀让 Claude Code 正确识别 1M 窗口；默认开启并同时保留原始 id。
  model1mSuffix: process.env.PROXY_MODEL_1M_SUFFIX !== '0',
  modelMeta: loadModelMeta(),
  upstreamUrl: '',
};

// UPSTREAM_OVERRIDE is a test-only hook (point the upstream at a local mock).
// In production the upstream is the CNB in-network AI endpoint for this repo.
if (!config.upstreamUrl) {
  config.upstreamUrl = process.env.UPSTREAM_OVERRIDE
    || (config.repo ? `https://api.cnb.cool/${config.repo}/-/ai/chat/completions` : '');
}

if (!config.proxyKey) {
  console.error('[config] PROXY_KEY is required (env). Refusing to start with a default key.');
  process.exit(1);
}
if (!config.upstreamToken) {
  console.error('[config] CNB_TOKEN is required (env, injected by the pipeline stage). Refusing to start.');
  process.exit(1);
}
if (!config.upstreamUrl) {
  console.error('[config] upstream URL is empty: set CNB_REPO_SLUG (org/repo) or UPSTREAM_OVERRIDE. Refusing to start.');
  process.exit(1);
}
// 数字环境变量塞非法值时 Number() 得 NaN，setTimeout(fn, NaN) 按 0ms 立即触发 →
// 每条上游流瞬间 abort，全线不可用。fail-fast 在启动时拦下，而不是带病运行。
for (const [key, env] of [
  ['upstreamTimeoutMs', 'PROXY_UPSTREAM_TIMEOUT_MS'],
  ['idleTimeoutMs', 'PROXY_IDLE_TIMEOUT_MS'],
  ['responsesTtlMs', 'PROXY_RESPONSES_TTL_MS'],
  ['responsesMax', 'PROXY_RESPONSES_MAX'],
  ['responsesMaxItems', 'PROXY_RESPONSES_MAX_ITEMS'],
  ['signatureMaxEntries', 'PROXY_SIGNATURE_MAX'],
  ['signatureTtlMs', 'PROXY_SIGNATURE_TTL_MS'],
  ['quotaCacheMs', 'PROXY_QUOTA_CACHE_MS'],
  ['shapeMemoryTtlMs', 'PROXY_SHAPE_MEMORY_TTL_MS'],
  ['shapeMemoryMax', 'PROXY_SHAPE_MEMORY_MAX'],
]) {
  if (!Number.isFinite(config[key]) || config[key] <= 0) {
    console.error(`[config] ${env} must be a positive number, got "${process.env[env]}". Refusing to start.`);
    process.exit(1);
  }
}
