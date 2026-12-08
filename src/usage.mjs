// token usage accumulator, aggregated in memory per boot (workspace recycle = new
// boot starting from zero). The /usage endpoint exposes the snapshot so external
// sync/monitoring can diff by boot_id — same boot reports are incremental, boots
// never double-count; only the tail <1 sync-cycle before a recycle is unaccounted.
import { config } from './config.mjs';

export const bootedAt = Date.now();
export const bootId = `${process.pid.toString(36)}-${bootedAt.toString(36)}`;

const totals = { prompt: 0, completion: 0, requests: 0, errors: 0 };
const byModel = new Map();

const bucket = (model) => {
  const key = typeof model === 'string' && model ? model : 'unknown';
  let b = byModel.get(key);
  if (!b) { b = { prompt: 0, completion: 0, requests: 0, errors: 0 }; byModel.set(key, b); }
  return b;
};

// prompt/completion：上游 usage 精确值；usage 缺失（如流被中止）时仅计请求/错误。
// model 来自上游回显（嗅探不到时用请求里的模型名），用于 /usage 的按模型审计。
export function record({ prompt = 0, completion = 0, requests = 1, errors = 0, model = '' } = {}) {
  totals.prompt += prompt;
  totals.completion += completion;
  totals.requests += requests;
  totals.errors += errors;
  const b = bucket(model);
  b.prompt += prompt;
  b.completion += completion;
  b.requests += requests;
  b.errors += errors;
}

export function snapshot() {
  const models = {};
  for (const [name, b] of byModel) models[name] = { ...b };
  const estimatedCredits = Number(((totals.prompt + totals.completion) / config.creditRate).toFixed(3));
  return {
    boot_id: bootId,
    booted_at: new Date(bootedAt).toISOString(),
    totals: { ...totals },
    by_model: models,
    credit_estimate: {
      credits: estimatedCredits,
      rate_tokens_per_credit: config.creditRate,
      estimated: true,
    },
  };
}
