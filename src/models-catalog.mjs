// 静态模型目录：参照 @magpie-community/opencode-workbuddy-auth 的
// workbuddy / workbuddy-ai 两个 provider 的兜底清单与已知能力。
// 这些值只在没有上游回显（嗅探）时使用；未知能力一律留空，绝不伪造精确上限。

const IMAGE = ['text', 'image'];
const TEXT = ['text'];
const FLASH_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'];

const model = (id, meta = {}) => ({ id, source: 'catalog', ...meta });

export const CATALOGS = {
  workbuddy: [
    model('auto', { name: 'Auto' }),
    model('hy4-preview', { name: 'Hy4 preview', input_modalities: IMAGE }),
    model('hy3', { name: 'Hy3', input_modalities: IMAGE }),
    model('hy3-x', { name: 'Hy3-X', input_modalities: IMAGE }),
    model('deepseek-v4.1-flash', {
      name: 'DeepSeek-V4.1-Flash',
      context_window: 1_000_000,
      max_output_tokens: 128_000,
      reasoning_efforts: FLASH_EFFORTS,
      input_modalities: IMAGE,
      note: '中国区免费档；上下文上限为实测可服务范围的保守值',
    }),
    model('deepseek-v4-pro', { name: 'DeepSeek-V4-Pro', input_modalities: IMAGE }),
    model('glm-5.3', { name: 'GLM-5.3', input_modalities: IMAGE }),
    model('glm-5.3-flash', { name: 'GLM-5.3-Flash', input_modalities: IMAGE }),
    model('glm-5.2', { name: 'GLM-5.2', input_modalities: IMAGE }),
    model('glm-5.1', { name: 'GLM-5.1', input_modalities: IMAGE }),
    model('glm-5v-turbo', { name: 'GLM-5v-Turbo', input_modalities: IMAGE }),
    model('minimax-m3', { name: 'MiniMax-M3', input_modalities: IMAGE }),
    model('kimi-k3', { name: 'Kimi-K3', input_modalities: IMAGE }),
    model('kimi-k2.7-code', { name: 'Kimi-K2.7-Code', input_modalities: IMAGE }),
    model('kimi-k2.6', { name: 'Kimi-K2.6', input_modalities: IMAGE }),
  ],
  'workbuddy-ai': [
    model('default', { name: 'Default' }),
    model('fast', { name: 'Fast' }),
    model('balanced', { name: 'Balanced' }),
    model('primary', { name: 'Primary' }),
    model('deep', { name: 'Deep' }),
    model('gpt-5.5', { name: 'GPT-5.5', input_modalities: IMAGE }),
    model('gpt-5.4', { name: 'GPT-5.4', input_modalities: IMAGE }),
    model('gpt-5.3-codex', { name: 'GPT-5.3-Codex', input_modalities: IMAGE }),
    model('gemini-3.1-pro', { name: 'Gemini-3.1-Pro', input_modalities: IMAGE }),
    model('gemini-3.5-flash', { name: 'Gemini-3.5-Flash', input_modalities: IMAGE }),
    model('glm-5.3', { name: 'GLM-5.3', input_modalities: TEXT }),
    model('glm-5.2', { name: 'GLM-5.2', input_modalities: TEXT }),
    model('hy3', { name: 'Hy3', input_modalities: IMAGE }),
    model('kimi-k3', { name: 'Kimi-K3', input_modalities: IMAGE }),
    model('kimi-k2.6', { name: 'Kimi-K2.6', input_modalities: IMAGE }),
    model('minimax-m3', { name: 'MiniMax-M3', input_modalities: IMAGE }),
  ],
};

export function catalogFor(provider = 'workbuddy') {
  return CATALOGS[provider] || CATALOGS.workbuddy;
}

export function catalogIds(provider = 'workbuddy') {
  const ids = catalogFor(provider).map((m) => m.id);
  for (const custom of customCatalog) if (!ids.includes(custom.id)) ids.push(custom.id);
  return ids;
}

export function catalogMeta(id, provider = 'workbuddy') {
  const custom = customCatalog.find((m) => m.id === id);
  if (custom) return { ...custom, source: custom.source || 'catalog_file' };
  const rec = catalogFor(provider).find((m) => m.id === id);
  return rec ? { ...rec } : {};
}

// 本地插件/私有部署可以把自己的模型目录以 JSON 文件注入，覆盖或补充内置清单。
let customCatalog = [];
export function configureCatalog(list = []) {
  customCatalog = (Array.isArray(list) ? list : [])
    .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id)
    .map((m) => ({ source: 'catalog_file', ...m }));
}
