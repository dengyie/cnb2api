// 上游模型名嗅探注册表 + 能力元数据。
//
// 背景：CNB 的 AI 网关没有「列模型」接口（/-/ai/models 等一律 404），
// 但每个 chat/completions 响应都会回显它真正路由到的模型名（如
// deepseek-v4.1-flash）。因此唯一的真实来源是「读响应里的 model 字段」。
//
// 策略（纯被动，零额外请求，不主动测活）：
//   - 每次转发成功的响应里观察到的 model 名登记进内存注册表（首见顺序去重）；
//   - 新模型出现时落盘持久化，重启后先加载，避免冷启动丢历史；
//   - GET /v1/models 优先返回嗅探到的真实名；尚未嗅探到任何名字时回退
//     config.models（即 PROXY_MODELS，人工固化自 /v1/models 的历史返回值）。
//   - 能力元数据（上下文窗口 / 输出上限 / effort）来自 PROXY_MODEL_META
//     配置或上游 prompt-too-long 错误嗅探；旧字符串状态文件仍可加载。
import fs from 'node:fs';
import { config } from './config.mjs';
import { log } from './log.mjs';
import { normalizeModelMeta, stripModelSuffix } from './context-usage.mjs';
import { catalogIds, catalogMeta, configureCatalog } from './models-catalog.mjs';

configureCatalog(config.modelsCatalogFile);

/** @type {{id:string, context_window?:number, max_output_tokens?:number, reasoning_efforts?:string[], source?:string, observedAt?:string}[]} */
let observed = [];
const seen = new Set();
let loaded = false;

function ensureLoaded() {
  if (!loaded) load();
}

function addRecord(id, meta = null) {
  const base = stripModelSuffix(id);
  if (!base || base === 'unknown') return null;
  let rec = observed.find((r) => stripModelSuffix(r.id) === base);
  if (!rec) {
    rec = { id: base, observedAt: new Date().toISOString() };
    observed.push(rec);
    seen.add(base);
  }
  if (meta) Object.assign(rec, meta, { source: meta.source || rec.source || 'upstream' });
  return rec;
}

function load() {
  loaded = true;
  try {
    const raw = fs.readFileSync(config.modelsStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.models) ? parsed.models : [];
    const meta = parsed?.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta) ? parsed.meta : {};
    for (const m of list) {
      if (typeof m === 'string' && m) addRecord(m, normalizeModelMeta(meta[m]));
      else if (m && typeof m === 'object' && typeof m.id === 'string') addRecord(m.id, normalizeModelMeta(m));
    }
    if (observed.length) log.info('-', 'models: loaded state', { count: observed.length, path: config.modelsStatePath });
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('-', 'models: state load failed', { err: String(e).slice(0, 160), path: config.modelsStatePath });
  }
  // 配置元数据优先，覆盖嗅探值与旧状态文件里的历史值。
  for (const [id, raw] of Object.entries(config.modelMeta || {})) {
    const meta = normalizeModelMeta({ ...raw, source: raw?.source || 'config' });
    if (meta) addRecord(id, meta);
  }
}

function persist() {
  try {
    const meta = {};
    for (const r of observed) {
      const m = normalizeModelMeta(r);
      if (m) meta[r.id] = m;
    }
    const tmp = `${config.modelsStatePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      models: observed.map((r) => r.id),
      meta,
      updated_at: new Date().toISOString(),
    }, null, 2));
    fs.renameSync(tmp, config.modelsStatePath); // 原子替换，避免半写文件
  } catch (e) {
    // 持久化失败不致命：内存注册表仍可用，只是重启后可能冷启动
    log.warn('-', 'models: state persist failed', { err: String(e).slice(0, 160), path: config.modelsStatePath });
  }
}

// 观察一个上游回显的模型名。首次见到才登记 + 落盘（后续命中直接返回）。
export function observe(model) {
  if (typeof model !== 'string') return;
  const m = stripModelSuffix(model.trim());
  if (!m || m === 'unknown') return;
  ensureLoaded();
  if (seen.has(m)) return;
  addRecord(m);
  log.info('-', 'models: discovered upstream model', { model: m });
  persist();
}

// 记录能力元数据：配置加载、prompt-too-long 嗅探都走这里。
export function observeModelMeta(model, meta, source = 'upstream') {
  if (typeof model !== 'string' || !meta) return;
  const base = stripModelSuffix(model.trim());
  const normalized = normalizeModelMeta({ ...meta, source: meta.source || source });
  if (!base || !normalized) return;
  ensureLoaded();
  const existing = observed.find((r) => stripModelSuffix(r.id) === base);
  const changed = !existing || Object.entries(normalized).some(([k, v]) => JSON.stringify(existing[k]) !== JSON.stringify(v));
  addRecord(base, normalized);
  if (changed) persist();
}

// 查询模型能力：精确 id 优先，带 [1m] 后缀的按基础 id 回退。
export function metaFor(model) {
  ensureLoaded();
  const base = stripModelSuffix(typeof model === 'string' ? model : '');
  const rec = observed.find((r) => stripModelSuffix(r.id) === base);
  return rec ? normalizeModelMeta(rec) || {} : {};
}

// /v1/models 的模型列表：优先真实嗅探名，尚无样本时回退 PROXY_MODELS。
export function list() {
  ensureLoaded();
  return observed.length ? observed.map((r) => r.id) : [...config.models];
}

// 广告列表：嗅探到的真实模型优先，随后合并静态目录与 PROXY_MODELS。
// strict=有嗅探时只暴露真实模型；0=完全不注入目录（旧行为）。
function advertisedIds() {
  const observedIds = observed.map((r) => r.id);
  if (!config.modelsCatalog || config.modelsCatalog === '0') {
    return observedIds.length ? observedIds : [...config.models];
  }
  if (config.modelsCatalog === 'strict' && observedIds.length) return observedIds;
  return [...new Set([...observedIds, ...catalogIds(config.modelsProvider), ...config.models])];
}

// 带能力字段的列表：非标准字段为附加字段，旧客户端忽略即可。
export function listWithMeta() {
  ensureLoaded();
  return advertisedIds().flatMap((id) => {
    const catalog = catalogMeta(id, config.modelsProvider);
    const live = metaFor(id); // config / upstream 嗅探值优先于静态目录
    const meta = { ...catalog, ...live };
    const build = (advertise) => ({
      id: advertise ? `${stripModelSuffix(id)}[1m]` : id,
      object: 'model',
      owned_by: 'cnb',
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.context_window ? { context_window: meta.context_window } : {}),
      ...(meta.max_output_tokens ? { max_output_tokens: meta.max_output_tokens } : {}),
      ...(meta.reasoning_efforts?.length ? { reasoning_efforts: meta.reasoning_efforts } : {}),
      ...(meta.input_modalities?.length ? { input_modalities: meta.input_modalities } : {}),
      ...(meta.source ? { meta_source: meta.source } : {}),
      ...(meta.note ? { note: meta.note } : {}),
    });
    // magpie 默认同时保留普通 id 与 [1m] 别名：后者让 Claude Code 识别 1M 窗口，
    // 前者继续服务不认识后缀的客户端。出站统一剥掉后缀（见 proxy.mjs）。
    const out = [build(false)];
    if (config.model1mSuffix && meta.context_window >= 1_000_000) out.push(build(true));
    return out;
  });
}

// 快照：供调试/测试观察注册表来源。
export function snapshot() {
  ensureLoaded();
  return {
    source: observed.length ? 'upstream' : 'configured',
    provider: config.modelsProvider,
    catalog: config.modelsCatalog === '0' ? [] : catalogIds(config.modelsProvider),
    advertised: advertisedIds(),
    observed: observed.map((r) => r.id),
    fallback: [...config.models],
    models: observed.map((r) => ({ ...r })),
  };
}
