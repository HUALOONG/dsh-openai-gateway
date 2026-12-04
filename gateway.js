// gateway.js —— OpenAI 兼容端点处理。
//   POST /v1/chat/completions  流式 / 非流式
//   GET  /v1/models            通过 DSH llm seam 枚举模型
//   GET  /v1/info              运行状态与监听端口（本插件核心差异化能力）
import { json, requestBody } from "./util.js";
import { resolveProvider, buildUpstreamRequest, providerFamily, envModels, fetchUpstream } from "./providers.js";
import { countKeys } from "./auth.js";
import { analyzeContext, recordRequest, listHistory, clearHistory, getHistoryDetail } from "./context.js";

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return String(text).slice(0, 2000);
  }
}

/** 流式转发时两个 chunk 之间的最大间隔；超过即视为上游停摆。 */
const STREAM_IDLE_TIMEOUT_MS = 120_000;
/** 最多尝试次数（含首次）。 */
const MAX_ATTEMPTS = 4;
/** 可重放的上游状态码：均为「请求未被受理」语义，出现在响应头阶段，重放安全。 */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
/** Retry-After 上限：上游动辄要求 30–60s，同步接口等不起，超过就按本地退避走。 */
const RETRY_AFTER_CAP_MS = 10_000;
/** 重试总预算：超过后不再重试，避免「4 × 30s」拖成 120s 让调用方干等。 */
const RETRY_BUDGET_MS = 45_000;

/** 退避基准序列（毫秒），按尝试次数取，末位复用。 */
const BACKOFF_STEPS = [500, 1_500, 3_000];

/**
 * 是否为连接层瞬时故障（响应头之前失败），可安全重放请求。业务 HTTP 错误不在此列。
 * 覆盖：对端 RST / 连接被拒 / 建连或首字节超时 / 半开连接被复用（socket hang up）。
 */
function isRetryableNetworkError(err) {
  if (!err) return false;
  // 客户端主动取消不重试；本端超时由 fetchUpstream 抛 ETIMEDOUT，不走这个分支。
  if (err.name === "AbortError") return false;
  const code = String(err?.cause?.code ?? err?.code ?? "");
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)$/i.test(code)) {
    return true;
  }
  const msg = `${err?.message ?? ""} ${err?.cause?.message ?? ""}`;
  return /socket hang up|fetch failed|premature close|terminated|上游建连超时|上游首字节超时/i.test(msg);
}

/** 可中断的退避等待，abort 时立即返回。 */
function backoff(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * 计算第 attempt 次失败后的等待时长：本地退避 × 抖动，并尊重上游 Retry-After。
 * 抖动用于错开同一时刻的重试，避免多路请求再次挤在同一瞬间打回上游。
 */
function retryDelay(attempt, retryAfterHeader) {
  const base = BACKOFF_STEPS[Math.min(attempt - 1, BACKOFF_STEPS.length - 1)];
  const hinted = parseRetryAfter(retryAfterHeader);
  const wait = hinted !== null ? Math.min(hinted, RETRY_AFTER_CAP_MS) : base;
  return wait + Math.floor(Math.random() * 250);
}

/** 解析 Retry-After（秒数或 HTTP 日期）。无法解析返回 null。 */
function parseRetryAfter(raw) {
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}

/** 从上游错误响应体里提取结构化错误信息，便于事后定位。 */
function upstreamErrorInfo(status, text) {
  const parsed = safeJson(text);
  const err = parsed && typeof parsed === "object" ? (parsed.error ?? parsed) : null;
  const pick = (v) => (typeof v === "string" && v ? v.slice(0, 300) : null);
  return {
    status: status ?? null,
    code: pick(err?.code) ?? pick(parsed?.code),
    type: pick(err?.type) ?? pick(parsed?.type),
    message: pick(err?.message) ?? pick(parsed?.message) ?? (typeof parsed === "string" ? pick(parsed) : null),
  };
}

/** 补齐 llm seam 未返回的上下文/输出上限（来自 JoyinCode 注入的模型目录）。 */
function metaOf(id) {
  const hit = envModels().find((m) => m?.id === id);
  if (!hit) return {};
  const ctx = hit.context ?? hit.contextWindow ?? hit.maxInputTokens;
  const out = hit.output ?? hit.maxTokens ?? hit.maxOutputTokens;
  return {
    ...(ctx ? { context_window: ctx } : {}),
    ...(out ? { max_output_tokens: out } : {}),
  };
}

/** 通过 DSH llm seam 枚举所有 provider 的物化模型；seam 不可用时退回配置列表。 */
async function collectModels({ settings, llm }) {
  const data = [];
  const seen = new Set();
  const byProvider = {};

  if (llm && typeof llm.listProviders === "function") {
    try {
      const providers = await llm.listProviders();
      for (const p of providers) {
        let models = [];
        try {
          models = await llm.listModels(p.id);
        } catch {
          models = [];
        }
        for (const m of models) {
          if (!m?.id || seen.has(m.id)) continue;
          seen.add(m.id);
          byProvider[p.id] = (byProvider[p.id] ?? 0) + 1;
          data.push({
            id: m.id,
            object: "model",
            created: 0,
            owned_by: p.id,
            name: m.name ?? m.id,
            ...(m.contextWindow ? { context_window: m.contextWindow } : {}),
            ...(m.maxTokens ? { max_output_tokens: m.maxTokens } : {}),
            ...metaOf(m.id),
          });
        }
      }
      if (data.length > 0) return { data, byProvider };
    } catch {
      // seam 枚举失败，走配置兜底
    }
  }

  const providers = settings?.providers ?? settings ?? {};
  for (const [providerId, cfg] of Object.entries(providers)) {
    const models = Array.isArray(cfg?.models) ? cfg.models : [];
    for (const m of models) {
      const id = typeof m === "string" ? m : m?.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      byProvider[providerId] = (byProvider[providerId] ?? 0) + 1;
      data.push({
        id,
        object: "model",
        created: 0,
        owned_by: providerId,
        name: (typeof m === "object" && m?.name) || id,
        ...(typeof m === "object" ? metaOf(id) : {}),
      });
    }
  }
  return { data, byProvider };
}

/** GET /v1/models */
export async function handleListModels(req, res, ctx) {
  if (req.method !== "GET") return json(res, 405, { error: { message: "Method not allowed" } });
  const { data } = await collectModels(ctx);
  json(res, 200, { object: "list", data });
}

/** POST /v1/chat/completions */
export async function handleChatCompletions(req, res, { settings, credentials }) {
  if (req.method !== "POST") return json(res, 405, { error: { message: "Method not allowed" } });

  let body;
  try {
    body = await requestBody(req);
  } catch {
    return json(res, 400, { error: { message: "请求体解析失败或非 JSON" } });
  }

  const model = body?.model;
  if (!model) return json(res, 400, { error: { message: "缺少 model 字段" } });
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return json(res, 400, { error: { message: "缺少 messages 字段" } });
  }

  // 请求历史：在 finish 时统一记录（覆盖所有返回路径），带状态码与耗时。
  // 只记录统计信息，不保存消息原文。失败时额外记下上游错误摘要（5xx 事后定位全靠它）。
  const startedAt = Date.now();
  let recorded = false;
  let failure = null;
  const recordOnce = (status) => {
    if (recorded) return;
    recorded = true;
    try {
      recordRequest(body, { status, durationMs: Date.now() - startedAt, error: failure });
    } catch {
      // 记录失败不影响响应
    }
  };
  if (typeof res.on === "function") {
    res.on("finish", () => recordOnce(res.statusCode ?? null));
    res.on("close", () => recordOnce(res.statusCode ?? null));
  }

  const provider = resolveProvider(settings, model);
  if (!provider) {
    return json(res, 404, {
      error: {
        message: `未在 DSH 中找到模型 ${model} 的归属 provider`,
        hint: "GET /v1/models 查看可用模型",
      },
    });
  }

  const controller = new AbortController();
  // 仅在客户端真正断开时 abort；"close" 在请求体读完后也会触发。
  req.on("aborted", () => controller.abort());
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });

  const upstream = await buildUpstreamRequest({
    providerId: provider.providerId,
    cfg: provider.cfg,
    credentials,
    openaiBody: body,
    signal: controller.signal,
  });
  if (upstream.unsupported) {
    return json(res, 501, { error: { message: upstream.message } });
  }

  // 重试策略（响应头之前，请求尚未被受理，重放安全）：
  //   · 连接层瞬时故障（ECONNRESET / socket hang up / 首字节超时）
  //   · 上游 429 / 5xx 限流与过载
  // 上游返回 4xx 业务错误时立即透传，不重试。总耗时有预算上限，避免拖到调用方超时。
  const deadline = startedAt + RETRY_BUDGET_MS;
  let upstreamRes;
  let lastErr;
  let attempts = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    try {
      // 分阶段超时（建连/首字节）由 fetchUpstream 内部承担，这里只管重试节奏。
      upstreamRes = await fetchUpstream(upstream.url, { ...upstream.init, signal: controller.signal });
      lastErr = undefined;

      if (upstreamRes.ok) break;

      // 非 2xx：判断是否值得重试。可重试的错误码此刻响应体尚未消费，直接丢弃后重放。
      if (RETRYABLE_STATUS.has(upstreamRes.status) && attempt < MAX_ATTEMPTS) {
        const retryAfter = upstreamRes.headers.get("retry-after");
        const status = upstreamRes.status;
        // 显式释放本次响应体，避免 socket 被悬挂占用。
        await upstreamRes.body?.cancel().catch(() => {});
        upstreamRes = undefined;
        lastErr = new Error(`upstream HTTP ${status}`);
        lastErr.upstreamStatus = status;
        const wait = retryDelay(attempt, retryAfter);
        if (Date.now() + wait > deadline) break;
        await backoff(wait, controller.signal);
        if (controller.signal.aborted) break;
        continue;
      }
      // 不可重试或已达上限：保留 upstreamRes 交给下游统一处理。
      break;
    } catch (err) {
      if (controller.signal.aborted) {
        if (!res.headersSent && !res.writableEnded) {
          json(res, 499, { error: { message: "客户端已取消请求" } });
        }
        return;
      }
      lastErr = err;
      upstreamRes = undefined;
      if (attempt < MAX_ATTEMPTS && isRetryableNetworkError(err)) {
        const wait = retryDelay(attempt, null);
        if (Date.now() + wait > deadline) break;
        await backoff(wait, controller.signal);
        if (controller.signal.aborted) {
          if (!res.headersSent && !res.writableEnded) {
            json(res, 499, { error: { message: "客户端已取消请求" } });
          }
          return;
        }
        continue;
      }
      break;
    }
  }

  if (!upstreamRes) {
    // 走到这里说明全部尝试都失败在响应头之前。区分「连接层故障」与「上游可重试状态码」。
    const status = lastErr?.upstreamStatus ?? null;
    const message = status
      ? `上游持续返回 HTTP ${status}（已重试 ${attempts} 次）`
      : `上游请求失败：${lastErr?.message ?? lastErr}`;
    failure = {
      status,
      code: status ? `upstream_${status}` : String(lastErr?.cause?.code ?? lastErr?.code ?? "NETWORK_ERROR"),
      type: status ? "upstream_status" : "network",
      message,
    };
    return json(res, status ?? 502, {
      error: {
        message,
        provider: provider.providerId,
        family: upstream.family,
        attempts,
        hint: status === 429 || status === 503 ? "上游容量不足，请稍后重试或切换模型" : undefined,
      },
    });
  }

  if (!upstreamRes.ok) {
    const text = await upstreamRes.text().catch(() => "");
    failure = upstreamErrorInfo(upstreamRes.status, text);
    return json(res, upstreamRes.status, {
      error: {
        message: `上游错误（HTTP ${upstreamRes.status}）`,
        provider: provider.providerId,
        detail: safeJson(text),
      },
    });
  }

  const stream = Boolean(body.stream);
  res.writeHead(200, {
    "content-type": stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-gateway-provider": provider.providerId,
  });

  if (!stream) {
    const text = await upstreamRes.text();
    res.end(text);
    return;
  }

  // 流式转发：两 chunk 之间超过 STREAM_IDLE_TIMEOUT_MS 视为上游停摆，主动断开并记下原因。
  // 此时响应头已发出，无法改状态码，但历史上会留下 truncated 标记，避免「静默截断」。
  let idleTimer = null;
  try {
    for await (const chunk of upstreamRes.body) {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        failure = { status: 200, code: "STREAM_IDLE_TIMEOUT", type: "stream", message: `上游流式停顿超过 ${STREAM_IDLE_TIMEOUT_MS / 1000}s` };
        upstreamRes.body?.cancel().catch(() => {});
      }, STREAM_IDLE_TIMEOUT_MS);
      res.write(chunk);
    }
  } catch {
    // 客户端断开或上游中断，controller 已 abort
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
  res.end();
}

/**
 * POST /v1/context —— 上下文组成估算（本地纯计算，不访问上游）。
 * 接收 { messages, tools? }，返回 system/tools/user/assistant/tool 五类的
 * 估算 token 与占比。鉴权与补全端点一致（由 index.js 的 handler 负责）。
 */
export async function handleContext(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: { message: "Method not allowed" } });

  let body;
  try {
    body = await requestBody(req);
  } catch {
    return json(res, 400, { error: { message: "请求体解析失败或非 JSON" } });
  }
  if (!Array.isArray(body?.messages)) {
    return json(res, 400, { error: { message: "缺少 messages 数组" } });
  }

  json(res, 200, analyzeContext(body));
}

/**
 * GET /v1/context/history —— 请求历史洞察（本机免鉴权，与 /v1/info 同策略）。
 * 供 JoyinCode 内嵌页面同源拉取。只含统计信息，不含消息原文。
 */
export async function handleContextHistory(req, res, { meta } = {}) {
  if (req.method !== "GET") return json(res, 405, { error: { message: "Method not allowed" } });
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const limit = Number(url.searchParams.get("limit") ?? 100);
  const result = listHistory(limit);
  // 带上插件元信息，便于页面判断来源与固定端口别名状态。
  json(res, 200, { ...result, alias: meta?.alias ?? null });
}

/** DELETE /v1/context/history —— 清空历史（仅本机）。 */
export async function handleContextHistoryDelete(req, res) {
  if (req.method !== "DELETE") return json(res, 405, { error: { message: "Method not allowed" } });
  clearHistory();
  json(res, 200, { ok: true, cleared: true });
}

/**
 * GET /v1/context/detail?seq=N —— 按 seq 拉取单条请求的完整上下文原文（本机）。
 * 不随历史列表下发，点开某条时按需读取；避免轮询时传输大体积原文。
 */
export async function handleContextDetail(req, res) {
  if (req.method !== "GET") return json(res, 405, { error: { message: "Method not allowed" } });
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const seq = url.searchParams.get("seq");
  if (seq === null || seq === "" || !Number.isFinite(Number(seq))) {
    return json(res, 400, { error: { message: "缺少有效的 seq 参数" } });
  }
  const detail = getHistoryDetail(seq);
  if (!detail) return json(res, 404, { error: { message: `未找到 seq=${seq} 的记录` } });
  if (detail.ok === false) return json(res, 409, detail);
  json(res, 200, detail);
}

/**
 * GET /v1/info —— 运行状态与监听端口。
 * 这是"显示监听端口"的核心：直接读取 DSH WebServer 的 host/port/protocol。
 * 本机访问无需密钥；非本机访问需 Bearer 密钥。
 */
export async function handleInfo(req, res, ctx) {
  if (req.method !== "GET") return json(res, 405, { error: { message: "Method not allowed" } });

  const { webServer, credentials, settings, llm, meta } = ctx;

  const host = webServer?.host ?? "127.0.0.1";
  const port = webServer?.port ?? null;
  // webServer.protocol 形如 "http:"（URL.protocol 风格），展示时去掉尾冒号。
  const protocol = String(webServer?.protocol ?? "http").replace(/:$/, "");
  let origin = null;
  try {
    origin = typeof webServer?.getOrigin === "function" ? webServer.getOrigin() : null;
  } catch {
    origin = null;
  }
  if (!origin && port) origin = `${protocol}://${host}:${port}`;

  const { data, byProvider } = await collectModels({ settings, llm });
  let keyCount = 0;
  try {
    keyCount = await countKeys(credentials);
  } catch {
    keyCount = 0;
  }

  // 固定端口别名（由 index.js 维护）。就绪时优先推荐它 —— 不随 DSH 重启漂移。
  const aliasInfo = meta?.alias ?? { enabled: false, status: "disabled", port: null, baseURL: null };
  const dshBaseURL = origin ? `${origin}/v1` : null;
  const recommendedBaseURL = aliasInfo.status === "listening" ? aliasInfo.baseURL : dshBaseURL;

  json(res, 200, {
    ok: true,
    plugin: {
      name: meta?.name ?? "@joyin/dsh-openai-gateway",
      version: meta?.version ?? "0.0.0",
      kind: "dsh-desktop-plugin",
    },
    listening: {
      protocol,
      host,
      port,
      displayPort: port,
      origin,
      baseURL: dshBaseURL,
      note: port
        ? "端口由 DSH 启动时动态分配（JoyinCode 固定传 --port 0），重启后会变化。外部工具请优先使用 alias。"
        : "尚未取得端口信息（WebServer 未就绪）。",
    },
    alias: {
      ...aliasInfo,
      note:
        aliasInfo.status === "listening"
          ? "固定端口别名已就绪，可长期写死；DSH 重启不影响。"
          : aliasInfo.status === "occupied"
            ? "固定端口被其它进程占用，别名未生效；请改 config.fixedPort 或释放该端口。"
            : "固定端口别名未启用。",
    },
    recommendedBaseURL,
    endpoints: [
      { method: "POST", path: "/v1/chat/completions", auth: "bearer", description: "OpenAI 兼容对话补全（支持 stream）" },
      { method: "GET", path: "/v1/models", auth: "bearer", description: "列出 DSH 当前可用模型" },
      { method: "GET", path: "/v1/info", auth: "local-or-bearer", description: "运行状态与监听端口" },
      { method: "POST", path: "/v1/context", auth: "bearer", description: "上下文组成估算" },
      { method: "GET", path: "/v1/context/history", auth: "local-or-bearer", description: "请求历史洞察（统计，不含原文）" },
      { method: "GET", path: "/v1/context/detail", auth: "local-or-bearer", description: "按 seq 拉取单条完整原文（按需）" },
      { method: "POST", path: "/v1/keys", auth: "local-only", description: "创建网关 API Key" },
      { method: "GET", path: "/v1/keys", auth: "local-only", description: "列出网关 API Key（不含明文）" },
      { method: "DELETE", path: "/v1/keys?id=...", auth: "local-only", description: "吊销网关 API Key" },
    ],
    models: {
      total: data.length,
      providers: byProvider,
      platformProvider: "deepseek-official",
      upstreamBaseURL: process.env.DEEPSEEK_BASE_URL ? redactUrl(process.env.DEEPSEEK_BASE_URL) : null,
    },
    keys: { count: keyCount },
    runtime: {
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      startedAt: meta?.startedAt ?? null,
      uptimeSeconds: meta?.startedAt ? Math.round((Date.now() - Date.parse(meta.startedAt)) / 1000) : null,
    },
  });
}

/** 脱敏展示上游地址：保留 host:port，隐藏可能的凭据片段。 */
function redactUrl(raw) {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return String(raw).split("?")[0];
  }
}

export { providerFamily };
