# Third-Party Notices

本插件包含来自第三方项目的算法移植，特此声明。

---

## dsh-context

- **项目**：dsh-context — <https://github.com/bowenliang123/dsh-context>
- **作者**：bowenliang123
- **许可证**：Apache License, Version 2.0（<https://www.apache.org/licenses/LICENSE-2.0>）
- **移植范围**：
  - `src/shared/estimate.ts` — `CHARS_PER_TOKEN` / `ROLE_OVERHEAD` / `BLOCK_OVERHEAD` 常量及「字符数 ÷ 4 + 开销」的 token 估算方法。
  - `src/shared/categories.ts` — 组成分类（system / tools / user / assistant / tool）与按 token 数计算占比的思路。
- **落地文件**：`context.js`（本插件）
- **修改说明**：
  - TypeScript 改写为 JavaScript；去除 CSS 颜色变量与 DSH 专有的 `inject` / `skill` 分类（OpenAI messages 无对应语义）。
  - 保留原算法口径（估算值，非服务商精确计费值）；增加 `tools`（function calling 定义）的 token 估算并计入 `tools` 类。
  - 未复制原项目源码文件，仅移植算法思路与常量。

Apache License 2.0 全文见：<https://www.apache.org/licenses/LICENSE-2.0>

> 保留声明要求（Apache-2.0 第 4 条）：再分发时需向接收方提供本声明，并保留原项目的版权、专利、商标及归属声明。原项目版权归其作者所有。
