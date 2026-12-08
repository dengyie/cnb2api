<!-- markdownlint-disable-file MD033 MD045 -->
<div align="center">

# CNB2API

**将 CNB 云原生工作区内网模型转化为高可用生产级 OpenAI 与 Anthropic 双协议网关**

[![License](https://img.shields.io/badge/license-MIT-green.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![OpenAI](https://img.shields.io/badge/Protocol-OpenAI-412991.svg?style=flat-square&logo=openai&logoColor=white)](https://platform.openai.com/)
[![OpenAI Responses](https://img.shields.io/badge/Protocol-OpenAI%20Responses-412991.svg?style=flat-square)](https://platform.openai.com/docs/api-reference/responses)
[![Anthropic](https://img.shields.io/badge/Protocol-Anthropic%20Claude-D97706.svg?style=flat-square&logo=anthropic&logoColor=white)](https://docs.anthropic.com/)
[![Tests](https://img.shields.io/badge/tests-169%20passed-brightgreen.svg?style=flat-square)]()

[English](./README.md) · [简体中文](./README.zh-CN.md) · [核心特性](#核心特性) · [系统架构](#系统架构与自愈全景) · [快速上手](#快速上手) · [Claude Code 直连](#claude-code-直连集成) · [终端看板](#终端额度看板)

<br>

<p align="center">
  <b>彻底打破云原生工作区内网隔离屏障与流水线临时凭据过夜失效的技术阻碍。</b><br>
  将原本深锁于容器内部的 DeepSeek 补全数据流，以零运行时外部依赖的形式转换为工业级双协议 API。<br>
  原生支持 Claude Code 零配置直连与出站防拦截改写，具备 v5.2 双保险域名自愈同步机制与实时 ANSI 终端额度看板。
</p>

</div>

---

## 痛点与架构对比

CNB 官方每月向每个认证组织免费赠送 500 至 1,166 点 AI Credits 与 1,600 核时算力。配合官方 Prompt Cache 缓存优惠，折算每月可用额度高达约 2 亿 DeepSeek Tokens。然而，该核心端点严格受限于工作区内网隔离策略，依赖短期流水线 Token，且容器每日自动回收：

| 评估维度 | CNB2API 网关（本项目） | 社区逆向网页抓取方案 | 直接公网访问 |
| :--- | :--- | :--- | :--- |
| **每月免费可用量** | 最高约 2 亿 DeepSeek Tokens（1,166 Credits + 30 倍缓存） | 极不稳定，极易遭遇风控拦截 | 0（受网络隔离策略拦截） |
| **网络可达性** | 内网反代 + 动态中继，公网稳定访问 | 依赖无头浏览器与住宅代理池 | 遭遇 HTTP 403（网络策略拦截） |
| **鉴权凭据流转** | 流水线即时签发临时 `CNB_TOKEN`（零静态凭证泄露风险） | 逆向抓取前端 Cookie 与 Session | 个人令牌直接 403（仅限流水线环境） |
| **双协议支持** | 完整 OpenAI (`/v1/chat/completions`) + Anthropic (`/v1/messages`)| 仅部分模拟基础文本接口 | 无 |
| **Claude Code 直连** | 原生无缝直连（内置 11128 计费头与指纹中性化规避） | 不支持（缺少工具调用能力，触发即封） | 不支持 |
| **函数与工具调用** | 原生透传（流式增量 `input_json_delta` 组装与完整聚合） | 不支持 | 无 |
| **外部运行依赖** | 真正零外部依赖（纯 Node.js 22+ 内置标准库，毫秒级冷启） | 庞大依赖包（Chromium、Puppeteer、Python） | 无 |
| **高可用自愈能力** | v5.2 双保险自愈（内网定时流水线 + 外部看门狗保活） | 页面 DOM 一旦变更即报废 | 无 |
| **额度审计看板** | 内置 CLI 看板（`cnb2api-quota`）+ `/usage` 对账端点 | 黑盒运行，无法统计真实损耗 | 仅能在网页控制台深处查看 |

---

## 核心特性

| 模块 | 特性亮点 | 技术实现与工程优势 |
| :--- | :--- | :--- |
| **三协议栈引擎** | OpenAI Chat + OpenAI Responses + Anthropic Claude | 将 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 统一映射到同一 CNB 上游，支持流式、工具调用、推理 item 与使用量对账。 |
| **Responses 会话延续** | 无上游会话接口也支持 `previous_response_id` / `store` | 进程内 LRU + TTL 把已存 input/output item 回放为 chat 消息；`store:false` 与未知 id 明确报错，绝不静默截断上下文。 |
| **兼容性增强** | 工具 schema、推理签名与拒答过滤 | 规范化 atypical 工具 schema / tool_choice、回放带签名的推理块并在 11159 时免签名重试、合并流式推理分片、剔除独立拒答行。 |
| **三协议转换保真** | Chat / Responses / Messages 统一的媒体、工具与推理转换 | 真实转发图片与文本文档、修复工具调用配对与 ID、归一 `reasoning` 字段、映射 effort/budget，并补齐 usage 明细、stop_reason 与流式 ping。 |
| **上下文占用可见** | 下游正确显示上下文百分比 | `message_start` 给出零依赖 token 估算，`message_delta` 回填上游真实 usage，`/v1/models` 暴露上下文/输出上限，超限时返回结构化 `context_length_exceeded`。 |
| **运行可观测性** | 按模型用量与可排障错误 | `/usage` 输出按模型 token/请求明细与标注为估算的 Credit；安全保留上游 `requestId`/`param`；被明确拒绝的请求形状会被记住并自动降级。 |
| **出站中性化防线** | 三层反拦截误报规避机制 | 智能改写客户端计费头与特征短语，将 `developer` 规范化为 `system`，并在遭遇 400/11128 时自动执行阶梯重试。 |
| **极简零依赖内核** | 最小化受攻击面与秒级启动 | 严格基于 Node.js 22+ 原生模块构建（`fetch`、`ReadableStream`、`crypto.timingSafeEqual`），免去 `npm install`。 |
| **v5.2 自愈架构** | 动态域名自动跟随与零凭据保留 | 工作区启动时读取临时 `CNB_TOKEN`，将新子域名上报至 `/ops/register`，Nginx 自动热加载 upstream（约 2 分 13 秒恢复）。 |
| **防休眠看门狗** | 应对 CI 平台定时任务休眠 | 外部独立看门狗脚本监控公网端点，检测到平台休眠时自动调用 OpenAPI 唤醒工作区。 |
| **原生工具调用** | 忠实还原流式函数调用协议 | 毫秒级重组流式 `input_json_delta` 分片，非流式模式下精准聚合输出标准 `tool_calls`。 |
| **动态模型自发现** | 嗅探真实模型 + WorkBuddy 静态目录 | 从上游补全响应中嗅探真实模型标识并置于 `/v1/models` 首位，其余由 WorkBuddy / WorkBuddy-AI 目录补齐，附带上下文、输出、强度与模态元数据。 |
| **终端额度看板** | 命令行即时审计多维资源消耗 | 随包附带 `cnb2api-quota` CLI，以彩色 ANSI 进度条直观呈现 AI Credits、开发核时与 CI 算力配额。 |
| **HTTP 额度端点** | `GET /quota` 对接监控面板 | 带鉴权、短缓存的规范化额度快照；上游错误只回安全分类，绝不透传原始报文。 |

---

## 系统架构与自愈全景

```text
客户端 (OpenAI 客户端 / Claude Code / API 聚合网关)
  │  https://ai.example.com/v1 (固定公网域名，自建 Nginx 中继)
  ▼
https://<动态子域名>-9001.cnb.run (CNB 端口代理，每次开机通过 /ops/register 自动同步)
  │
  ▼
node src/server.mjs (工作区内网 9001 端口，cnb2api 反代服务)
  │  Bearer CNB_TOKEN (平台流水线自动即时签发，CNB 内网)
  ▼
https://api.cnb.cool/<org>/<repo>/-/ai/chat/completions (官方 AI 核心端点)
```

### 自愈生命周期闭环

1. **定时探测自愈**：平台内网流水线定时执行探活任务，检测到工作区处于停止状态时自动发起启动请求。
2. **开机自动注册**：工作区开机后执行启动脚本，提取当前分配的子域名并 POST 发送至中继的 `/ops/register` 端点，Nginx 自动重载 upstream 配置。
3. **外部防休眠兜底**：外部独立看门狗脚本（`cnb-watchdog.sh`）持续巡检固定公网域名，有效防范因平台长期无提交导致的定时任务休眠。

---

## 快速上手

### 1. 部署指引

1. **私有 Fork 仓库**：在 CNB 平台上将本项目 Fork 为**私有仓库**。
2. **配置访问密钥**：在仓库的 `.cnb.yml` 文件中，于 `env:` 块配置自定义的 `PROXY_KEY`（例如通过 `openssl rand -hex 24` 生成）。
3. **启动云端工作区**：在网页端点击“启动云原生开发”。初始化完成后，控制台将输出服务地址 `PROXY_URI=https://<子域名>-9001.cnb.run`。

### 2. curl 调用验证

```bash
curl https://<子域名>-9001.cnb.run/v1/chat/completions \
  -H "Authorization: Bearer your-proxy-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": false
  }'
```

Responses 协议（Codex 等客户端）共用同一密钥与模型：

```bash
curl https://<子域名>-9001.cnb.run/v1/responses \
  -H "Authorization: Bearer your-proxy-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash",
    "input": "你好",
    "stream": false,
    "store": false
  }'
```

设置 `"stream": true` 即可收到 SSE 事件（`response.created`、`response.output_text.delta`、
`response.completed` 等）。去掉 `store:false` 后，返回的 id 可在进程内 TTL 有效期内通过
`previous_response_id` 继续会话。

---

## Claude Code 直连集成

无需借助任何第三方中转，即可将 Anthropic Claude Code 直接接入 CNB DeepSeek 补全端点：

```bash
export ANTHROPIC_BASE_URL="https://ai.example.com"
export ANTHROPIC_AUTH_TOKEN="your-proxy-key"
export ANTHROPIC_MODEL="deepseek-v4.1-flash"

claude -p "请用简练的技术语言解释分布式系统中的 Paxos 共识算法。"
```

---

## 额度与成本测算：如何实现每月 2 亿 Tokens

基于长期线上实测的真实计费数据：

| 资源配额 | 每月免费总量 | 消耗与折算说明 |
| :--- | :--- | :--- |
| **AI Credits** | 基础 500 点，完成新手进阶后最高达 1,166 点 | 每一次补全请求均回传精确扣除的 Credit。结合 Prompt Cache 最高可换算约 2 亿 Tokens/月。 |
| **算力核时** | 1,600 核时（开发与流水线共享池） | 双核工作区整月 30 天 7x24 小时不间断运行仅消耗 1,440 核时，完全落在免费配额内。 |

### 容量测算公式

1. **未缓存基准消耗**：调用 `deepseek-v4.1-flash` 时，全新未命中的 9,000 Tokens 请求约消耗 0.39 Credit（折算约 2.3 万 Tokens / Credit）。
2. **Prompt Cache 缓存折扣**：当请求前缀命中缓存后，单次请求成本降至约 0.01 Credit（享受 30 倍折扣，折算约 70 万 Tokens / Credit）。
3. **典型混合场景推导**：在编程辅助、Claude Code 与多轮 Agent 循环等典型上下文高复用场景下，假设上下文缓存命中率为 90%：
   $$\text{综合成本} = 10\% \times 1 + 90\% \times \frac{1}{30} \approx 13\% \text{ 原价} \implies \approx 17.7\text{ 万 Tokens / Credit}$$
   $$\text{每月总额度} = 1,166\text{ Credits} \times 17.7\text{ 万 Tokens} \approx \mathbf{2.06\text{ 亿 Tokens / 月}}$$

---

## 终端额度看板

无需打开浏览器即可在终端实时审计配额余额与结算明细：

```bash
npm run quota
# 或执行: npx cnb2api-quota
```

```text
  CNB Quota Balance  org-slug

  Credits  ███████▋───────────────────  32%   320.0 / 1,000.0 cr
  Dev      ██████▏─────────────────────  25%   406.4 / 1,600.0 core-h
  CI       █▋──────────────────────────   8%    13.0 / 160.0 core-h

  In-flight (unsettled): 12.0 cr, 0.8 core-h
  Remaining balance:     680.0 cr as of 2026-11-09 08:30:00 UTC
```

- `cnb2api-quota --line`：单行精简模式，便于集成到 Shell 提示符或状态栏。
- `cnb2api-quota --json`：标准 JSON 格式输出，便于外部自动化监控系统收集。

---

## 环境变量与配置项参考

| 环境变量 | 默认值 | 配置说明 |
| :--- | :--- | :--- |
| `PROXY_KEY` | 无（必填） | 客户端通过 Bearer Token 或 `x-api-key` 请求反代网关时的校验密钥。 |
| `CNB_TOKEN` | 无（必填） | CNB 平台内网鉴权令牌，由流水线环境自动注入。 |
| `CNB_REPO_SLUG` | 平台内置 | 上游目标路由格式 `org/repo`，由平台流水线自动填充。 |
| `PROXY_MODELS` | `deepseek-v4.1-flash,glm-5.3-flash,kimi-k3` | 初始兜底模型列表，在尚未嗅探到真实上游标识前用于 `/v1/models`。 |
| `PROXY_MODELS_STATE` | `models-state.json` | 已发现模型名称的持久化存储路径，支持跨工作区重启保留。 |
| `PROXY_MODELS_PROVIDER` | `workbuddy` | 合并的静态目录：`workbuddy`（国内）或 `workbuddy-ai`（国际）。 |
| `PROXY_MODELS_CATALOG` | `1` | `1`=目录与嗅探合并；`strict`=有嗅探时只给嗅探；`0`=不注入目录。 |
| `PROXY_MODELS_CATALOG_FILE` | 无 | 本地插件模型目录 JSON 文件，用于补充或覆盖内置目录。 |
| `PROXY_PORT` | `9001` | 反代网关本地监听端口。 |
| `PROXY_UPSTREAM_TIMEOUT_MS`| `15000` | 上游建立连接与首字节响应超时时间（毫秒）。 |
| `PROXY_IDLE_TIMEOUT_MS` | `300000` | 长连接流式事件空闲超时看门狗阈值（毫秒）。 |
| `PROXY_NEUTRALIZE` | `1` | 出站客户端指纹中性化开关。设为 `0` 时原样透传出站报文。 |
| `PROXY_NEUTRALIZE_AGGRESSIVE`| `0` | 激进品牌词打散开关。 |
| `PROXY_BLOCK_RETRY` | `1` | 11128 阶梯式自动重试：被拒后依次尝试折叠 System 提示词及文本打散。 |
| `PROXY_ENSURE_SYSTEM` | `1` | 自动将 `developer` 角色规范化为 `system` 并将中途提示词前置。 |
| `PROXY_SYNTHETIC_SYSTEM` | `0` | 当请求缺少 System 角色时补充中性占位 System（默认关闭）。 |
| `CNB2API_ALLOW_THINKING` | `1` | 默认放行思考开关（对齐 magpie）；设 `0` 则剥除。代理会兜底抬升 `max_tokens`，但 ≤1024 token 的小请求除外。 |
| `CNB2API_THINKING_MIN_TOKENS` | `32768` | 透传思考时自动抬升 `max_tokens` 的下限。 |
| `CNB2API_THINKING_MAX_TOKENS` | `64000` | 自动抬升的上限；客户端自己给得更大的预算不会被压低。 |
| `PROXY_RESPONSES_TTL_MS` | `21600000` | `/v1/responses` 会话条目的内存存活时间（6 小时）。 |
| `PROXY_RESPONSES_MAX` | `512` | 最多保留的 response 数量。 |
| `PROXY_RESPONSES_MAX_ITEMS` | `256` | 单次 `previous_response_id` 回放的 input/output item 上限。 |
| `PROXY_NORMALIZE_TOOLS` | `1` | 规范化工具 schema、tool_choice 与仅含工具调用的 assistant 轮次；设 `0` 原样透传。 |
| `PROXY_RENAME_TOOL_NAMES` | `0` | 将工具名净化为 `[A-Za-z0-9_-]` 并在回包映射回原名；默认关闭。 |
| `PROXY_REASONING_MERGE` | `1` | 合并流式推理分片（8 KiB / 300 ms / 块结束）。 |
| `PROXY_SIGNATURE_REPLAY` | `1` | 采集并回放 `extra_fields` 推理签名；11159 时免签名重试一次。 |
| `PROXY_SIGNATURE_MAX` / `PROXY_SIGNATURE_TTL_MS` | `2048` / `21600000` | 内存签名缓存的条数与有效期上限（2048 轮 / 6 小时）。 |
| `PROXY_QUOTA_CACHE_MS` | `180000` | `GET /quota` 缓存时间（3 分钟，对齐 magpie 用量刷新周期）。 |
| `PROXY_QUOTA_BASE` | `https://api.cnb.cool` | 计费 API 基址；仅私有部署/测试时覆盖。 |
| `PROXY_ANTHROPIC_MEDIA` | `1` | 将 Anthropic 图片/文档块真实转为 OpenAI content part；设 `0` 回到文本占位符。 |
| `PROXY_RESPONSES_MEDIA` | `1` | 将 Responses `input_image` / `input_file` 真实转为 chat content part。 |
| `PROXY_SHAPE_FIX` | `1` | 上提内嵌 system、修复工具调用配对、补 stub tools、归一 effort/display。 |
| `PROXY_TOOL_ID_SAFE` | `1` | 工具 ID 净化为 `[A-Za-z0-9_-]`，不安全 ID 编码为 `mp_…` 并在响应中还原。 |
| `PROXY_REASONING_FIELD` | `1` | 将 `reasoning_content` / `reasoning_details` 折叠为上游认的 `reasoning`。 |
| `PROXY_STRIP_EMPTY_TOOLS` | `1` | 剔除会让 OpenAI 兼容客户端误判推理块结束的空 `tool_calls: []` 增量。 |
| `PROXY_USAGE_DETAILS` | `1` | 上游提供时输出缓存读写与推理 token 明细。 |
| `PROXY_ANTHROPIC_PING_MS` | `15000` | Messages SSE 周期 ping 间隔；`0` 表示只保留首个 ping。 |
| `PROXY_MODEL_META` | 无 | 模型能力 JSON 映射，如 `{"deepseek-v4.1-flash":{"context_window":1000000,"max_output_tokens":8192}}`。 |
| `PROXY_MODEL_META_FILE` | 无 | 同结构 JSON 文件路径，优先于 `PROXY_MODEL_META`。 |
| `PROXY_CONTEXT_ESTIMATE` | `1` | 为 `message_start` / `count_tokens` 估算输入 token；设 `0` 时报 0。 |
| `PROXY_CONTEXT_ERROR_HINT` | `1` | 将 prompt-too-long 转为结构化 `context_length_exceeded` 并嗅探上限。 |
| `PROXY_ERROR_DETAILS` | `1` | 在错误 envelope 中安全保留上游 `requestId`/`param`/`code`。 |
| `PROXY_SHAPE_MEMORY` | `1` | 记住被明确拒绝的请求形状，后续请求自动剥离。 |
| `PROXY_SHAPE_MEMORY_TTL_MS` / `_MAX` | `21600000` / `256` | 形状记忆的有界容量与有效期（6 小时 / 256 条）。 |
| `PROXY_CREDIT_RATE` | `23000` | `/usage` Credit 粗估使用的 tokens/credit。 |
| `PROXY_MODEL_1M_SUFFIX` | `1` | 为 ≥1M 上下文模型同时广告原始 id 与 `[1m]` 别名（转发时去掉后缀）；设 `0` 只保留原始 id。 |
| `REGISTER_URL` | 无（可选） | 动态域名自注册中继端点地址（`/ops/register`）。 |
| `REG_TOKEN` | 无（可选） | 动态域名自注册通信鉴权凭据。 |

---

## 常见问题解答

**为什么模型列表包含 GLM 与 Kimi？**  
上游 CNB 网关没有模型列表接口。补全响应中嗅探到的真实模型会排在 `/v1/models` 首位，其余由参照 WorkBuddy / WorkBuddy-AI 插件整理的静态目录补齐，并附带已知的上下文、输出、强度与模态元数据；未知能力一律省略而非猜测。可用 `PROXY_MODELS_PROVIDER=workbuddy-ai` 切换国际目录，`PROXY_MODELS_CATALOG=strict` 只暴露嗅探到的模型，或用 `PROXY_MODELS_CATALOG_FILE` 加载本地插件目录。

**原生工具调用与流式 Function Calling 是否得到支持？**  
全面支持。流式模式下支持 `input_json_delta` 分片的实时还原与组装；非流式模式下精确返回标准的 OpenAI `tool_calls` 结构体。

**出站中性化机制如何化解 11128 错误？**  
上游网关对 `system` 与 `assistant` 提示词内容执行严格的客户端指纹模糊匹配。CNB2API 通过三层机制有效应对：首先对已知特征短语执行等价改写并对特定品牌词插入零宽空格；其次将新型 `developer` 角色平滑归一为 `system`；最后在遭遇 HTTP 400/11128 拦截时，触发自动重试阶梯将系统提示词折叠至用户首条消息。

**为什么模型不思考 / 看不到推理内容？**  
思考开关（`reasoning_effort`、`thinking`、`enable_thinking` 等）默认放行，对齐 magpie/WorkBuddy 按模型默认 effort 发起思考的行为。代理会把 `max_tokens` 抬到 `CNB2API_THINKING_MIN_TOKENS`（默认 32k），并把 Anthropic 的 `thinking.budget_tokens` 折进该预算；客户端自己给得更大的预算原样保留。预算 ≤1024 token 的标题/分类请求会保护性地剥除思考开关，避免推理吃光正文。设置 `CNB2API_ALLOW_THINKING=0` 可回到旧的默认剥除行为。

**`/v1/responses` 的会话能跨重启保留吗？**  
不能。`previous_response_id` 由进程内 LRU + TTL + 条目上限维护（`PROXY_RESPONSES_*`），工作区回收即自然清空；提示词文本不会落盘。`store:false` 返回的 id 之后无法回放。

**工具 schema 规范化与推理签名回放做了什么？**  
把上游不认的 JSON Schema 形状（根 union、tuple、无类型 enum、布尔 schema 等）收敛为可接受形式；工具名改写默认关闭。回复里的推理签名（`delta.extra_fields`）会挂到下一轮匹配的 assistant 消息上，遇到 11159 则去掉签名重试一次。分别可用 `PROXY_NORMALIZE_TOOLS=0` / `PROXY_SIGNATURE_REPLAY=0` 关闭。

**监控能否通过 HTTP 读取额度？**  
可以。`GET /quota`（同一 `PROXY_KEY`）返回规范化后的 Credits / 核时快照，带短缓存；原始 CNB 错误体不会外泄。

**真实媒体转发一定成功吗？**  
尽力而为：图片按 OpenAI `image_url` part 发送，文本文档按文本发送；非文本文档降级为带说明的文本，因为 CNB chat 端点没有通用文件 part。若上游拒绝，沿用现有错误分类与重试阶梯；可用 `PROXY_ANTHROPIC_MEDIA=0` / `PROXY_RESPONSES_MEDIA=0` 回到占位符。

**Claude Code 显示的上下文百分比准确吗？**  
Messages 适配器在 `message_start` 用零依赖启发式估算输入 token，在 `message_delta` 用上游真实 `prompt_tokens` 回填；`/v1/models` 也会在配置或嗅探到上限后暴露 `context_window`。估算只用于显示与审计，不参与计费。

**提示词超长时会发生什么？**  
网关返回结构化 `context_length_exceeded` 错误，包含 `model`、`used`、`limit` 与安全的 `request_id`，客户端可据此提示压缩会话，而不是只显示一个含义不明的 400。嗅探到的上限会用于后续 `/v1/models` 响应。

**使用本项目是否违反平台规范？**  
完全合规。CNB2API 完全运行在用户自有合规工作区中，调用公开的平台端点，使用平台签发的流水线临时凭证，严格在组织已分配的合法配额内运行。

---

## 参与贡献与许可证

欢迎提交 Issue 与 Pull Request。在提交改动前，请确保全量测试套件执行通过：

```bash
node --test test/*.test.mjs
```

本项目采用 [MIT License](LICENSE) 开源协议。
