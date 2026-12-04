// context.js —— 上下文组成估算（本地纯计算，不发起任何网络请求）。
//
// 算法移植自 dsh-context（bowenliang123/dsh-context，Apache-2.0）的 shared/estimate.ts
// 与 shared/categories.ts 中的「字符数/4 + 角色开销」启发式及组成分类思路。
// 详见 THIRD_PARTY_NOTICES.md。
//
// 说明：这是与 DSH 内置 Token 计量器同口径的「估算」，非服务商精确计费值。
// dsh-context 的 inject / skill 分类依赖 DSH 内部投影；OpenAI messages 无此语义，
// 因此本模块只输出可映射的五类：system / tools / user / assistant / tool。

const CHARS_PER_TOKEN = 4;
const ROLE_OVERHEAD = 4;
const BLOCK_OVERHEAD = 4;

const CATEGORIES = ["system", "tools", "user", "assistant", "tool"];
const CATEGORY_LABELS = {
  system: "系统提示词",
  tools: "工具定义",
  user: "用户输入",
  assistant: "助手消息",
  tool: "工具结果",
};

/** 文本内容 token 估算：ceil(字符数/4) + 块开销。 */
function estimateText(value) {
  if (typeof value !== "string" || value.length === 0) return 0;
  return Math.ceil(value.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

/** 将消息 content 归一为可计量的文本（字符串 / content blocks）。 */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let chars = 0;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
      continue;
    }
    // 图片等非文本块：用其 JSON 长度做粗估，与 dsh-context 的 estimateSystemContent 一致。
    try {
      const json = JSON.stringify(block);
      if (typeof json === "string") chars += json.length;
    } catch {
      // 忽略无法序列化的块
    }
  }
  return "x".repeat(chars); // 复用 estimateText 的 ceil(len/4)+开销口径
}

const ROLE_TO_CATEGORY = {
  system: "system",
  developer: "system",
  user: "user",
  assistant: "assistant",
  tool: "tool",
  function: "tool",
};

/** 对单条消息做分类与 token 估算。 */
function classifyMessage(msg) {
  const role = typeof msg?.role === "string" ? msg.role : "unknown";
  const category = ROLE_TO_CATEGORY[role] ?? "user";
  const text = contentText(msg?.content);
  const tokens = estimateText(text) + ROLE_OVERHEAD;
  return { role, category, tokens };
}

/**
 * 分析 OpenAI 兼容 messages 的上下文组成。
 * @param {{messages?: unknown, tools?: unknown}} input
 * @returns {{ok: true, object: string, estimated: true, method: string,
 *            totalTokens: number, categories: Array, messages: Array,
 *            note: string}}
 */
export function analyzeContext(input) {
  const rawMessages = Array.isArray(input?.messages) ? input.messages : [];

  const totals = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  const details = [];
  for (const msg of rawMessages) {
    const { role, category, tokens } = classifyMessage(msg);
    totals[category] += tokens;
    details.push({ role, category, tokens });
  }

  // tools（function calling 定义）单独估算，归入 tools 类。
  const tools = Array.isArray(input?.tools) ? input.tools : [];
  let toolsTokens = 0;
  for (const tool of tools) {
    try {
      const json = JSON.stringify(tool);
      if (typeof json === "string") toolsTokens += estimateText(json);
    } catch {
      // 忽略无法序列化的工具定义
    }
  }
  totals.tools += toolsTokens;

  const totalTokens = CATEGORIES.reduce((sum, c) => sum + totals[c], 0);
  const categories = CATEGORIES.map((key) => ({
    key,
    label: CATEGORY_LABELS[key],
    tokens: totals[key],
    share: totalTokens > 0 ? Number((totals[key] / totalTokens).toFixed(4)) : 0,
  }));

  return {
    ok: true,
    object: "context.composition",
    estimated: true,
    method: "chars/4 + role/block overhead",
    messageCount: details.length,
    toolCount: tools.length,
    totalTokens,
    categories,
    messages: details,
    note: "启发式估算，非服务商精确计费值；比例按估算 token 计算。",
  };
}

// ---------------------------------------------------------------------------
// 会话指纹（伪会话 ID）
//
// OpenAI chat/completions 是无状态协议，请求体里没有 conversation_id；WorkBuddy
// 的会话 ID 只存在其本地日志，不随请求下发。因此网关无法拿到真实会话边界。
//
// 这里用「system/developer 消息 + 首条 user 消息」的文本做稳定哈希，作为会话的
// 近似标识：同一任务的多轮工具调用中这两部分保持不变 → 指纹稳定；不同任务即便
// system 相同，首条问题通常不同 → 可区分。这是启发式近似，不是精确会话 ID。
//
// 隐私：只输出 12 位十六进制哈希，绝不保存参与哈希的文本原文。
// ---------------------------------------------------------------------------

/** 32 位 FNV-1a 稳定哈希（无依赖、跨进程一致）。 */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 由 messages 生成伪会话 ID。
 * @returns {string|null} 形如 "s-a1b2c3d4e5f6" 的短哈希；无可指纹内容时返回 null。
 */
export function sessionFingerprint(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const parts = [];
  for (const msg of messages) {
    const role = typeof msg?.role === "string" ? msg.role : "";
    if (role === "system" || role === "developer") {
      parts.push(`r:${role}:${contentText(msg?.content)}`);
    } else if (role === "user") {
      parts.push(`r:user:${contentText(msg?.content)}`);
      break; // 只取首条 user，避免把后续轮次纳入导致指纹漂移
    }
  }
  if (parts.length === 0) return null;
  return `s-${fnv1a(parts.join("\u0000")).toString(16).padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// 请求历史环形缓冲（供 /v1/context/history 与 JoyinCode 页面使用）。
// 隐私边界：只保留 token 统计、分类、模型、耗时与状态，不保存任何 prompt / 回复原文。
// 纯内存，进程重启即清空；容量有界，超出后丢弃最旧记录。
// ---------------------------------------------------------------------------

const DEFAULT_HISTORY_LIMIT = 500;
const history = [];
let historyLimit = DEFAULT_HISTORY_LIMIT;
let detailEnabled = true;
let seq = 0;

/**
 * 配置历史容量与原文保存（插件启动时调用）。
 * 传 0/false 表示关闭记录。detail 传 false 表示只统计、不保存原文。
 */
export function configureHistory(limit, detail = true) {
  detailEnabled = detail !== false && detail !== 0 && detail !== "false";
  if (!detailEnabled) {
    for (const h of history) delete h.detail;
  }
  if (limit === false || limit === 0) {
    historyLimit = 0;
    history.length = 0;
    return;
  }
  const n = Number(limit);
  historyLimit = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 5000) : DEFAULT_HISTORY_LIMIT;
  if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
}

/** 清空历史（管理端点可用）。 */
export function clearHistory() {
  history.length = 0;
  seq = 0;
}

/**
 * 记录一次补全请求。body 为已解析的 OpenAI 请求体。
 * 统计字段始终记录；原文仅在 detailEnabled 时按配置保存，列表端点不下发。
 * outcome.error 为失败摘要（上游状态码 / 错误码 / 消息），仅统计用，不含 prompt 原文。
 */
export function recordRequest(body, outcome = {}) {
  if (historyLimit === 0 || !body || typeof body !== "object") return null;
  try {
    const analysis = analyzeContext(body);
    const entry = {
      seq: ++seq,
      at: new Date().toISOString(),
      sessionId: sessionFingerprint(body.messages),
      model: typeof body.model === "string" ? body.model : null,
      messageCount: analysis.messageCount,
      toolCount: analysis.toolCount,
      totalTokens: analysis.totalTokens,
      categories: analysis.categories.map((c) => ({ key: c.key, tokens: c.tokens, share: c.share })),
      status: outcome.status ?? null,
      durationMs: outcome.durationMs ?? null,
      stream: body.stream === true,
      hasDetail: detailEnabled,
      // 失败摘要：网关侧判断的错因（network / upstream_status / stream）+ 上游原始代码与消息。
      // 成功请求为 null，列表里据此快速筛出异常。
      error: normalizeError(outcome.error),
    };
    // 可选：保存请求原文，供 /v1/context/detail 按需读取。仅在开启时写入。
    if (detailEnabled) {
      entry.detail = {
        messages: Array.isArray(body.messages) ? body.messages : [],
        tools: Array.isArray(body.tools) ? body.tools : [],
      };
    }
    history.push(entry);
    if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
    return entry;
  } catch {
    // 记录失败不得影响请求本身
    return null;
  }
}

/** 归一化错误摘要，限制字段长度，避免异常体撑爆环形缓冲。 */
function normalizeError(err) {
  if (!err || typeof err !== "object") return null;
  const cut = (v, n) => (typeof v === "string" && v ? v.slice(0, n) : null);
  const out = {
    status: typeof err.status === "number" ? err.status : null,
    code: cut(err.code, 64),
    type: cut(err.type, 64),
    message: cut(err.message, 300),
  };
  return out.status === null && !out.code && !out.type && !out.message ? null : out;
}

/**
 * 读取单条请求的完整上下文详情（按需调用，不随列表下发）。
 * @param {number|string} seq 请求的序列号
 * @returns {{ok: true, object: string, seq: number, at: string, sessionId: string|null,
 *            categories: Array, messages: Array, tools: Array, toolCount: number,
 *            totalTokens: number, estimated: boolean}|null}
 */
export function getHistoryDetail(seq) {
  const target = Number(seq);
  if (!Number.isFinite(target)) return null;
  const hit = history.find((h) => h.seq === target);
  if (!hit) return null;
  const detail = hit.detail;
  if (!detail) return { ok: false, seq: target, error: "该记录未保存原文（detail 未开启或历史已重置）" };
  const analysis = analyzeContext({ messages: detail.messages, tools: detail.tools });
  return {
    ok: true,
    object: "context.detail",
    estimated: true,
    seq: hit.seq,
    at: hit.at,
    sessionId: hit.sessionId,
    model: hit.model,
    status: hit.status,
    durationMs: hit.durationMs,
    error: hit.error ?? null,
    totalTokens: hit.totalTokens,
    messageCount: analysis.messageCount,
    toolCount: analysis.toolCount,
    categories: analysis.categories,
    messages: detail.messages,
    tools: detail.tools,
    note: "原文为网关透传的原始请求，可能含系统提示词/工具定义/用户数据；仅本机可读取。token 为启发式估算。",
  };
}

/**
 * 读取历史快照（最新在前）。列表只含统计信息，不含原文。
 * @param {number} limit 返回条数上限
 */
export function listHistory(limit = 100) {
  const n = Math.max(0, Math.min(Math.floor(Number(limit) || 100), 1000));
  // 列表剥离原文 detail，仅返回统计字段（点开详情时按需拉取）。
  const slice = history.slice(-n).reverse().map(({ detail, ...rest }) => rest);
  const count = history.length;
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  const sessions = new Map();
  const byStatus = {};
  const failures = [];
  let totalTokens = 0;
  let totalDuration = 0;
  let timed = 0;
  for (const h of history) {
    totalTokens += h.totalTokens;
    for (const c of h.categories) byCategory[c.key] = (byCategory[c.key] ?? 0) + c.tokens;
    if (typeof h.durationMs === "number") {
      totalDuration += h.durationMs;
      timed += 1;
    }
    const st = h.status ?? "none";
    byStatus[st] = (byStatus[st] ?? 0) + 1;
    if (h.error) failures.push({ seq: h.seq, at: h.at, model: h.model, status: h.status, error: h.error });
    const key = h.sessionId ?? "(unknown)";
    let s = sessions.get(key);
    if (!s) {
      s = { id: key, requests: 0, tokens: 0, firstAt: h.at, lastAt: h.at };
      sessions.set(key, s);
    }
    s.requests += 1;
    s.tokens += h.totalTokens;
    s.lastAt = h.at;
  }
  const bySession = [...sessions.values()].sort((a, b) => b.requests - a.requests);
  return {
    ok: true,
    object: "context.history",
    estimated: true,
    enabled: historyLimit > 0,
    capacity: historyLimit,
    detailEnabled,
    count,
    summary: {
      totalTokens,
      avgTokens: count > 0 ? Number((totalTokens / count).toFixed(1)) : 0,
      avgDurationMs: timed > 0 ? Number((totalDuration / timed).toFixed(1)) : null,
      byCategory,
      byStatus,
      failureCount: failures.length,
      recentFailures: failures.slice(-10).reverse(),
      sessionCount: sessions.size,
      bySession,
    },
    sessionNote: "会话 ID 为 system+首条 user 消息的稳定哈希，是无状态协议下的近似标识，非精确会话边界。",
    data: slice,
    note: "列表仅统计 token/分类/模型/耗时，不含原文；点开某条后按 seq 拉取详情。进程重启后清空。",
  };
}
