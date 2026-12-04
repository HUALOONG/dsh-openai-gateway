// providers.js —— Provider 配置收集、按模型路由、凭据解析与上游请求构造。
// 设计对齐 @joyin/dsh-model-gateway（已验证的 DSH 宿主用法，2026-10-30）：
//   - 平台 provider（deepseek-official）从进程环境重建（JoyinCode 注入的权威来源）；
//   - 自定义 provider 从 configEditor 读 llm-pi-ai 运行时配置（best-effort）；
//   - 请求直接 fetch 上游 LLM 提供商（DSH 持有配置与凭据，网关做 OpenAI 兼容翻译）。
import http from "node:http";
import https from "node:https";

export const PLATFORM_PROVIDER = "deepseek-official";
export const WORKBUDDY_PROVIDER = "workbuddy-cn";
export const WORKBUDDY_BASE_URL = "https://copilot.tencent.com/v2";

// ---------------------------------------------------------------------------
// 上游连接层：keep-alive Agent + 分阶段超时
//
// 为什么不用全局 fetch / undici：
//   · 宿主运行时未提供可 import 的 undici 包，无法 setGlobalDispatcher；
//   · 裸 fetch 没有 connect / headers 分阶段超时，上游挂起时只能干等到对端断开
//     （实测出现过 3 × 20.6s 的长时间悬挂）。
// 这里用 node:http(s) 直接发请求，按 origin 复用 keep-alive Agent，并对外暴露一个
// 与 fetch 响应形状兼容的对象（ok / status / headers.get / body / text）。
// ---------------------------------------------------------------------------

/** 建连超时：TCP/TLS 握手必须在此时间内完成。 */
const CONNECT_TIMEOUT_MS = 10_000;
/** 首字节超时：请求发出后等待响应头的最长时间。大上下文推理首字节通常 3–20s。 */
const HEADERS_TIMEOUT_MS = 30_000;
/** keep-alive 空闲上限：与客户端复用间隔对齐，减少重复握手。 */
const KEEP_ALIVE_MS = 60_000;
const MAX_SOCKETS = 64;

const agents = new Map();

function agentFor(origin, isHttps) {
  const key = `${isHttps ? "https" : "http"}:${origin}`;
  let agent = agents.get(key);
  if (!agent) {
    const Agent = isHttps ? https.Agent : http.Agent;
    agent = new Agent({
      keepAlive: true,
      keepAliveMsecs: KEEP_ALIVE_MS,
      maxSockets: MAX_SOCKETS,
      maxFreeSockets: 16,
      timeout: HEADERS_TIMEOUT_MS,
    });
    agents.set(key, agent);
  }
  return agent;
}

/** 关闭所有上游连接池（插件卸载时调用）。 */
export function closeUpstreamAgents() {
  for (const agent of agents.values()) agent.destroy();
  agents.clear();
}

/** 构造带 code 的瞬时错误，便于上层按 code 判定是否可重试。 */
function upstreamError(message, code, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

/**
 * 发一次上游请求，返回 fetch 形状的响应（ok / status / headers.get / body / text）。
 * @param {string} url
 * @param {{method?: string, headers?: object, body?: string, signal?: AbortSignal}} init
 * @param {{connectTimeoutMs?: number, headersTimeoutMs?: number}} [opts]
 */
export function fetchUpstream(url, init = {}, opts = {}) {
  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const headersTimeoutMs = opts.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(upstreamError(`上游地址非法：${url}`, "ERR_INVALID_URL", err));
      return;
    }
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const headers = { ...(init.headers ?? {}) };
    if (init.body != null) headers["content-length"] = Buffer.byteLength(init.body);

    const signal = init.signal;
    if (signal?.aborted) {
      reject(Object.assign(new Error("客户端已取消请求"), { name: "AbortError" }));
      return;
    }

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(connectTimer);
      clearTimeout(headersTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: init.method ?? "POST",
        headers,
        agent: agentFor(target.origin, isHttps),
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        cleanup();
        res.setTimeout(0);
        // 兼容 fetch 的响应形状，供 gateway.js 原样消费。
        const wrappedHeaders = {
          get(name) {
            const v = res.headers[String(name).toLowerCase()];
            return Array.isArray(v) ? v.join(", ") : (v ?? null);
          },
        };
        const body = res; // IncomingMessage 本身是 async iterable
        body.cancel = () => {
          res.destroy();
          return Promise.resolve();
        };
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: wrappedHeaders,
          body,
          text: () =>
            new Promise((res2, rej2) => {
              const chunks = [];
              res.on("data", (c) => chunks.push(c));
              res.on("end", () => res2(Buffer.concat(chunks).toString("utf8")));
              res.on("error", rej2);
            }),
        });
      },
    );

    // 建连超时：只在 TCP/TLS 握手阶段生效，握手成功后立即清除。
    const connectTimer = setTimeout(() => {
      req.destroy(upstreamError(`上游建连超时（${connectTimeoutMs}ms）`, "ETIMEDOUT"));
    }, connectTimeoutMs);
    req.on("socket", (socket) => {
      if (socket.connecting) socket.once(isHttps ? "secureConnect" : "connect", () => clearTimeout(connectTimer));
      else clearTimeout(connectTimer);
    });

    // 首字节超时：从请求发出到收到响应头的上限。
    const headersTimer = setTimeout(() => {
      req.destroy(upstreamError(`上游首字节超时（${headersTimeoutMs}ms）`, "ETIMEDOUT"));
    }, headersTimeoutMs);

    const onAbort = () => {
      if (settled) return;
      req.destroy(Object.assign(new Error("客户端已取消请求"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      if (err?.name === "AbortError") {
        fail(err);
        return;
      }
      // socket hang up / ECONNRESET 保持原生 code，交由上层判定可重试。
      fail(err);
    });
    req.on("timeout", () => {
      req.destroy(upstreamError("上游连接超时", "ETIMEDOUT"));
    });

    if (init.body != null) req.end(init.body);
    else req.end();
  });
}

/** 供日志/信息端点使用的 provider id 常量表。 */
export const PROVIDER_IDS = {
  PLATFORM: PLATFORM_PROVIDER,
  WORKBUDDY: WORKBUDDY_PROVIDER,
};

const SETTINGS_NS = "llm-pi-ai";

/** 读取 JoyinCode 注入的模型目录（含 context/output 元数据）。 */
export function envModels() {
  try {
    const v = JSON.parse(process.env.JOYIN_WORKER_MODELS_JSON ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** 平台 provider：从进程环境重建（JoyinCode 注入，权威来源）。 */
export function platformProvider() {
  const models = envModels();
  if (!process.env.DEEPSEEK_BASE_URL && models.length === 0) return undefined;
  return {
    api: "openai-completions",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseURL: process.env.DEEPSEEK_BASE_URL,
    models,
  };
}

/** WorkBuddy provider：默认注册，模型由调用方按需填充（无 key 时为空数组，不参与路由）。 */
export function workbuddyProvider() {
  return {
    api: "openai-completions",
    apiKeyEnv: "WORKBUDDY_API_KEY",
    baseURL: WORKBUDDY_BASE_URL,
    models: [],
  };
}

/** 读 llm-pi-ai 条目的运行时配置（configEditor），best-effort。 */
function readPiAiConfig(webCtx) {
  const ce = webCtx.get?.("configEditor");
  if (!ce || typeof ce.configuration !== "function") return null;
  const rows = ce.configuration();
  const row = rows.find((r) => r?.entry?.options?.id === SETTINGS_NS);
  return row?.entry?.fiber?.config ?? null;
}

/** 聚合所有 provider 配置：平台 provider（优先）+ WorkBuddy + 自定义 provider（去重）。 */
export function collectProviders(webCtx) {
  const out = {};
  const platform = platformProvider();
  if (platform) out[PLATFORM_PROVIDER] = platform;
  out[WORKBUDDY_PROVIDER] = workbuddyProvider();
  try {
    const cfg = readPiAiConfig(webCtx);
    if (cfg?.providers && typeof cfg.providers === "object") {
      for (const [id, p] of Object.entries(cfg.providers)) {
        if (!(id in out)) out[id] = p;
      }
    }
  } catch {
    // configEditor 不可用或读取失败，不影响平台 provider。
  }
  return out;
}

/** 在 DSH 已配置 provider 中按 model id 查找归属。settings 可为 {providers} 或扁平 map。 */
export function resolveProvider(settings, model) {
  const providers = settings?.providers ?? settings ?? {};
  for (const [providerId, cfg] of Object.entries(providers)) {
    const models = Array.isArray(cfg?.models) ? cfg.models : [];
    const hit = models.some((m) => (typeof m === "string" ? m === model : m?.id === model));
    if (hit) return { providerId, cfg };
  }
  return undefined;
}

/**
 * 解析 provider 的凭据（与 DSH 的 dsh-llm-pi-ai 约定对齐）。
 * 支持：env:XXX、裸环境变量名（先读 process.env 再试 credentials.resolve）、字面量。
 */
export async function resolveApiKey(credentials, cfg) {
  const raw = cfg?.apiKey ?? cfg?.apiKeyEnv;
  if (!raw || typeof raw !== "string") return undefined;
  if (raw.startsWith("env:")) return process.env[raw.slice(4)];
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) {
    if (process.env[raw]) return process.env[raw];
    try {
      const resolved = await credentials?.resolve?.(raw);
      if (resolved?.value) return resolved.value;
    } catch {
      // 未解析则视为缺失凭据
    }
    return undefined;
  }
  return raw;
}

export function providerFamily(providerId, cfg) {
  const id = String(providerId).toLowerCase();
  const api = String(cfg?.api ?? "").toLowerCase();
  if (api.includes("anthropic") || id.includes("anthropic") || cfg?.baseURL?.includes("anthropic")) return "anthropic";
  if (id.includes("workbuddy") || id.includes("codebuddy") || cfg?.baseURL?.includes("copilot.tencent.com")) return "workbuddy";
  return "openai-compatible";
}

/**
 * 构建上游请求。返回 { url, init, family } 或 { unsupported: true, message }。
 * openaiBody 已是 OpenAI chat/completions 格式。
 */
export async function buildUpstreamRequest({ providerId, cfg, credentials, openaiBody, signal }) {
  const family = providerFamily(providerId, cfg);

  // 上游（DeepSeek/腾讯服务）对「缺省 include 字段」的请求会间歇返回 HTTP 400：
  // "Request parameter validation failed: at '/include': false schema"。
  // 实测（2026-12-03）：10:42–10:50 连续 400、11:02 自行恢复，属上游间歇性回归；
  // 显式 include:{} 在所有观测下均返回 200，且对全部平台模型（deepseek-v4.1-flash /
  // deepseek-flash / deepseek-v4-pro / qwen3.8-flash / glm-5.3 / mimo-v2.6-pro 等）均安全。
  // 这里在缺省时显式补 include:{}，作为防御性规避，避免第三方客户端间歇撞上上游 400。
  const body = { ...openaiBody };
  if (body.include === undefined) body.include = {};

  if (family === "openai-compatible") {
    const rawBase = (cfg?.baseURL ?? "https://api.openai.com/v1").replace(/\/$/, "");
    const baseURL = /\/chat\/completions$/.test(rawBase) ? rawBase : `${rawBase}/chat/completions`;
    const apiKey = await resolveApiKey(credentials, cfg);
    const headers = { "content-type": "application/json", accept: "text/event-stream" };
    if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
    return { url: baseURL, init: { method: "POST", headers, body: JSON.stringify(body), signal }, family };
  }

  if (family === "workbuddy") {
    const apiKey = await resolveApiKey(credentials, cfg);
    const headers = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-client": process.env.DSH_GATEWAY_CLIENT_ID ?? "dsh-openai-gateway",
      "x-client-version": process.env.DSH_GATEWAY_CLIENT_VERSION ?? "0.1.0",
    };
    if (apiKey) {
      headers["authorization"] = `Bearer ${apiKey}`;
      headers["x-api-key"] = apiKey;
    }
    return { url: `${WORKBUDDY_BASE_URL}/chat/completions`, init: { method: "POST", headers, body: JSON.stringify(body), signal }, family };
  }

  if (family === "anthropic") {
    // 预留：anthropic 通道需双向翻译，当前聚焦 openai-compatible / workbuddy。
    return { unsupported: true, message: `anthropic 通道暂未内置，请使用 openai-compatible 或 workbuddy provider` };
  }

  return { unsupported: true, message: `未知 provider 家族：${providerId}` };
}
