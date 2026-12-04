/**
 * client.js —— JoyinCode 左侧栏「更多 → 网关洞察」入口 + 独立主页面（零构建，原生 React.createElement）。
 *
 * 由 DSH 的 __ModuleLoader__ 在浏览器端加载；React 来自宿主模块表，禁止自带 React。
 * 列表数据来自同源路由 GET /v1/context/history（只含统计，不含原文）；
 * 点击某条时按需拉取 GET /v1/context/detail?seq=N（含完整原文），避免轮询传输大体积数据。
 * 两者均为同源请求，不涉及跨域/CORS，也不需要网关密钥。
 */
window.__ModuleLoader__.load({
  id: "@joyin/dsh-openai-gateway",
  factory(require) {
    const React = require("react");
    const { useState, useEffect, useCallback } = React;
    const h = React.createElement;

    const CATEGORY_COLORS = {
      system: "#7C5CFF",
      tools: "#E5A50A",
      user: "#1DB954",
      assistant: "#3B82F6",
      tool: "#14B8A6",
    };
    const CATEGORY_LABELS = {
      system: "系统提示词",
      tools: "工具定义",
      user: "用户消息",
      assistant: "助手消息",
      tool: "工具结果",
    };
    const CATEGORY_ORDER = ["system", "tools", "user", "assistant", "tool"];
    const POLL_MS = 5000;

    async function loadHistory() {
      const res = await fetch("/v1/context/history?limit=100", { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }

    async function loadDetail(seq) {
      const res = await fetch(`/v1/context/detail?seq=${encodeURIComponent(seq)}`, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }

    function formatTime(iso) {
      try {
        const d = new Date(iso);
        return d.toLocaleTimeString("zh-CN", { hour12: false });
      } catch {
        return String(iso).slice(11, 19);
      }
    }

    function truncate(text, n = 2000) {
      const s = String(text ?? "");
      return s.length > n ? `${s.slice(0, n)}\n…（已截断，共 ${s.length} 字符）` : s;
    }

    /** 与 context.js 同口径的 token 估算：ceil(字符数/4) + 块开销。 */
    function estimateTokens(text) {
      return Math.ceil(String(text ?? "").length / 4) + 4;
    }

    /** system / user 消息顶层 <tag> 的中文友好名；未命中时回退显示原始标签名。 */
    const XML_SECTION_LABELS = {
      // system 提示词
      "(开头)": "开头与能力说明",
      content_policy: "内容安全策略",
      personal_files_safety: "个人文件安全",
      regional_conventions: "地区与货币约定",
      working_modes: "工作模式",
      agent_loop: "Agent 循环",
      result_presentation: "结果呈现",
      final_answer_instructions: "最终答复规范",
      automations: "自动化任务",
      tool_use: "工具使用总则",
      search_routing: "检索路由",
      agent_mail: "邮件能力",
      instructions_for_visualizer: "可视化规范",
      visualizer_examples: "可视化示例",
      task_management: "任务管理",
      asking_questions: "提问规范",
      tool_usage_policy: "工具调用策略",
      agent_skills: "技能目录",
      library_routing: "资料库路由",
      app_development_routing: "应用开发路由",
      office_skill_routing: "办公文档路由",
      browser_and_computer_use: "浏览器与电脑控制",
      plugin_management: "插件与连接器推荐",
      expert_management: "专家包管理",
      mcp_configuration: "MCP 配置",
      html_validation: "HTML 校验",
      response_language: "响应语言",
      memory_system: "记忆系统",
      // user 消息（含运行时注入）
      "system-reminder": "系统提醒注入",
      "system-reminder:user-context": "用户上下文注入",
      "system-reminder:additional-data": "补充数据注入",
      user_info: "用户环境信息",
      identity_context: "身份与人格设定",
      product_identity: "产品身份",
      tone_and_style: "语气与风格设定",
      user_custom_instructions: "用户自定义指令",
      project_context: "项目上下文",
      project_layout: "项目目录结构",
      "connector-status": "连接器状态",
      current_time: "当前时间",
      user_query: "用户提问",
      session: "会话消息",
    };

    /**
     * 按行首 <tag> 把 system / user 消息切成若干段，并按字符数比例把分类总 token 精确分摊到各段。
     * 段名来自真实标签（含 data-role 时并入以区分同名标签），不做语义臆造；无标签文本作为「开头」单段。
     */
    function splitXmlSections(text, totalTokens) {
      const lines = String(text ?? "").split("\n");
      const sections = [];
      let name = "(开头)";
      let buf = [];
      for (const line of lines) {
        const m = line.match(/^<([A-Za-z_][\w-]*)([^>]*)>/);
        if (m) {
          if (buf.length) sections.push({ name, text: buf.join("\n") });
          const role = m[2].match(/data-role\s*=\s*["']([^"']+)["']/);
          name = role ? `${m[1]}:${role[1]}` : m[1];
          buf = [];
        }
        buf.push(line);
      }
      if (buf.length) sections.push({ name, text: buf.join("\n") });
      if (sections.length === 0) return [];

      const total = Math.max(0, Number(totalTokens) || 0);
      const weights = sections.map((s) => Math.max(1, s.text.length));
      const weightSum = weights.reduce((a, b) => a + b, 0);
      let allocated = 0;
      const items = sections.map((s, i) => {
        let tokens;
        if (i === sections.length - 1) {
          tokens = Math.max(0, total - allocated); // 末段吸收舍入误差，保证合计精确
        } else {
          tokens = Math.max(0, Math.round((weights[i] / weightSum) * total));
          allocated += tokens;
        }
        const label = XML_SECTION_LABELS[s.name] ?? s.name;
        const display = s.name === "(开头)" ? label : `${label} · <${s.name}>`;
        return { role: display, name: display, tokens, content: truncate(s.text) };
      });
      // 按估算 token 降序，便于定位最占空间的段落。
      items.sort((a, b) => b.tokens - a.tokens);
      return items;
    }

    /** content 可为字符串或 content blocks 数组，归一为可读文本。 */
    function contentToText(content) {
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
      return content
        .map((block) => {
          if (!block || typeof block !== "object") return "";
          if (block.type === "text" && typeof block.text === "string") return block.text;
          if (block.type === "image_url") return `[图片] ${block.image_url?.url ?? ""}`;
          if (block.type === "image") return "[图片]";
          try {
            return JSON.stringify(block);
          } catch {
            return "";
          }
        })
        .filter(Boolean)
        .join("\n");
    }

    /** 把详情里的 messages/tools 分桶到五类，供分类展开展示。 */
    function bucketMessages(detail) {
      const msgs = Array.isArray(detail?.messages) ? detail.messages : [];
      const tools = Array.isArray(detail?.tools) ? detail.tools : [];
      const buckets = { system: [], tools: [], user: [], assistant: [], tool: [] };
      const systemTexts = [];
      const userTexts = [];
      for (const m of msgs) {
        const role = typeof m?.role === "string" ? m.role : "unknown";
        let cat = "user";
        if (role === "system" || role === "developer") cat = "system";
        else if (role === "user") cat = "user";
        else if (role === "assistant") cat = "assistant";
        else if (role === "tool" || role === "function") cat = "tool";
        const text = contentToText(m?.content);
        if (cat === "system") systemTexts.push(text);
        else if (cat === "user") userTexts.push(text);
        else buckets[cat].push({ role, content: truncate(text) });
      }
      // 系统提示词与用户消息按真实 XML 标签分段，合计 token 与后端分类统计精确一致。
      const catTokens = (key) => (detail?.categories ?? []).find((c) => c.key === key)?.tokens ?? 0;
      if (systemTexts.length) buckets.system = splitXmlSections(systemTexts.join("\n"), catTokens("system"));
      if (userTexts.length) buckets.user = splitXmlSections(userTexts.join("\n"), catTokens("user"));
      for (const t of tools) {
        let compact;
        try {
          compact = JSON.stringify(t);
        } catch {
          compact = String(t);
        }
        let text;
        try {
          text = JSON.stringify(t, null, 2);
        } catch {
          text = String(t);
        }
        const name = t?.function?.name ?? t?.name ?? "(未命名工具)";
        buckets.tools.push({ role: `工具: ${name}`, name, tokens: estimateTokens(compact), content: truncate(text) });
      }
      // 按估算 token 降序，便于定位体积最大的工具定义。
      buckets.tools.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
      return buckets;
    }

    function Bar({ categories, total }) {
      if (!total || !categories?.length) return h("div", { style: { height: 8, background: "var(--color-border-tertiary, #444)", borderRadius: 4 } });
      return h(
        "div",
        { style: { display: "flex", height: 8, borderRadius: 4, overflow: "hidden", background: "var(--color-border-tertiary, #444)" }, title: "按估算 token 的组成占比" },
        ...categories.map((c) =>
          h("div", {
            key: c.key,
            style: { width: `${(c.share * 100).toFixed(2)}%`, background: CATEGORY_COLORS[c.key] ?? "#888" },
            title: `${CATEGORY_LABELS[c.key] ?? c.key}: ${c.tokens} tokens (${(c.share * 100).toFixed(1)}%)`,
          }),
        ),
      );
    }

    function Stat({ label, value }) {
      return h(
        "div",
        { style: { flex: 1, minWidth: 90, padding: "10px 12px", border: "1px solid var(--color-border-tertiary, #444)", borderRadius: 8 } },
        h("div", { style: { fontSize: 11, color: "var(--color-text-tertiary, #999)" } }, label),
        h("div", { style: { fontSize: 18, fontWeight: 500, marginTop: 4 } }, value),
      );
    }

    /** 单条请求的上下文详情面板：分类列表 + 可展开的逐条原文。 */
    function DetailView({ detail, loading, error, onClose }) {
      const [open, setOpen] = useState({});
      const [openItems, setOpenItems] = useState({});
      const buckets = detail ? bucketMessages(detail) : null;
      const toggle = (key) => setOpen((o) => ({ ...o, [key]: !o[key] }));
      const toggleItem = (key) => setOpenItems((o) => ({ ...o, [key]: !o[key] }));

      return h(
        "div",
        { style: { marginTop: 6, padding: 12, border: "1px solid var(--color-border-secondary, #666)", borderRadius: 8, background: "var(--color-background-secondary, rgba(0,0,0,0.15))" } },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 8 } },
          h("span", { style: { fontSize: 12, fontWeight: 500, flex: 1 } }, `上下文详情 · seq ${detail?.seq ?? "-"}`),
          h(
            "button",
            { onClick: onClose, style: { padding: "2px 8px", fontSize: 11, cursor: "pointer", border: "1px solid var(--color-border-secondary, #666)", borderRadius: 5, background: "transparent", color: "inherit" } },
            "收起",
          ),
        ),
        error && h("div", { style: { color: "var(--color-text-danger, #F87171)", fontSize: 12 } }, `详情加载失败：${error}`),
        loading && !detail && h("div", { style: { fontSize: 12, color: "var(--color-text-tertiary, #999)" } }, "加载详情…"),
        detail &&
          !error &&
          h(
            "div",
            null,
            h(
              "div",
              { style: { fontSize: 11, color: "var(--color-text-tertiary, #999)", marginBottom: 6 } },
              `${formatTime(detail.at)} · ${detail.model ?? "—"} · ${detail.messageCount ?? 0} 条消息 · ${detail.toolCount ?? 0} 项工具 · 约 ${detail.totalTokens} tok`,
            ),
            h(Bar, { categories: detail.categories, total: detail.totalTokens }),
            h(
              "div",
              { style: { marginTop: 8 } },
              ...CATEGORY_ORDER.map((key) => {
                const cat = (detail.categories ?? []).find((c) => c.key === key);
                const items = buckets?.[key] ?? [];
                const isOpen = open[key] === true;
                return h(
                  "div",
                  { key, style: { borderTop: "1px solid var(--color-border-tertiary, #333)" } },
                  h(
                    "div",
                    { onClick: () => toggle(key), style: { display: "flex", alignItems: "center", gap: 8, padding: "7px 2px", cursor: "pointer", fontSize: 12, userSelect: "none" } },
                    h("span", { style: { width: 12, color: "var(--color-text-tertiary, #999)" } }, isOpen ? "▾" : "▸"),
                    h("span", { style: { display: "inline-block", width: 8, height: 8, borderRadius: 2, background: CATEGORY_COLORS[key] } }),
                    h("span", { style: { flex: 1 } }, CATEGORY_LABELS[key], (key === "tools" || key === "system" || key === "user") && items.length > 0 ? h("span", { style: { fontSize: 10, color: "var(--color-text-tertiary, #999)", marginLeft: 6 } }, key === "tools" ? "按体积降序 · 点单项看 JSON" : "按段落降序 · 点段落看原文") : null),
                    h("span", { style: { color: "var(--color-text-tertiary, #999)" } }, `${items.length} 项`),
                    h("span", { style: { color: CATEGORY_COLORS[key], fontFamily: "var(--font-mono, monospace)" } }, `+${cat?.tokens ?? 0}`),
                  ),
                  isOpen &&
                    h(
                      "div",
                      { style: { padding: "0 2px 8px 22px" } },
                      ...(items.length === 0
                        ? [h("div", { key: "empty", style: { fontSize: 11, color: "var(--color-text-tertiary, #999)" } }, "（无）")]
                        : items.map((item, i) => {
                            const itemKey = `${key}:${i}`;
                            const itemOpen = openItems[itemKey] === true;
                            if (key === "tools" || key === "system" || key === "user") {
                              // 工具定义 / 系统提示词 / 用户消息：排行行（序号 + 名称 + token + 相对占比条），点开看原文。
                              const maxTokens = items[0]?.tokens ?? 1;
                              const share = (item.tokens ?? 0) / (cat?.tokens || 1);
                              const barWidth = maxTokens > 0 ? ((item.tokens ?? 0) / maxTokens) * 100 : 0;
                              return h(
                                "div",
                                { key: itemKey, style: { border: "1px solid var(--color-border-tertiary, #333)", borderRadius: 6, overflow: "hidden", marginBottom: 4 } },
                                h(
                                  "div",
                                  { onClick: () => toggleItem(itemKey), title: key === "tools" ? "点击查看工具定义 JSON" : key === "user" ? "点击查看该段用户消息原文" : "点击查看该段系统提示词原文", style: { display: "flex", alignItems: "center", gap: 8, padding: "5px 8px", cursor: "pointer", fontSize: 11, userSelect: "none" } },
                                  h("span", { style: { width: 16, color: "var(--color-text-tertiary, #999)", fontFamily: "var(--font-mono, monospace)" } }, `#${i + 1}`),
                                  h("span", { style: { width: 14, color: "var(--color-text-tertiary, #999)" } }, itemOpen ? "▾" : "▸"),
                                  h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, item.name ?? item.role),
                                  h("div", { style: { width: 60, height: 6, borderRadius: 3, background: "var(--color-border-tertiary, #444)", overflow: "hidden" } }, h("div", { style: { width: `${barWidth.toFixed(1)}%`, height: "100%", background: CATEGORY_COLORS[key] } })),
                                  h("span", { style: { width: 56, textAlign: "right", color: CATEGORY_COLORS[key], fontFamily: "var(--font-mono, monospace)" } }, `${item.tokens ?? 0} tok`),
                                  h("span", { style: { width: 42, textAlign: "right", color: "var(--color-text-tertiary, #999)" } }, `${(share * 100).toFixed(1)}%`),
                                ),
                                itemOpen &&
                                  h("pre", { style: { margin: 0, padding: 8, fontSize: 11, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 320, overflow: "auto", fontFamily: "var(--font-mono, monospace)", borderTop: "1px solid var(--color-border-tertiary, #333)" } }, item.content || "（空）"),
                              );
                            }
                            // 其它分类保持原有卡片式原文展示。
                            return h(
                              "div",
                              { key: itemKey, style: { marginBottom: 8, border: "1px solid var(--color-border-tertiary, #333)", borderRadius: 6, overflow: "hidden" } },
                              h("div", { style: { fontSize: 10, color: "var(--color-text-tertiary, #999)", padding: "3px 8px", background: "var(--color-background-tertiary, rgba(0,0,0,0.1))" } }, item.role),
                              h("pre", { style: { margin: 0, padding: 8, fontSize: 11, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 260, overflow: "auto", fontFamily: "var(--font-mono, monospace)" } }, item.content || "（空）"),
                            );
                          })),
                    ),
                );
              }),
            ),
            h("div", { style: { fontSize: 10, color: "var(--color-text-tertiary, #999)", marginTop: 8 } }, detail.note ?? "原文为网关透传的原始请求，仅本机可读取。"),
          ),
      );
    }

    function GatewayInsights() {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [loading, setLoading] = useState(true);
      const [paused, setPaused] = useState(false);
      const [sessionFilter, setSessionFilter] = useState("__all__");
      const [expandedSeq, setExpandedSeq] = useState(null);
      const [detailCache, setDetailCache] = useState({});
      const [detailLoadingSeq, setDetailLoadingSeq] = useState(null);
      const [detailError, setDetailError] = useState(null);

      const refresh = useCallback(async () => {
        try {
          const j = await loadHistory();
          setData(j);
          setError(null);
        } catch (e) {
          setError(e?.message ?? String(e));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        void refresh();
        if (paused) return undefined;
        const timer = setInterval(() => void refresh(), POLL_MS);
        return () => clearInterval(timer);
      }, [refresh, paused]);

      const toggleRow = useCallback(
        async (seq) => {
          if (expandedSeq === seq) {
            setExpandedSeq(null);
            return;
          }
          setExpandedSeq(seq);
          setDetailError(null);
          if (detailCache[seq]) return;
          setDetailLoadingSeq(seq);
          try {
            const d = await loadDetail(seq);
            setDetailCache((prev) => ({ ...prev, [seq]: d }));
          } catch (e) {
            setDetailError(e?.message ?? String(e));
          } finally {
            setDetailLoadingSeq(null);
          }
        },
        [expandedSeq, detailCache],
      );

      const summary = data?.summary ?? {};
      const allRows = data?.data ?? [];
      const bySession = summary.bySession ?? [];
      const rows = sessionFilter === "__all__" ? allRows : allRows.filter((r) => r.sessionId === sessionFilter);

      return h(
        "div",
        { style: { padding: "16px 20px", height: "100%", overflowY: "auto", boxSizing: "border-box", fontFamily: "var(--font-sans, inherit)" } },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 10, marginBottom: 14 } },
          h("h2", { style: { fontSize: 15, fontWeight: 500, margin: 0, flex: 1 } }, "网关请求洞察"),
          h("span", { style: { fontSize: 11, color: "var(--color-text-tertiary, #999)" } }, data?.alias?.status === "listening" ? `固定端口 ${data.alias.port}` : "动态端口"),
          h(
            "button",
            {
              onClick: () => void refresh(),
              style: { padding: "4px 10px", fontSize: 12, cursor: "pointer", border: "1px solid var(--color-border-secondary, #666)", borderRadius: 6, background: "transparent", color: "inherit" },
            },
            "刷新",
          ),
          h(
            "button",
            {
              onClick: () => setPaused((p) => !p),
              style: { padding: "4px 10px", fontSize: 12, cursor: "pointer", border: "1px solid var(--color-border-secondary, #666)", borderRadius: 6, background: "transparent", color: "inherit" },
            },
            paused ? "继续轮询" : "暂停轮询",
          ),
        ),
        error && h("div", { style: { color: "var(--color-text-danger, #F87171)", fontSize: 12, marginBottom: 12 } }, `加载失败：${error}`),
        loading && !data && h("div", { style: { fontSize: 12, color: "var(--color-text-tertiary, #999)" } }, "加载中…"),
        data &&
          !loading &&
          h(
            "div",
            null,
            h(
              "div",
              { style: { display: "flex", gap: 10, marginBottom: 16, flexWrap: "wrap" } },
              h(Stat, { label: "请求数", value: data.count ?? 0 }),
              h(Stat, { label: "累计 token", value: (summary.totalTokens ?? 0).toLocaleString() }),
              h(Stat, { label: "平均 token", value: summary.avgTokens ?? 0 }),
              h(Stat, { label: "平均耗时", value: summary.avgDurationMs == null ? "—" : `${summary.avgDurationMs} ms` }),
            ),
            h(
              "div",
              { style: { border: "1px solid var(--color-border-tertiary, #444)", borderRadius: 8, padding: 12, marginBottom: 16 } },
              h("div", { style: { fontSize: 13, fontWeight: 500, marginBottom: 8 } }, "总体组成（估算）"),
              h(Bar, { categories: Object.entries(summary.byCategory ?? {}).map(([key, tokens]) => ({ key, tokens, share: summary.totalTokens ? tokens / summary.totalTokens : 0 })), total: summary.totalTokens }),
              h(
                "div",
                { style: { display: "flex", gap: 12, marginTop: 8, flexWrap: "wrap", fontSize: 11, color: "var(--color-text-secondary, #AAA)" } },
                ...Object.entries(CATEGORY_LABELS).map(([key, label]) =>
                  h("span", { key }, h("span", { style: { display: "inline-block", width: 8, height: 8, borderRadius: 2, background: CATEGORY_COLORS[key], marginRight: 4 } }), label),
                ),
              ),
            ),
            bySession.length > 0 &&
              h(
                "div",
                { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" } },
                h("span", { style: { fontSize: 12, color: "var(--color-text-secondary, #AAA)" } }, "会话"),
                h(
                  "select",
                  {
                    value: sessionFilter,
                    onChange: (e) => setSessionFilter(e.target.value),
                    style: { padding: "4px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--color-border-secondary, #666)", background: "var(--color-background-secondary, transparent)", color: "inherit" },
                  },
                  h("option", { value: "__all__" }, `全部（${summary.sessionCount ?? bySession.length} 个会话）`),
                  ...bySession.map((s) => h("option", { key: s.id, value: s.id }, `${s.id} · ${s.requests} 次 · ${s.tokens.toLocaleString()} tok`)),
                ),
              ),
            h("div", { style: { fontSize: 13, fontWeight: 500, marginBottom: 8 } }, `请求记录（${rows.length}）· 点击任意行查看上下文详情`),
            rows.length === 0 && h("div", { style: { fontSize: 12, color: "var(--color-text-tertiary, #999)" } }, "暂无记录。发起一次经网关的补全后，这里会显示组成概览。"),
            ...rows.map((row) =>
              h(
                "div",
                { key: row.seq, style: { borderBottom: "1px solid var(--color-border-tertiary, #333)", padding: "8px 0" } },
                h(
                  "div",
                  {
                    onClick: () => void toggleRow(row.seq),
                    title: row.hasDetail === false ? "该记录未保存原文" : "点击查看上下文详情",
                    style: { display: "flex", gap: 8, fontSize: 12, marginBottom: 6, alignItems: "center", cursor: row.hasDetail === false ? "default" : "pointer", userSelect: "none" },
                  },
                  h("span", { style: { width: 12, color: "var(--color-text-tertiary, #999)" } }, expandedSeq === row.seq ? "▾" : "▸"),
                  h("span", { style: { color: "var(--color-text-tertiary, #999)", width: 70 } }, formatTime(row.at)),
                  h("span", { style: { color: "var(--color-text-tertiary, #999)", width: 92, fontFamily: "var(--font-mono, monospace)", fontSize: 11 } }, row.sessionId ?? "—"),
                  h("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, row.model ?? "—"),
                  h("span", { style: { width: 74, textAlign: "right" } }, `${row.totalTokens} tok`),
                  h("span", { style: { width: 46, textAlign: "right", color: row.status === 200 ? "var(--color-text-success, #34D399)" : "var(--color-text-danger, #F87171)" } }, row.status ?? "—"),
                  h("span", { style: { width: 40, textAlign: "right", color: "var(--color-text-tertiary, #999)" } }, row.stream ? "流" : "普通"),
                ),
                h(Bar, { categories: row.categories, total: row.totalTokens }),
                expandedSeq === row.seq &&
                  h(DetailView, {
                    key: row.seq,
                    detail: detailCache[row.seq] ?? null,
                    loading: detailLoadingSeq === row.seq,
                    error: detailError,
                    onClose: () => setExpandedSeq(null),
                  }),
              ),
            ),
            data.sessionNote && h("div", { style: { fontSize: 11, color: "var(--color-text-tertiary, #999)", marginTop: 14 } }, data.sessionNote),
            h("div", { style: { fontSize: 11, color: "var(--color-text-tertiary, #999)", marginTop: 4 } }, data.note ?? "估算值，非服务商精确计费。"),
          ),
      );
    }

    const PANEL_ID = "gateway-insights";
    const PANEL_LABEL = "网关洞察";

    // 一个极简图标组件（React 组件类型，供 sidebar 入口使用）
    function GatewayIcon({ size = 18 }) {
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, "aria-hidden": "true" },
        h("rect", { x: 3, y: 4, width: 18, height: 6, rx: 2 }),
        h("rect", { x: 3, y: 14, width: 18, height: 6, rx: 2 }),
        h("circle", { cx: 7, cy: 7, r: 1, fill: "currentColor", stroke: "none" }),
        h("circle", { cx: 7, cy: 17, r: 1, fill: "currentColor", stroke: "none" }),
      );
    }

    return {
      name: "@joyin/dsh-openai-gateway",
      inject: ["slots"],
      apply(ctx) {
        // 独立主页面：点击左侧栏入口后打开（main slot 与 panellist 用同一 key 联动）
        ctx.slots.inject("main", () =>
          ctx.slots.register(
            { name: "main", key: PANEL_ID },
            GatewayInsights,
          ),
        );
        // 左侧栏「更多」菜单入口
        ctx.slots.inject("sidebar.panellist", () =>
          ctx.slots.register(
            {
              name: "sidebar.panellist",
              id: PANEL_ID,
              order: 70,
              label: () => PANEL_LABEL,
            },
            (props) => h(GatewayIcon, { size: typeof props?.size === "number" ? props.size : 18 }),
          ),
        );
      },
    };
  },
});
