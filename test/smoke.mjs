// test/smoke.mjs —— 不启动 DSH 的端到端冒烟测试。
// 用模拟的 Cordis 上下文（webServer / settings / credentials / llm）加载插件，校验：
//   路由注册、/v1/info 端口、固定端口别名、鉴权、/v1/models、
//   /v1/chat/completions 转发（含流式）、端口占用降级。
import http from "node:http";
import { apply } from "../index.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? "  — " + detail : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function portIsFree(port) {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

// ---------- 1. 模拟上游 LLM ----------
// flakyN：记录每个模型的调用次数，用于验证「上游 503 后重试」。
const flakyCalls = new Map();
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");

  if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
    res.writeHead(404).end("not found");
    return;
  }

  // 抖动模型：前 2 次返回 503，第 3 次成功 —— 验证网关会重试上游过载。
  if (body.model === "smoke-model-flaky") {
    const n = (flakyCalls.get(body.model) ?? 0) + 1;
    flakyCalls.set(body.model, n);
    if (n <= 2) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { message: "Service temporarily unavailable", type: "api_error", code: null } }));
      return;
    }
  }

  // 业务错误模型：400 属不可重试，应原样透传并记录错误摘要。
  if (body.model === "smoke-model-bad") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Request parameter validation failed", type: "bad_request", code: "invalid_request" } }));
    return;
  }

  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const t of ["你", "好", "，", "世", "界"]) {
      res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: t } }] })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "chatcmpl-smoke",
      object: "chat.completion",
      created: 0,
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: `ECHO:${body.messages?.[0]?.content ?? ""}` }, finish_reason: "stop" }],
      _auth: req.headers.authorization ?? "",
    }),
  );
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const upstreamPort = upstream.address().port;

process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${upstreamPort}/v1`;
process.env.DEEPSEEK_API_KEY = "sk-smoke-upstream";
process.env.JOYIN_WORKER_MODELS_JSON = JSON.stringify([
  { id: "smoke-model-a", name: "Smoke A" },
  { id: "smoke-model-b", name: "Smoke B" },
  // 以下两个仅用于上游故障路径测试（不参与 /v1/models 枚举，llm seam 不返回它们）。
  { id: "smoke-model-flaky", name: "Smoke Flaky" },
  { id: "smoke-model-bad", name: "Smoke Bad" },
]);

// ---------- 2. 共享的 credentials / llm ----------
const store = new Map();
const credentials = {
  async resolve(ref) {
    return store.has(ref) ? { value: store.get(ref) } : undefined;
  },
  async set(ref, value) {
    store.set(ref, value);
  },
};

const llm = {
  async listProviders() {
    return [{ id: "deepseek-official", name: "DeepSeek" }];
  },
  async listModels(providerId) {
    if (providerId !== "deepseek-official") return [];
    return [
      { id: "smoke-model-a", name: "Smoke A", contextWindow: 600000, maxTokens: 65536 },
      { id: "smoke-model-b", name: "Smoke B", contextWindow: 600000, maxTokens: 65536 },
    ];
  },
};

/** 模拟一个 DSH 宿主上下文并加载插件。 */
async function mount(fixedPort) {
  const routes = new Map();
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const handler = routes.get(path);
    if (!handler) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "no route" } }));
      return;
    }
    Promise.resolve(handler(req, res)).catch((e) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: e.message } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const webServer = {
    host: "127.0.0.1",
    port,
    protocol: "http",
    getOrigin: () => `http://127.0.0.1:${port}`,
    register({ path, handler }) {
      routes.set(path, handler);
      return () => routes.delete(path);
    },
  };

  const disposers = [];
  const webCtx = {
    webServer,
    credentials,
    llm,
    settings: {},
    get: () => undefined,
    effect(fn) {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
    },
  };

  let injected = false;
  apply(
    {
      inject(_deps, cb) {
        injected = true;
        cb(webCtx);
      },
    },
    { fixedPort },
  );

  return {
    port,
    routes,
    injected,
    async dispose() {
      for (const d of disposers) d();
      await new Promise((r) => server.close(r));
    },
  };
}

// ---------- 3. 主实例（启用固定端口别名） ----------
const aliasPort = await freePort();
const main = await mount(aliasPort);
const port = main.port;
const base = `http://127.0.0.1:${port}`;
const aliasBase = `http://127.0.0.1:${aliasPort}`;

check("插件注入 webServer 等依赖", main.injected);
check("注册 7 条路由", main.routes.size === 7, [...main.routes.keys()].join(", "));

// 3.1 /v1/info 本机免鉴权，且返回真实端口
{
  const r = await fetch(`${base}/v1/info`);
  const j = await r.json();
  check("/v1/info 本机可访问", r.status === 200, `status=${r.status}`);
  check("/v1/info 返回真实监听端口", j.listening?.port === port, `port=${j.listening?.port} 期望=${port}`);
  check("/v1/info 返回 baseURL", j.listening?.baseURL === `http://127.0.0.1:${port}/v1`, j.listening?.baseURL);
  check("/v1/info 模型数来自 llm seam", j.models?.total === 2, `total=${j.models?.total}`);
  check("/v1/info 不泄露上游密钥", !JSON.stringify(j).includes("sk-smoke-upstream"));
}

// 3.2 未带密钥 -> 401
{
  const r = await fetch(`${base}/v1/models`);
  check("/v1/models 无密钥返回 401", r.status === 401, `status=${r.status}`);
}

// 3.3 创建密钥
let secret = null;
{
  const r = await fetch(`${base}/v1/keys`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "smoke" }) });
  const j = await r.json();
  secret = j.key?.secret ?? null;
  check("POST /v1/keys 创建密钥", r.status === 200 && typeof secret === "string" && secret.startsWith("jog_"), secret?.slice(0, 12));
}

// 3.4 带密钥列模型
{
  const r = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${secret}` } });
  const j = await r.json();
  check("/v1/models 带密钥返回 200", r.status === 200, `status=${r.status}`);
  check("/v1/models 枚举到 2 个模型", j.data?.length === 2, JSON.stringify(j.data?.map((m) => m.id)));
}

// 3.4b /v1/context 上下文组成分析（鉴权、估算、占比）
{
  const noKey = await fetch(`${base}/v1/context`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  check("/v1/context 无密钥返回 401", noKey.status === 401, `status=${noKey.status}`);

  const r = await fetch(`${base}/v1/context`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({
      messages: [
        { role: "system", content: "你是助手，请简明回答" },
        { role: "user", content: "你好世界" },
        { role: "assistant", content: "你好" },
        { role: "tool", content: "工具返回结果" },
      ],
      tools: [{ type: "function", function: { name: "lookup" } }],
    }),
  });
  const j = await r.json();
  check("/v1/context 带密钥返回 200", r.status === 200, `status=${r.status}`);
  check("/v1/context 标记为估算", j.estimated === true && j.object === "context.composition", `${j.estimated}/${j.object}`);
  check("/v1/context 五类齐全", j.categories?.length === 5 && ["system", "tools", "user", "assistant", "tool"].every((k) => j.categories.some((c) => c.key === k)), JSON.stringify(j.categories?.map((c) => c.key)));
  check("/v1/context token 汇总一致", j.totalTokens > 0 && j.categories.reduce((s, c) => s + c.tokens, 0) === j.totalTokens, `total=${j.totalTokens}`);
  check("/v1/context 占比和约为 1", Math.abs(j.categories.reduce((s, c) => s + c.share, 0) - 1) < 0.001, String(j.categories.reduce((s, c) => s + c.share, 0)));
  check("/v1/context tools 定义计入 tools 类", (j.categories.find((c) => c.key === "tools")?.tokens ?? 0) > 0, String(j.categories.find((c) => c.key === "tools")?.tokens));
  check("/v1/context 消息分类正确", j.messages?.[0]?.category === "system" && j.messages?.[3]?.category === "tool", JSON.stringify(j.messages?.map((m) => m.category)));

  const bad = await fetch(`${base}/v1/context`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ foo: "bar" }),
  });
  check("/v1/context 缺 messages 返回 400", bad.status === 400, `status=${bad.status}`);
  const wrongMethod = await fetch(`${base}/v1/context`, { headers: { authorization: `Bearer ${secret}` } });
  check("/v1/context 非 POST 返回 405", wrongMethod.status === 405, `status=${wrongMethod.status}`);
}

// 3.5 非流式补全
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "smoke-model-a", messages: [{ role: "user", content: "ping" }] }),
  });
  const j = await r.json();
  check("非流式补全 200", r.status === 200, `status=${r.status}`);
  check("非流式内容正确转发", j.choices?.[0]?.message?.content === "ECHO:ping", j.choices?.[0]?.message?.content);
  check("上游收到 Bearer 凭据", j._auth === "Bearer sk-smoke-upstream", j._auth);
}

// 3.6 流式补全
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "smoke-model-b", messages: [{ role: "user", content: "hi" }], stream: true }),
  });
  const text = await r.text();
  const deltas = text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? "";
      } catch {
        return "";
      }
    })
    .join("");
  check("流式补全返回 SSE", (r.headers.get("content-type") ?? "").includes("text/event-stream"));
  check("流式增量拼接完整", deltas === "你好，世界", deltas);
  check("流式以 [DONE] 结束", text.includes("data: [DONE]"));
}

// 3.6b /v1/context/history 请求历史洞察（本机免鉴权、只存统计不含原文）
{
  await sleep(50); // 等待 finish 事件落库
  const r = await fetch(`${base}/v1/context/history?limit=10`);
  const j = await r.json();
  check("/v1/context/history 本机免鉴权可访问", r.status === 200, `status=${r.status}`);
  check("/v1/context/history 记录到补全请求", (j.count ?? 0) >= 2, `count=${j.count}`);
  check("/v1/context/history 汇总 token 为正", (j.summary?.totalTokens ?? 0) > 0, `total=${j.summary?.totalTokens}`);
  check("/v1/context/history 五类汇总齐全", Object.keys(j.summary?.byCategory ?? {}).length === 5, JSON.stringify(Object.keys(j.summary?.byCategory ?? {})));
  check("/v1/context/history 最新在前", (j.data?.[0]?.seq ?? 0) > (j.data?.[1]?.seq ?? 0), `${j.data?.[0]?.seq} vs ${j.data?.[1]?.seq}`);
  check("/v1/context/history 记录状态码与耗时", [200, 201].includes(j.data?.[0]?.status) && typeof j.data?.[0]?.durationMs === "number", `status=${j.data?.[0]?.status} ms=${j.data?.[0]?.durationMs}`);
  check("/v1/context/history 不泄露消息原文", !JSON.stringify(j).includes("ECHO:ping") && !JSON.stringify(j).includes("你好世界"), "无原文");
  check("/v1/context/history 区分 stream 标记", j.data?.some((x) => x.stream === true) && j.data?.some((x) => x.stream === false), JSON.stringify(j.data?.map((x) => x.stream)));

  // 会话指纹（system + 首条 user 的稳定哈希，无状态协议下的近似会话 ID）
  check("历史记录含 sessionId 字段", j.data?.every((x) => typeof x.sessionId === "string" && /^s-[0-9a-f]{8}$/.test(x.sessionId)), JSON.stringify(j.data?.map((x) => x.sessionId)));
  check("不同首条 user 产生不同会话指纹", new Set(j.data?.map((x) => x.sessionId)).size > 1, JSON.stringify(j.data?.map((x) => x.sessionId)));
  check("summary 含会话分组统计", typeof j.summary?.sessionCount === "number" && Array.isArray(j.summary?.bySession), `sessionCount=${j.summary?.sessionCount}`);
  check("会话分组请求数合计等于 count", (j.summary?.bySession ?? []).reduce((s, x) => s + x.requests, 0) === j.count, JSON.stringify(j.summary?.bySession?.map((x) => x.requests)));
  check("会话分组按请求数降序", (j.summary?.bySession ?? []).every((x, i, arr) => i === 0 || arr[i - 1].requests >= x.requests), JSON.stringify(j.summary?.bySession?.map((x) => x.requests)));
  check("会话指纹不含 user 内容明文", j.data?.every((x) => !JSON.stringify(x.sessionId).includes("ping")), "无原文");
  check("历史列表标记 hasDetail", j.data?.every((x) => x.hasDetail === true), JSON.stringify(j.data?.map((x) => x.hasDetail)));
  check("历史响应含 detailEnabled=true", j.detailEnabled === true, String(j.detailEnabled));

  const wrongMethod = await fetch(`${base}/v1/context/history`, { method: "POST" });
  check("/v1/context/history 非 GET/DELETE 返回 405", wrongMethod.status === 405, `status=${wrongMethod.status}`);

  // 3.6c /v1/context/detail 按需拉取单条完整原文（本机免鉴权）
  {
    const targetSeq = j.data?.[0]?.seq;
    const r = await fetch(`${base}/v1/context/detail?seq=${targetSeq}`);
    const d = await r.json();
    check("/v1/context/detail 本机免鉴权可访问", r.status === 200, `status=${r.status}`);
    check("/v1/context/detail object 正确", d.object === "context.detail" && d.estimated === true, `${d.object}/${d.estimated}`);
    check("/v1/context/detail 返回对应 seq", d.seq === targetSeq, `${d.seq} vs ${targetSeq}`);
    check("/v1/context/detail 含 messages 原文", Array.isArray(d.messages) && d.messages.length > 0, JSON.stringify(d.messages?.length));
    check("/v1/context/detail 五类 token 齐全", d.categories?.length === 5, JSON.stringify(d.categories?.map((c) => c.key)));
    check("/v1/context/detail token 汇总一致", d.categories?.reduce((s, c) => s + c.tokens, 0) === d.totalTokens, `${d.totalTokens}`);

    const missing = await fetch(`${base}/v1/context/detail`);
    check("/v1/context/detail 缺 seq 返回 400", missing.status === 400, `status=${missing.status}`);
    const invalid = await fetch(`${base}/v1/context/detail?seq=abc`);
    check("/v1/context/detail 非数字 seq 返回 400", invalid.status === 400, `status=${invalid.status}`);
    const notFound = await fetch(`${base}/v1/context/detail?seq=999999`);
    check("/v1/context/detail 不存在 seq 返回 404", notFound.status === 404, `status=${notFound.status}`);
    const badMethod = await fetch(`${base}/v1/context/detail?seq=${targetSeq}`, { method: "POST" });
    check("/v1/context/detail 非 GET 返回 405", badMethod.status === 405, `status=${badMethod.status}`);
  }

  const cleared = await fetch(`${base}/v1/context/history`, { method: "DELETE" });
  const cj = await cleared.json();
  check("DELETE /v1/context/history 清空成功", cleared.status === 200 && cj.cleared === true, `status=${cleared.status}`);
  const after = await (await fetch(`${base}/v1/context/history`)).json();
  check("清空后 count 归零", after.count === 0, `count=${after.count}`);
}

// 3.7 未知模型
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "x" }] }),
  });
  check("未知模型返回 404", r.status === 404, `status=${r.status}`);
}

// 3.8 上游 503 重试（网关吸收瞬时过载，调用方应看到 200）
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "smoke-model-flaky", messages: [{ role: "user", content: "flaky" }] }),
  });
  const j = await r.json();
  check("上游连续 503 后重试成功", r.status === 200 && j.choices?.[0]?.message?.content === "ECHO:flaky", `status=${r.status} body=${JSON.stringify(j).slice(0, 120)}`);
  check("503 重试共尝试 3 次", flakyCalls.get("smoke-model-flaky") === 3, `calls=${flakyCalls.get("smoke-model-flaky")}`);
}

// 3.9 上游 400 不重试（业务错误立即透传）
{
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model: "smoke-model-bad", messages: [{ role: "user", content: "bad" }] }),
  });
  const j = await r.json();
  check("上游 400 原样透传", r.status === 400 && j.error?.detail?.error?.code === "invalid_request", `status=${r.status}`);
}

// 3.10 失败记录带错误摘要（供 5xx 事后定位）
{
  await sleep(80);
  const j = await (await fetch(`${base}/v1/context/history?limit=20`)).json();
  const bad = j.data?.find((x) => x.status === 400);
  check("失败记录含 error 摘要", bad?.error?.message === "Request parameter validation failed" && bad?.error?.code === "invalid_request", JSON.stringify(bad?.error ?? null));
  check("失败记录不含原文", !JSON.stringify(bad ?? {}).includes("\"messages\""), "无原文");
  check("summary 含状态码分布", typeof j.summary?.byStatus === "object" && j.summary.byStatus["400"] >= 1, JSON.stringify(j.summary?.byStatus));
  check("summary 含最近失败列表", Array.isArray(j.summary?.recentFailures) && j.summary.recentFailures.length >= 1, `n=${j.summary?.recentFailures?.length}`);
  check("成功请求 error 为 null", j.data?.filter((x) => x.status === 200).every((x) => x.error === null), "ok");
}

// ---------- 4. 固定端口别名 ----------
{
  await sleep(200);
  const r = await fetch(`${aliasBase}/v1/info`);
  const j = await r.json();
  check("别名端口 /v1/info 可访问", r.status === 200, `status=${r.status}`);
  check("别名状态为 listening", j.alias?.status === "listening", j.alias?.status);
  check("别名与 DSH 动态端口不同", aliasPort !== port, `${aliasPort} vs ${port}`);
  check("推荐基址指向别名", j.recommendedBaseURL === `http://127.0.0.1:${aliasPort}/v1`, j.recommendedBaseURL);
  check("别名仍报告 DSH 动态端口", j.listening?.port === port, `dsh=${j.listening?.port}`);

  // 别名上跑一整套调用（新建密钥 -> 补全），证明复用同一套 handler
  const k = await (
    await fetch(`${aliasBase}/v1/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "via-alias" }),
    })
  ).json();
  const viaKey = k.key?.secret;
  check("别名上可创建密钥", typeof viaKey === "string", viaKey?.slice(0, 12));

  const chat = await fetch(`${aliasBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${viaKey}` },
    body: JSON.stringify({ model: "smoke-model-a", messages: [{ role: "user", content: "alias" }] }),
  });
  const cj = await chat.json();
  check("别名上非流式补全可用", chat.status === 200 && cj.choices?.[0]?.message?.content === "ECHO:alias", `status=${chat.status}`);

  const ctxAlias = await fetch(`${aliasBase}/v1/context`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${viaKey}` },
    body: JSON.stringify({ messages: [{ role: "user", content: "别名上下文" }] }),
  });
  const ctxj = await ctxAlias.json();
  check("别名上 /v1/context 可用", ctxAlias.status === 200 && ctxj.totalTokens > 0, `status=${ctxAlias.status} total=${ctxj.totalTokens}`);
  check("别名上未知路径 404", (await fetch(`${aliasBase}/nope`)).status === 404);
  check("主路由同时可用", (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${secret}` } })).status === 200);
}

// ---------- 5. 密钥吊销 ----------
{
  const list = await (await fetch(`${base}/v1/keys`)).json();
  const id = list.keys?.find((x) => x.label === "smoke")?.id;
  const d = await fetch(`${base}/v1/keys?id=${id}`, { method: "DELETE" });
  check("DELETE /v1/keys 吊销成功", d.status === 200, `status=${d.status}`);
  const after = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${secret}` } });
  check("吊销后密钥失效 401", after.status === 401, `status=${after.status}`);
}

// ---------- 6. 固定端口被占用时的降级 ----------
{
  await main.dispose();
  await sleep(150);
  check("主实例释放别名端口", await portIsFree(aliasPort));

  const blocker = http.createServer((req, res) => res.writeHead(200).end("blocker"));
  await new Promise((r) => blocker.listen(aliasPort, "127.0.0.1", r));

  const second = await mount(aliasPort);
  await sleep(300);
  const j = await (await fetch(`http://127.0.0.1:${second.port}/v1/info`)).json();
  check("端口被占用时别名状态为 occupied", j.alias?.status === "occupied", j.alias?.status);
  check("占用时回退到 DSH 动态端口", j.recommendedBaseURL === `http://127.0.0.1:${second.port}/v1`, j.recommendedBaseURL);
  check("占用时 DSH 端口路由仍可用", (await fetch(`http://127.0.0.1:${second.port}/v1/info`)).status === 200);

  await second.dispose();
  await new Promise((r) => blocker.close(r));
}

// ---------- 7. 汇总 ----------
upstream.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "全部通过" : `${failed.length} 项失败`}：${results.length - failed.length}/${results.length}`);
process.exit(failed.length === 0 ? 0 : 1);
