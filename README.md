# @joyin/dsh-openai-gateway

DSH 桌面版（JoyinCode）插件：把 DSH 已配置的模型以 **OpenAI 兼容 API** 暴露给第三方系统，
提供 **固定端口 9527**（可选）与 `/v1/info` 端口/状态查询。

这是原独立桥接 `joyin_llm_bridge.js`（占用固定 8799 端口、靠 Typert RPC + WebSocket 事件流派发会话）的
**进程内替代方案**。

---

## 端口：为什么需要「固定端口别名」

JoyinCode 启动 dsh 时**硬编码** `--port 0`（`main.js:8170`），由操作系统随机分配端口，
每次重启都会变（实测 57818 → 64712 → 63387 → 61890）。而 WorkBuddy 等第三方工具的
`baseURL` 是静态配置 —— 端口一变就失效。

**DSH 本身支持 `--port`**（`dsh --profile web --port 9527`），也存在官方的反向代理机制
（`--public-url` + `--trusted-host`）。但这两种方式都需要修改 JoyinCode 的 spawn 参数，
而 `main.js` 打包在 `app.asar` 内、受签名保护，改动会在升级后丢失。

因此本插件采用第三种方式：**在进程内再监听一个固定端口**（默认 9527），与 DSH 动态端口
共享同一套 handler。这是在 HTTP 层复用而非 TCP 转发，所以：

- 无需知道 DSH 当前端口，不依赖端口探测；
- 没有额外网络跳数、没有 Host/authority 校验问题；
- DSH 重启后外部配置无需改动。

```
第三方工具 ──► 127.0.0.1:9527  ─┐
                                ├─► 同一套 /v1/* handler ─► DSH provider ─► 计算代理
DSH 自身   ──► 127.0.0.1:61890 ─┘
```

端口可在 `cordis.patch.yml` 的 `config.fixedPort` 修改；设为 `0` 则关闭别名，
退化为仅使用 DSH 动态端口。若端口被其它程序占用，别名会自动降级为 `occupied`
状态并在 `/v1/info` 中标注，DSH 端口路由不受影响。

> **为什么不用 TCP 转发整个 DSH 服务（含 Web UI）？**
> DSH 的 `/api` 有 browser-trust 校验，且 `dsh-auth` cookie 名称由 authority
> （`sha256(host:port)`）派生。把整个服务透明转发到另一个端口会导致 authority 不匹配、
> 登录态失效。官方解法是 `--public-url` + `--trusted-host`，需要改 spawn 参数，
> 不可持久化。所以本插件只固定 **API 端口**，不动 Web UI。

---

## 为什么改成插件

| 维度 | 独立桥接（旧） | DSH 插件（本方案） |
|---|---|---|
| 运行位置 | DSH 进程外，独立 8799 端口 | DSH 进程内，挂宿主 WebServer |
| 对外地址 | 固定 8799，但需探测 DSH 端口 | **固定 9527**，无需探测 |
| 取模型/凭据 | 自行解密 auth.json、伪造 cookie | 直接复用宿主 `llm` / `credentials` 服务 |
| 请求路径 | 建会话 → 发 prompt → 订阅事件流 | 直接转发到宿主已配置的上游 provider |
| 故障面 | 端口漂移、cookie 过期、轮询截断 | 随 DSH 启动自动加载 |
| 生命周期 | 需守护进程 | `dsh plugin add` / `remove` |

旧桥接的两个历史问题（`fetch failed`、回复被截断成 120 字）在本方案里**结构上不存在**。

---

## 端点

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/v1/chat/completions` | Bearer 网关密钥 | OpenAI 兼容补全，支持 `stream: true` |
| GET | `/v1/models` | Bearer 网关密钥 | 列出 DSH 当前可用模型（走 `llm` seam） |
| POST | `/v1/context` | Bearer 网关密钥 | 上下文组成估算（system/tools/user/assistant/tool 五类 token 与占比） |
| GET | `/v1/context/history` | 本机免鉴权 / 跨机需密钥 | 请求历史洞察（只含统计，不含原文） |
| GET | `/v1/context/detail?seq=<n>` | 本机免鉴权 / 跨机需密钥 | 按 seq 拉取单条完整上下文原文（按需，点开记录时读取） |
| DELETE | `/v1/context/history` | 仅本机 | 清空请求历史 |
| GET | `/v1/info` | 本机免鉴权 / 跨机需密钥 | 端口、baseURL、模型数、运行时长 |
| POST | `/v1/keys` | 仅本机 | 创建网关密钥（明文只返回一次） |
| GET | `/v1/keys` | 仅本机 | 列出密钥（不含明文） |
| DELETE | `/v1/keys?id=<id>` | 仅本机 | 吊销密钥 |

`/v1/info` 关键字段：

```json
{
  "plugin": { "name": "@joyin/dsh-openai-gateway", "version": "0.1.0" },
  "listening": {
    "protocol": "http", "host": "127.0.0.1", "port": 61890,
    "baseURL": "http://127.0.0.1:61890/v1"
  },
  "alias": {
    "enabled": true, "port": 9527, "status": "listening",
    "baseURL": "http://127.0.0.1:9527/v1"
  },
  "recommendedBaseURL": "http://127.0.0.1:9527/v1",
  "models": { "total": 7, "providers": { "deepseek-official": 7 } },
  "runtime": { "pid": 27520, "uptimeSeconds": 128 }
}
```

`recommendedBaseURL` 在别名就绪时指向固定端口，否则回退到 DSH 动态端口 —— 直接用它即可。

---

## 安装 / 卸载

插件位于 `C:\Users\Joyin\dsh-openai-gateway`：

```bash
cd C:\Users\Joyin\dsh-openai-gateway

node manage.mjs install      # 安装到当前账号的 web profile，并自动加入 dsh.profile.bundles
node manage.mjs uninstall    # 卸载
node manage.mjs update       # 更新（本地路径插件等同重装）
node manage.mjs status       # 安装状态 + 是否已激活 + 运行中端口
node manage.mjs info         # 打印固定端口/DSH 端口、模型、端点
node manage.mjs sync         # 把端口/密钥/模型写进 WorkBuddy 的 models.json（可选）
```

**安装后需重启 JoyinCode 桌面应用**才会加载。host 端点与 client 页面（左侧栏「更多 → 网关洞察」入口）
同时生效；若之前已安装旧版，需重新安装（`node manage.mjs install` 或 `update`）以包含 `client.js`。

`manage.mjs` 会自动探测 DSH 账号目录（`%APPDATA%\@joyin\joyin-worker\dsh\accounts\<hash>`）
与运行时目录（优先从运行中的 dsh 进程命令行反推）。探测不准时手工指定：

```bash
node manage.mjs install \
  --dsh-home "%APPDATA%\@joyin\joyin-worker\dsh\accounts\<hash>" \
  --runtime-root "D:\...\JoyinCode\resources\dist\runtime"
```

卸载失败提示 profile 被占用时，**完全退出 JoyinCode**（含托盘）后重试。

---

## 查看监听端口

三种方式：

1. **固定端口**（最常用）—— `curl http://127.0.0.1:9527/v1/info`
2. **命令行** —— `node manage.mjs info`（先探测 9527，失败再扫描动态端口）
3. **插件日志** —— DSH 启动日志会打印
   `[dsh-openai-gateway] 固定端口已就绪：http://127.0.0.1:9527/v1`

---

## 第三方调用

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:9527/v1",   // 固定，无需跟随 DSH 重启
  apiKey: "<网关密钥>",                   // 来自 POST /v1/keys
});

const r = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "你好" }],
});
```

创建密钥：

```bash
curl -X POST http://127.0.0.1:9527/v1/keys \
  -H "Content-Type: application/json" \
  -d '{"label":"workbuddy"}'
```

密钥只存 SHA-256 哈希于 DSH `credentials`（ref: `joyin_openai_gateway_keys`），明文仅创建时返回一次。
使用独立 ref 名是为了不与 `@joyin/dsh-model-gateway` 的 `dsh_gateway_keys` 冲突。

### 上下文组成分析（`/v1/context`）

对一组 OpenAI 兼容 messages 做**本地** token 组成估算（不发起上游请求、不消耗模型额度）。
算法移植自 `dsh-context`（Apache-2.0），详见 `THIRD_PARTY_NOTICES.md`。

```bash
curl -X POST http://127.0.0.1:9527/v1/context \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <网关密钥>" \
  -d '{
    "messages": [
      {"role": "system", "content": "你是助手"},
      {"role": "user", "content": "你好世界"},
      {"role": "tool", "content": "工具结果"}
    ],
    "tools": [{"type": "function", "function": {"name": "lookup"}}]
  }'
```

返回要点：
- `totalTokens`：五类 token 估算之和；`categories[]` 每类含 `key` / `label` / `tokens` / `share`（占比 0–1）。
- `messages[]`：逐条消息的 `role` / `category` / `tokens`，便于定位大头。
- `estimated: true`、`method: "chars/4 + role/block overhead"` —— 这是**启发式估算**，与 DSH 内置计量器同口径，非服务商精确计费值。
- 分类为 `system`（含 `developer`）/ `tools`（function calling 定义）/ `user` / `assistant` / `tool`（含 `function` 角色）。
  `dsh-context` 的 `inject` / `skill` 分类依赖 DSH 内部投影，OpenAI messages 无对应语义，故不输出。

典型用途：在写 prompt 前预估上下文膨胀、定位哪一类消息占用最多 token、对比裁剪前后的组成变化。

### 请求历史洞察与「网关洞察」页面

每次经网关的补全请求都会记录一条统计：模型、五类 token 组成、总 token、耗时、状态码、是否流式、会话指纹。**历史列表不含原文**；完整上下文原文默认按配置另行保存在内存中，仅在点开某条记录时通过详情端点按需读取。数据在内存环形缓冲中，默认容量 500 条，进程重启后清空。

```bash
curl http://127.0.0.1:9527/v1/context/history?limit=20   # 列表（统计，不含原文；本机免鉴权）
curl "http://127.0.0.1:9527/v1/context/detail?seq=1"     # 单条完整原文（按需）
curl -X DELETE http://127.0.0.1:9527/v1/context/history  # 清空（仅本机）
```

列表返回含 `count` / `summary`（累计与平均 token、五类汇总、平均耗时、**会话分组**）与 `data`（最新在前，每条含 `hasDetail` 标记）；详情端点按 `seq` 返回 `messages` / `tools` 原文与五类 token 组成。这样轮询列表不会传输大体积原文。

**会话分组（`sessionId`）**：OpenAI `/v1/chat/completions` 是无状态协议，请求体不带 `conversation_id`，WorkBuddy 的会话 ID 也不会随请求下发。因此网关用「system/developer 消息 + 首条 user 消息」的文本做稳定哈希（`s-` + 8 位十六进制），作为会话的**近似标识**：同一任务的多轮工具调用中这两部分不变 → 指纹稳定；不同任务即便 system 相同，首条问题通常不同 → 可区分。`summary.bySession` 按此分组统计请求数与 token，页面提供下拉筛选。

> 局限：这是启发式近似，不是精确会话边界。不同任务若 system 与首条 user 完全一致会被合并；首轮与后续轮若 system 被客户端改写可能分裂。它只用于洞察归类，不影响请求本身。

**JoyinCode 内页面**：插件同时声明了 client 半（`client.js`，零构建、原生 `React.createElement`），在**左侧栏「更多」菜单**中新增「网关洞察」入口，点击打开独立主页面。页面通过**同源** `fetch` 拉取数据（host 半已把路由注册到 DSH WebServer），无跨域问题，也无需网关密钥。默认每 5 秒轮询列表，可暂停。

**查看上下文详情**：点击任意请求记录即展开详情面板（布局仿 dsh-context 的上下文浏览器）：按「系统提示词 / 工具定义 / 用户消息 / 助手消息 / 工具结果」五类列出项数与估算 token，每类可展开查看逐条原文。

- **系统提示词**：按请求中真实的顶层 `<tag>` 切成若干段（如 `<plugin_management>`、`<memory_system>`），按估算 token 降序排行，点段落展开该段原文。
- **用户消息**：同样按真实 `<tag>` 分段（如 `<user_info>`、`<identity_context>`、`<tone_and_style>`、`<connector-status>`、`<user_query>`），带 `data-role` 的同名标签会标注角色以区分。这样可把**运行时注入内容与用户真正提问分开**查看——实测某请求用户消息共 1,577 tok，最大段 `tone_and_style` 占 629 tok，而 `<user_query>` 仅数 tok。
- 两类的段名均取自真实标签（附中文友好名，未命中则显示原标签），无标签文本作为「开头」单段；各段 token 按字符比例分摊，**合计与该类统计精确一致**。
- **工具定义**：按体积降序排行，点单项展开完整 JSON。

详情通过 `fetch("/v1/context/detail?seq=N")` 按需拉取并缓存在页面内，不随轮询下发。

> 局限：OpenAI 协议无「注入内容 / 技能注入」语义（这两类依赖 DSH 内部投影），故不展示；「第 N 轮 · 第 M 步」的精确切分网关拿不到，页面以「单次请求快照 + 时间」近似。原文中的图片块以 `[图片]` 占位。

隐私与配置（在 `cordis.patch.yml` 的 `config` 中）：
- `recordContextHistory: false` — 完全关闭记录（页面将显示空数据）。
- `contextHistoryLimit: 500` — 调整容量，上限 5000；原文随记录占用内存，**含大量工具定义时建议调低**（如 100）。
- `recordContextDetail: false` — 只统计、不保存原文（低内存 / 高隐私场景）；此时记录 `hasDetail=false`，点开无法查看原文。

> ⚠️ 原文含系统提示词、工具定义与用户数据，属敏感信息。详情端点与历史端点同为**本机免鉴权**（跨机需密钥），请仅在可信本机使用；不需要看原文时用 `recordContextDetail: false` 关闭。

> 说明：页面 render 必须是 React 组件（JoyinCode slot 契约），但 React 由宿主模块表提供，因此 client.js 不需要 JSX 编译、不需要打包、不新增任何 npm 依赖。

---

## 与 WorkBuddy 联动

```bash
node manage.mjs sync             # 实际写入（自动备份 models.json）
node manage.mjs sync --dry-run   # 只预览不改动
```

行为：

- 复用 `models.json` 里已有的网关密钥；失效则新建一个
- 删除旧的 `_source: "dsh-openai-gateway"` / `vendor: "JoyinCode"` 条目，按 `/v1/models` 重建
  （带 `maxInputTokens` / `maxOutputTokens`，来自 JoyinCode 注入的模型目录）
- 保留其它 Custom 模型不动
- 写入前备份为 `models.json.bak-<时间戳>`

**固定端口启用后，只需 sync 一次**，JoyinCode 重启无需重跑。

---

## 实现要点

- **插件契约**：host 半 `export function apply(ctx, config)`（Cordis），`ctx.inject(["webServer","settings","credentials","llm"], ...)`，
  `webCtx.webServer.register({ kind: "exact", path, handler })`；client 半通过
  `window.__ModuleLoader__.load({ id, factory })` 注册，返回 `{ inject, apply }`。
  **client 与 host 是两棵独立的 Cordis 根，不共享内存**，数据只能经 HTTP/RPC 传递。
- **页面数据通道**：client 页面用同源 `fetch("/v1/context/history")`（host 已把该路由注册到
  DSH WebServer），避免跨端口 CORS，也无需网关密钥。client render 契约要求 ReactNode，
  故 `client.js` 用 `React.createElement` 手写组件；React 来自宿主模块表，**零构建、零新增依赖**。
- **加载机制**：`package.json` 声明 `dsh.bundle.patch: "./cordis.patch.yml"`，
  该 patch 用 `insert` 把插件加入插件树；`dsh plugin add` 会自动把包名追加进
  `profiles/web` 的 `dsh.profile.bundles`。
  **没有 `dsh.bundle.patch` 的包即使装进 profile 也不会被加载。**
- **固定端口实现**：插件内部 `http.createServer()` 监听 `127.0.0.1:<fixedPort>`，
  按 path 分发到同一批 handler（`Map<path, handler>`），与 DSH WebServer 完全共用逻辑。
- **模型来源**：`llm.listProviders()` + `llm.listModels(id)`；上下文/输出上限由
  `JOYIN_WORKER_MODELS_JSON` 补齐（宿主 seam 未返回这两项）。
- **provider 来源**：平台 provider `deepseek-official` 从进程环境重建 —— JoyinCode 注入
  `DEEPSEEK_BASE_URL`（本地签名代理）、`DEEPSEEK_API_KEY`、`JOYIN_WORKER_MODELS_JSON`；
  自定义 provider 从 `configEditor` 读 `llm-pi-ai` 运行时配置（best-effort）。
- **上游转发**：按 provider 家族构造请求 —— `openai-compatible` / `workbuddy`；
  `anthropic` 通道暂未内置（返回 501）。

---

## 验证

```bash
node test/smoke.mjs
```

用模拟 DSH 上下文（真实 HTTP server + 假 credentials/llm + 假上游）跑 **73 项断言**：
路由注册、`/v1/info` 端口、免鉴权/401、密钥创建与吊销、模型枚举、非流式与流式转发、
未知模型 404、不泄露上游凭据、**`/v1/context` 组成估算（鉴权/分类/占比/参数校验）**、
**`/v1/context/history` 请求历史（免鉴权/记录/汇总/列表不含原文/清空）**、
**会话指纹（格式/跨请求区分/summary 分组/合计/降序/不含原文）**、
**`/v1/context/detail` 详情（免鉴权/object/seq 对应/原文返回/五类汇总一致/参数校验）**、
**固定端口别名（创建密钥+补全+context+未知路径）**、
**端口被占用时降级为 occupied 且回退到 DSH 端口**。
另以 stub 校验 client.js 的 `__ModuleLoader__` 契约、slot 注册参数与同源 fetch。

结果：**73/73 通过**。

真实宿主验证（2026-10-30）：

- `dsh --profile web --dump-config` 组合出的插件树包含 `fixedPort: 9527`，patch 解析无误；
- 真实 DSH 进程（PID 27520）同时监听 `61890`（动态）与 `9527`（别名）；
- `GET 9527/v1/models` 返回 7 个平台模型；
- `POST 9527/v1/chat/completions`（`deepseek-v4.1-flash`）返回
  `1+1等于2。`，`finish_reason: stop`，`usage.total_tokens: 84`。

---

## 排查

| 现象 | 处理 |
|---|---|
| `manage.mjs info` 报"未发现运行中的插件实例" | 确认已 `install` 且**重启过** JoyinCode；`status` 看 bundle 是否激活 |
| 9527 被其它程序占用 | 改 `cordis.patch.yml` 的 `config.fixedPort`，重装后重启；`/v1/info` 的 `alias.status` 会显示 `occupied` |
| install 报 profile 被占用 | 完全退出 JoyinCode 后重试 |
| `401 无效或缺失的网关 API Key` | 用 `POST /v1/keys` 新建；或 `manage.mjs sync` 自动处理 |
| `/v1/chat/completions` 报"未找到模型 x 的 provider" | `GET /v1/models` 看真实可用 id |
| 上游 `HTTP 403` 含"请升级" | JoyinCode 客户端版本过低，升级后重启 |
| 上游 `HTTP 400` 含 `at '/include': false schema` | 上游对**缺省 `include`** 字段的间歇性校验回归（实测 2026-12-03 10:42–10:50 连续 400、随后自愈，非稳定故障）；网关已补 `include:{}` 防御（**重启 JoyinCode 生效**），或升级 JoyinCode |
| 间歇性 `502` / `503` | 上游推理节点过载（实测集中在 4 个 20–160s 短窗口，均随上游恢复自愈）。网关已内置：429/500/502/503/504 **自动重试 4 次**（退避 0.5/1.5/3s + 抖动，尊重 `Retry-After`，总预算 45s）、建连 10s / 首字节 30s 分级超时、流式 120s 停顿检测。异常原因写入网关历史（`error` 字段 + `summary.byStatus` / `recentFailures`），可事后定位 |

---

MIT © JoyinCode
