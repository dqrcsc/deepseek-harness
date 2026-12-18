# Reins 升级路线图与防冲突架构公约（`v1.1` – `v1.7`）

本路线图基于 Reins 初始基线 `reins-v1.0.11`（上游对齐 `dsh-v0.2.3-alpha.3`）演进，当前已发布至 `reins-v1.4.7`（上游已对齐 `dsh-v0.3.0-rc.2`），并围绕核心使用场景做显式加权：**数据分析与探查、PPT 编写、方案设计等混合知识工作 > 纯大型代码开发**。后续规划采用**单主题小版本快发**策略，优先交付每天高频可感知的核心体验闭环。

## 1. 现状基线与真实缺口校准

通过核查仓库源码（[base/cordis.patch.yml](../../packages/bundle/base/cordis.patch.yml)、[web-app/cordis.patch.yml](../../packages/bundle/web-app/cordis.patch.yml) 等），先明确“Reins 已有、不重复建设”与“真实缺口”的边界：

| 领域 | Reins `v1.0.11` 已有能力 | 真实缺口（本次规划重点） |
|---|---|---|
| 运行中干预 | 后端已有 `mode: 'queue' \| 'steer'` 与 `QueueDock` 编辑/删除/转 Steer（[submission-policy.ts](../../packages/client/ui-conversation/src/client/input/submission-policy.ts)） | `QueueDock` 未展示已注入的 `next-step` 纠偏条、队列不支持重排、缺少与审批/提问态的显式提示 |
| 多任务监控 | 已有 `SessionStatusService` 未读轮次（[ui-session-status/src/index.ts](../../packages/client/ui-session-status/src/index.ts)）与单行待审批标记 | 缺少侧栏顶层状态筛选（待处理 / 运行中 / 未读完成）、桌面系统通知与标签页未读角标 |
| 辅助模型调用 | `session-title-first-prompt-llm`、`memory-extractor` 已有独立 `provider/model` 配置项；`input-suggestion` 已声明 purpose | 缺少统一的辅助任务模型设置页与共享槽位，三者目前各自回退主会话重推理模型 |
| 文档与交付物 | 右侧栏已内置 Markdown / HTML / PDF / Office / Excel / Code 预览（[PreviewFrame.tsx](../../packages/client/ui-sidebar-documentpreview/src/client/PreviewFrame.tsx)）及只读 Diff（[ReviewTab.tsx](../../packages/client/ui-deliverables/src/client/ReviewTab.tsx)） | 预览均为只读，缺少统一批注回喂 Agent；非 Git 目录无覆盖 Python/Bash 产物的持久文稿快照与还原 |
| 技能与生态 | `skill-filesystem` 默认扫 `.dsh/skills` 与 `.agents/skills`（[skill-filesystem/src/index.ts](../../packages/skill/skill-filesystem/src/index.ts)） | 缺少可视化挂载 `~/.codex/skills`、`~/.claude/skills` 等多源目录与同名覆盖诊断 |
| 上游实验宝藏 | 仓库已有 `client-ui-sidechat`、`client-ui-stats`、`voice-input-bundle`、`read-aloud-bundle`、`worktree`、`forge-bundle` | 尚未按 Reins 体验标准收编开启或完成 CVM 镜像按需分发闭环 |

## 2. 双防冲突架构公约（吸收合并铁律）

### 2.1 纵向防冲突：保障与 `upstream/master` 平滑同步

- **新功能默认独立包（Plugin-first）**：新增能力优先落在独立包或独立客户端插件，通过 Cordis 的 `ui-slots`、`agent/*`、`tools/*`、`session/event`、`ctx.settings` 扩展点挂载。
- **上游核心文件只加钩子、不塞业务**：如确需修改上游包（如 `ui-conversation`、`ui-workspace`、`ui-sidebar-documentpreview`），仅开放最小化的 Slot、Prop 或服务钩子，业务逻辑全部留在独立 Reins 插件内，将后续合并上游时的冲突面压到极低。
- **上游实验包零改写收编**：`client-ui-sidechat`、`client-ui-stats`、`voice-input-bundle`、`forge-bundle` 等通过 `OPTIONAL_BUNDLES` 与 Reins 运行时 overlay 启用，遵守 [experimental-package-policy.ts](../../scripts/experimental-package-policy.ts) 与 [verify-default-product-isolation.ts](../../scripts/verify-default-product-isolation.ts) 的隔离要求，不修改其上游实现。

### 2.2 横向防冲突：内部功能边界矩阵

| 容易冲突的功能组 | 统一防冲突契约 |
|---|---|
| Sidechat vs Branch vs 编辑重发 / Rewind | 严格遵守 append-only Session 日志铁律。`Sidechat` 为临时右栏 fork（`origin: 'side'`，不入左栏）；`Branch` 为主栏新建分支对话；`v1.5.2` 的编辑重发与换模型重试通过上游 `conversation.chat.user-actions` / `assistant-actions` 插槽调用按精确 `seq` 切分的 `sessionData.fork()`、`v1.7` 的 `Rewind` 叠加工作区快照还原，均不删改旧事件。 |
| Steer vs Queue vs Approval/Question | 当会话阻塞于 `approval`、`plan-review` 或 `question` 时，禁止触发即时 `steer`，并提示先完成当前阻塞交互；`QueueDock` 清晰分栏展示 `next-step`（即将注入下一步）与 `next-turn`（排队下一轮）。 |
| Plan / Markdown / HTML / PPT / Excel / Diff 批注、轻编辑与截图框选 | 严禁各预览器与截图工具各自造批注/画框 UI。由统一的 Review Annotation Bus 维护草稿池、原位定位锚点与一键回喂动作，各预览器仅提供轻量 Anchor Provider（划词 / 自动页码 / Sheet / 行号 / 画面框选坐标），截图轻量标注复用同一几何标注层；`v1.5.1` 的右侧栏轻编辑复用 `ui-sidebar-documentpreview` 内置的 CodeMirror 6（面向文本类文件局部微调），经工作区边界受控写路由落盘，写前自动触发 `artifact-snapshots` 留备份且不污染待发送批注池，并保证 CM6 虚拟滚动模式下的划词批注兼容。 |
| 非 Git 目录快照 vs Git `workspace-changes` | 文件历史、可视化对比与回滚抽象为统一接口：非 Git 目录与日常文稿走基于内容哈希的持久化 Turn 快照（同时覆盖 `file-tool`、Python/Bash 产物与 `v1.5.1` 轻编辑写前备份），`v1.6.0` 复用同一快照 Blob 与 `office-kit` 磁盘缓存提供多稿可视化对比；Git 仓库在 `v1.7` 升级为完整 Git 工作区联合回滚，UI 入口唯一。 |
| 多模型熔断路由 vs 网络层 GeoIP Failover | 网络层（`dsh-network-proxy`）只负责传输连通与节点切换；模型路由层（`v1.3`）只负责 429、配额、超时与场景分流。主会话切备选模型必记录新 `request/header` 以保护 KV Cache 与日志可回放性。 |
| Worktree / Forge PR vs 混合知识工作区 | 所有 Git 强依赖能力（Worktree 隔离、Forge PR 面板）做成按需可选 Bundle，仅在当前目录检测到 `.git` 时露出入口，不干扰数据分析/PPT/方案目录。 |

## 3. 版本演进全景与依赖关系

```mermaid
flowchart LR
    V10["v1.0.11 基线<br/>绿色分发 / 内置代理 / Memory / 检索 / 幽灵建议"] --> V11["v1.1 可控执行与高频入口<br/>Sidechat+Stats / 通知筛选 / 辅助模型槽位 / Steer可视 / Skill多源+输入效率"]
    V11 --> V12["v1.2 方案·PPT·数据精修工作台<br/>统一批注回喂 / 高层进度Focus / Web富预览 / 非Git文稿快照"]
    V11 --> V13["v1.3 韧性·权限·记忆治理<br/>多模型熔断路由 / 命令前缀白名单 / Memory Tidy+知识源"]
    V13 --> V131["v1.3.1 更新日志与发版加固<br/>升级前预览 / What's New / 闭包门禁+自动回滚"]
    V131 --> V132["v1.3.2 每日 Token 用量看板<br/>左侧栏宽屏柱状图 / 小时桶本地时区 / 历史回填"]
    V12 --> V14["v1.4 极速预览与类 Codex 原位审阅<br/>PPT后台预热+无闪烁刷新 / 原位划词+双向定位 / 画面框选+截图轻量标注"]
    V132 -.-> V14
    V14 --> V141["v1.4.1 / v1.4.2 代理更新加固<br/>系统代理自动发现 / Range断点续传 / 离线激活 / 连接即时释放"]
    V141 --> V143["v1.4.3 上游 dsh-v0.3.0-rc.2 内核同步<br/>IM机器人 / 重启续跑 / CUA正式版+动效 / Node 24.22.3"]
    V143 --> V144["v1.4.4 用量看板明细与任务检索<br/>任务归集 / 会话检索 / 轮次下钻 / 一键直达"]
    V144 --> V145["v1.4.5 自定义模型别名与用量双显<br/>弹窗与行内配置 / 选择器别名显示 / 用量双显"]
    V145 --> V146["v1.4.6 / v1.4.7 主界面收敛与检查更新热修<br/>记忆·用量·回收站入设置 / 底栏回归官方 / 修复首点检查更新竞态"]
    V146 --> V150["v1.5.0 交付最后一公里<br/>富文本复制 / 一键导出docx·pdf·单文件html"]
    V150 --> V151["v1.5.1 右侧栏轻编辑保存<br/>复用CM6轻编辑 / 写前快照 / CM6批注兼容"]
    V151 --> V152["v1.5.2 高频对话控场<br/>插槽式编辑重发 / 换模型重试"]
    V152 --> V153["v1.5.3 上下文细分与引导压缩<br/>扩展ContextMeter细项 / 带重点保留/compact"]
    V153 --> V160["v1.6.0 多稿可视化对比与产出物总览<br/>PPT·PDF·Word·图同页对比 / 会话产出物清单"]
    V160 --> V161["v1.6.1 Excel/CSV 数据探查增强<br/>列统计画像 / 选中列快捷图表预览"]
    V161 --> V17["v1.7 可选工程进阶包<br/>Git Worktree并发 / Forge PR面板 / Git联合Rewind"]
```

## 4. 各版本整合清单

### `v1.1`（已发布）· 可控执行与高频入口

每天每轮立即可感知的低侵入提效包，详细设计见 [v1.1-technical-design.md](v1.1-technical-design.md)：

1. 收编上游高价值实验包：通过 Reins 运行时 overlay 开箱启用 `client-ui-sidechat`（`/side`）与 `client-ui-stats`（统计页签）；
2. 多任务指挥台：左侧栏顶层状态筛选条（待处理 / 运行中 / 未读完成）+ 浏览器系统通知 + 标签页未读角标；
3. 统一辅助任务模型槽位：一处配置轻量模型，统一接管会话标题、记忆提取、回合后幽灵建议；
4. `QueueDock` 精修：`next-step` 纠偏态可视化、队列顺序重排、阻塞态防误发提示；
5. 输入与技能资产提效：长文本粘贴折叠芯片、Prompt 模板收藏夹、可视化配置 `~/.codex/skills` / `~/.claude/skills` 等多源目录与同名覆盖诊断。

### `v1.2`（已发布，含 `v1.2.1` 热修）· 方案、PPT 与数据报告精修工作台

专为数据分析、探查、PPT 编写与方案设计打造的代差级交付闭环，详细设计见 [v1.2-technical-design.md](v1.2-technical-design.md)：

1. 统一右侧栏 Artifact 批注总线（覆盖 Markdown 方案、Plan、HTML 报告、PPT/PDF/Excel 分页批注与 `ReviewTab` 代码 Diff 行内批注）；
2. 兼容非 Git 目录的持久化文稿轻量快照（同时捕获 `file-tool` 与 Python/Bash 生成的文稿产物，支持多稿对比与安全还原）；
3. 高层任务进度条与折叠态 Focus 摘要，为长数据探查和方案生成降噪；
4. Web 端 Excel/CSV 筛选排序聚合、HTML 报告变更刷新与视口切换、Markdown TOC 与 Mermaid 导出。

### `v1.3`（已发布）· 多模型韧性、精细权限与记忆治理

巩固 Reins 模型中立、内置代理与跨项目记忆的差异化护城河，详细设计见 [v1.3-technical-design.md](v1.3-technical-design.md)：

1. 场景化多模型路由（主对话 / 规划 / Subagent / 辅助任务）+ 429/配额/超时自动切换备选模型与消耗看板；
2. 细粒度审批记忆（本次 / 本会话命令前缀 / 项目永久白名单）+ 沙盒边界与内置代理出网统一安全面板；
3. Memory 中心按需 Tidy（去重、冲突、过期审阅）+ 对话结论一键沉淀 + Workspace 常驻只读参考目录（Context Pack）；
4. 提示词模板工作台重构（修复窄弹窗截断、分类筛选、星标置顶、变量高亮与填空实时预览、JSON 导入导出）+ 左下角安装更新红点强提醒（宽/窄侧栏与设置页联动）。

### `v1.3.1`（已发布）· 应用内更新日志、发版闭包门禁与自动回滚

在 `v1.3` 完成后优先推出的轻量快发版，打通自动更新前后的用户感知闭环并加固发布稳定性，详细设计见 [changelog-technical-design.md](changelog-technical-design.md)：

1. 单一中英文通俗数据源 `reins-changelog.json`（覆盖 `v1.0.11` 起的完整版本时间线）并随发布槽位拷贝至 `changelog.json`，100% 离线可用且不改动 `latest.json` 与 CVM 同步链路；
2. 升级前预览（`ReinsUpdateModal`）：暂存新版本就绪时自动汇总 `(currentVersion, targetVersion]` 跨版本亮点；
3. 升级后首次打开自动弹出「新版亮点（What's New）」并支持一键「去试试 / 去设置」直达，配合设置页与侧栏底栏常驻历史更新日志时间线；
4. 合并修复 `v1.3.0` 分片 chunk 漏打导致的启动插件报错，新增 AST 相对导入闭包门禁与升级后核心 Web 插件健康检测自动回滚机制。

### `v1.3.2`（已发布，含 `v1.3.3` 热修）· 每日 Token 用量看板与账本可靠性修复

紧接 `v1.3.1` 推出的独立快发版，补齐 Codex 风格的每日 Token 消耗可视化，并根治 `v1.3.0` 用量账本的持久化与口径隐患，详细设计见 [v1.3.2-token-usage-design.md](v1.3.2-token-usage-design.md)：

1. 左侧栏独立宽屏主页面「用量（Usage）」（与「记忆」「定时任务」「插件」并列，暂不做费用估算）：提供近 `7 / 14 / 30 / 90` 天本地自然日堆叠柱状图（未缓存输入 / 缓存命中 / 缓存写入 / 输出）、今日用量与缓存命中率 KPI 卡、点击单日下钻、主对话与辅助任务占比、按模型明细表及 CSV/JSON 导出；
2. 账本可靠性与防出入改造：修复重启先聊天覆写历史 `usage-rollup.json` 的竞态 Bug，切换至 `ctx.on('llm/stream')` 全量只读采集、UTC 小时桶落盘按本地时区精确聚合，并严格对齐 DSH 非重叠 Token 口径；
3. 本地历史会话冷启动幂等回填：通过官方 `sessionPersistence` 读取升级前历史会话（严格跳过 Fork/Sidechat 继承前缀 `inheritedEventCount`），实现历史不翻倍、升级后无缝衔接。

### `v1.4`（已发布）· 极速预览与类 Codex 原位审阅工作台

将 `v1.2` 已跑通的预览与批注管道从“可用”打磨到“丝滑自然”，直击 PPT、方案与数据报告高频修改体验，详细设计见 [v1.4-technical-design.md](v1.4-technical-design.md)：

1. **Office / PPT 预览提速与流畅渲染**：AI 产出或修改 `.pptx` / `.docx` 后后台静默预转换（点开直接命中缓存）、LibreOffice 进程复用保活、文件刷新保留旧画面无闪烁替换（stale-while-revalidate）、合理调优导出 DPI 与幻灯片缩略图快速跳页；
2. **类 Codex 原位定位与流畅批注交互**：Markdown / Plan / Code 划词原地浮出快捷批注气泡、正文持久化高亮锚点、点击批注双向滚动定位；PPT / PDF 自动同步当前可视页码，彻底替代手填页码；
3. **统一画面框选与截图轻量标注**：支持在 PPT / PDF / HTML 报告 / 图片预览上直接点选或框选局部区域添加批注（回喂 AI 自动附带页码与局部裁图/坐标实现“指哪改哪”），并复用同一套几何标注层承接粘贴截图后的红框、箭头、马赛克轻量标注；
4. **精修闭环复核**：批注支持原位编辑、单条/批量回喂，并在 AI 改完新稿后核对批注处理状态。

### `v1.4.1`（已发布，含 `v1.4.2` 热修）· 代理自适应自动更新、断点续传与离线激活

补齐办公网与代理环境下后台自动更新与 CLI 升级的可靠性闭环（变更记录见 [reins-changelog.json](../../packages/client/ui-settings-general/src/reins-changelog.json)）：

1. 零依赖 HTTP(S) 代理自动发现（`config.proxy` / `REINS_PROXY` / 环境变量 / Windows 注册表 / macOS `scutil`）与智能双路径回退（国内 CVM 镜像直连优先、受阻切代理；GitHub 源代理优先、异常回退直连）；
2. 大安装包 HTTP Range 断点续传（`.partial-<version>--<file>`）与 Windows 解压防杀软短时锁目录重试；
3. `reins upgrade --staged` 离线激活本地待装版本、断网自动离线兜底、`reins doctor` 分离探测 CVM 与 GitHub、前端更新状态首探异常自动恢复与诊断展示；
4. `v1.4.2` 热修：代理请求与 HTTPS `CONNECT` 隧道禁用 keep-alive 并在结束、重定向、取消或异常时即时销毁底层 socket，消除短命 CLI 退出滞留。

### `v1.4.3`（已发布）· 上游 `dsh-v0.3.0-rc.2` 内核同步、IM 机器人与 CUA 正式版

全量吸收上游 `dsh-v0.3.0-rc.2` 内核同时完整保留 Reins 独立发行口径与全部自有特性（变更记录见 [reins-changelog.json](../../packages/client/ui-settings-general/src/reins-changelog.json)）：

1. 内核升级至 `dsh-v0.3.0-rc.2`（`SessionStore` / `SessionData` 拆分、按精确事件 `seq` 分叉的 `sessionData.fork()`、Node `24.22.3` + Python `3.12.14` 锁定运行时、CodeMirror 6 虚拟滚动源码预览与 `libreoffice-kit 0.2.5`）；
2. 纳入内置可选包 `@deepseek-ai/dsh-im-bundle`（飞书 / QQ 机器人）、`@deepseek-ai/dsh-session-auto-resume`（Host 重启断点续跑恢复卡片）与 `@deepseek-ai/dsh-client-ui-connectors`（官方连接器 + 图形化 MCP 管理与 Codex / Claude Code MCP 一键导入），保持 `@deepseek-ai/dsh-remote-config` 默认关闭；后续可按需评估将 `session-auto-resume` 与 `client-ui-connectors` 纳入 `REINS_DEFAULT_OPTIONAL_BUNDLES` 默认开启；
3. Computer Use 切换至正式路径 `packages/computer-use/cua-*`（含 Windows `net48` Helper），并在 Reins 发布打包中同步内置 `@deepseek-ai/dsh-cua-animations` 原生窗口边框与指针动效；
4. 同步到位多项高价值上游能力：`deepseek-chat-import` 转正并集成至「设置 → 通用 → 数据管理」（支持账号一键导入与 5 GiB ZIP64，配合 `v1.1` Skills 多源发现与 `client-ui-connectors` MCP 导入，生态迁移闭环已完整具备）、`ContextMeter` 三段占比面板、`Chat` 纯对话预设、拖拽历史会话到输入框引用、`Sidechat` 划词直开与引用回主草稿，以及 `conversation.chat.user-actions` / `assistant-actions` 独立插槽。

### `v1.4.4`（已发布 · 插队快发）· 用量看板明细、任务→Session 检索与轮次下钻

紧接 `v1.4.3` 推出的独立快发版，在 `v1.3.2` 每日 Token 用量看板之上补齐「按任务归集 / 按独立会话检索、统计、轮次明细下钻与一键直达会话」闭环，详细设计见 [v1.4.4-usage-drilldown-design.md](v1.4.4-usage-drilldown-design.md)：

1. **会话级热聚合账本（`usage-sessions.json` v1）与历史回填**：复用 `ctx.on('llm/stream')` 全量透传的 `sessionId` 实时记账，独立于 `usage-rollup.json`（v2 向后兼容）落盘 90 天小时级会话索引，并在首次查询时幂等回填历史持久化会话（跳过 `inheritedEventCount` 防 Fork 翻倍）；
2. **双视角任务→Session 归集统计与多维检索**：提供 `GET /api/models.usageBreakdown`，支持「按任务归集」（主会话自动归集其 Subagent、Sidechat 与后台辅助调用；定时任务 `Schedule` 自动归集全部关联与投放会话）与「按独立会话」双视角切换，联动关键词搜索、单日锁定、工作区、来源类型、模型与排序，并实时汇总当前检索结果总 Token 与缓存命中率；
3. **轮次级明细懒加载、一键跳转与明细导出**：提供 `GET /api/models.usageSessionDetail` 按需读取单会话每轮（Turn）提问摘要、步数、工具调用数、模型与 Token 消耗；支持一键直达原会话（`uiWorkspace.openSession`）及当前筛选明细 CSV / JSON 导出。

### `v1.4.5`（已发布 · 插队快发）· 自定义模型别名与用量统计双显

紧接 `v1.4.4` 推出的单主题快发版，在不改动后端配置 Schema、会话事件协议与用量账本格式的前提下复用 `models[].name`，为所有已配置模型提供可选自定义别名与全链路双显体验，详细设计见 [v1.4.5-model-alias-design.md](v1.4.5-model-alias-design.md)：

1. **提供商配置双入口快速设别名**：在「获取可用模型」弹窗（520px 桌面单行双列、窄屏单列）中勾选候选模型即可右侧直接填写可选别名，并支持按已有别名反向搜索；在提供商模型列表折叠行直接提供行内别名输入框（聚焦自动暂停行拖拽、失焦自动清理空白与冗余 `name === id`），展开行清晰标注「模型 ID / 别名」标签；留空默认回退真实模型名；
2. **全端模型选择器仅显别名 + 真实 ID 检索/悬停**：会话输入框 `ModelSelect`、`/model` 快捷命令弹窗、辅助任务模型卡片与场景路由（Plan Mode / 故障切换）统一展示别名，悬停提示底层真实模型 ID，搜索同时支持别名与真实模型 ID；
3. **用量统计与导出双显示（别名 + 真实模型）**：用量看板的按模型汇总表、单日下钻、任务/会话明细筛选与拆分芯片、轮次明细表，场景路由用量表及聊天每轮 `TurnUsagePanel` 浮层统一双显别名与 `provider / model`（未设别名时保持单行不重复），CSV / JSON 导出同步补充别名字段，并在模型配置变更时实时刷新。

### `v1.4.6`（已发布，含 `v1.4.7` 热修）· 主界面左侧栏精简收敛与设置收纳

将 Reins 扩展面板统一收纳回设置二级入口，使主界面左侧边栏与底栏回归官方 DeepSeek Harness 的极简结构（变更记录见 [reins-changelog.json](../../packages/client/ui-settings-general/src/reins-changelog.json)）：

1. **一级侧栏入口收纳至设置页**：将「记忆中心（`memories`）」与「Token 用量看板（`usage`）」移出主导航，注册为设置页独立分区并适配弹窗列宽；保留回复引用胶囊与模型路由卡片的一键直达跳转；
2. **回收站移入设置页**：移除工作区列表底部的常驻内联回收站抽屉，新增「设置 → 回收站（`trash-sessions`）」按工作区分组管理已删除会话（支持本地化默认工作区标题、单个恢复、永久删除确认弹窗与清空回收站），并接通移入回收站 Toast 的直达跳转；
3. **左下角底栏对齐官方**：恢复账户菜单为官方单按钮入口（移除平铺设置按钮与明暗切换按钮），移除侧栏更新日志按钮、升级自动弹窗、红点提醒以及激活代理时浮出的底栏网络代理状态胶囊（保留设置页内的更新日志按钮与「网络与代理」完整配置）；
4. **`v1.4.7` 热修**：修复「设置 → 通用 → 应用更新」点击「检查更新」时因 Host 异步信号文件与前端立即拉状态竞态导致首次点击看似无响应并回退 30 秒慢轮询的问题，同时重试检查期间隐藏过期错误明细。

### `v1.5.x` · 顺手微调、丝滑控场与体面交付（单主题小版本快发系列）

聚焦日常数据分析、PPT 与方案写作中最频繁的 4 个核心体验卡点，充分复用 `dsh-v0.3.0-rc.2` 新底座，拆分为 4 个低耦合小版本逐个快发：

#### `v1.5.0` · 交付最后一公里：富文本复制与一键干净导出

1. **富文本复制（Rich Text Clipboard）**：对话回复条、Markdown 预览与表格预览支持一键复制富文本（`ClipboardItem` 同时写入 `text/html` 与 `text/plain`），直接粘贴到飞书、钉钉、Word、邮件或 Notion 时完整保留标题层级、加粗、清晰表格与渲染后的 Mermaid / 公式；
2. **干净交付件一键导出**：Markdown / HTML 预览及单条总结支持一键导出排版美观的 `.docx`、`.pdf` 与独立单文件 `.html`（内联样式与图表图片），复用仓库已内置的 `office-kit`（`libreoffice-kit 0.2.5`）转换能力，免装外部 Pandoc 或额外浏览器。

#### `v1.5.1` · 右侧栏轻编辑与即时保存

1. **复用 CodeMirror 6 实现最后 5% 顺手自改**：直接复用 `ui-sidebar-documentpreview` 已内置的 CodeMirror 6，支持 Markdown / HTML / Code / JSON / YAML / CSV 预览一键切换轻编辑模式与 `Cmd/Ctrl+S` 保存，零新增编辑器依赖；
2. **安全边界、防丢稿与 CM6 批注兼容**：新增受工作区边界校验的轻量写回路由，每次手动保存前自动触发 `artifact-snapshots` 写入 `pre-edit` 备份，保存后即时刷新预览并供 AI 下轮直接读取；同步验证并补齐 `v1.4` 代码划词批注在「新版文件预览（CM6 虚拟滚动）」模式下的定位兼容。

#### `v1.5.2` · 高频对话控场：一键编辑重发与换模型重试

1. **低侵入插槽式原位编辑并重跑**：通过上游 `conversation.chat.user-actions` 插槽为用户消息提供「编辑并重跑」，一步修改原需求并开启新分支重新执行，零侵入上游聊天流核心；
2. **重新生成与换模型重试**：通过 `conversation.chat.assistant-actions` 插槽为 AI 回复提供「重新生成」与「换模型重试」，底层统一复用按精确事件 `seq` 切分的 append-only `sessionData.fork()`，完整保留历史记录与可回放性。

#### `v1.5.3` · 上下文细分透视与引导式压缩

1. **扩展现有 `ContextMeter` 细分占用**：复用上游已有的 `ContextMeter` 三段占比面板（系统提示 / 工具定义 / 对话消息），进一步拆解 `messageTokens` 中的**大工具输出**、**图片附件**以及**记忆 / Context Pack** 占用占比，精准定位长对话变慢与缓存抖动的根因；
2. **面板直达引导式压缩**：在 `ContextMeter` 面板内嵌一键压缩入口，并扩展 `/compact` 支持输入一句「保留重点」（如保留已确认指标口径与当前方案大纲）触发定向上下文精简。

### `v1.6.x` · 多稿验收与数据探查（单主题小版本快发系列）

深化 PPT / 报告多轮改稿验收与 Excel / CSV 交互探查：

#### `v1.6.0` · PPT / 文档可视化改稿对比与产出物总览

1. **二进制文稿同页可视化对比**：复用 `v1.2` `artifact-snapshots` 持久化快照 Blob 与 `v1.4` `office-kit` 内容哈希磁盘缓存，对 `.pptx` / `.docx` / `.pdf` / 图片支持任意两稿同页左右并排或滑块对比，并与待复核批注联动逐页验收；
2. **本会话产出物总览（Deliverables Hub）**：右侧栏聚合当前会话各轮生成或修改的 PPT、文档、Excel、图表与 HTML 报告，支持标为「终稿」、快捷预览、定位所在目录与一键打包导出交付合集。

#### `v1.6.1` · Excel / CSV 交互数据探查增强

1. **列数据画像**：在现有表格筛选排序与基础聚合（`excel/analytics.ts`）之上补齐全表/单列画像（缺失率、去重计数、Top 频次分布、分位数与异常极值提示）；
2. **选中列快捷图表预览**：支持选定维度列与指标列一键预览纯前端轻量 SVG 图表（柱状 / 折线 / 饼图 / 散点），支持复制图片或送入批注交给 AI 精修。

### `v1.7` · 可选工程进阶包

面向偶尔的重度软件工程，严格按需开启，不增加非代码工作区复杂度：

1. 收编上游已强化的 `worktree` + `forge-bundle`（支持右侧栏 PR 审阅 Tab、`glab` 登录态与 worktree 分支前缀记忆），仅 Git 仓库可见独立 Worktree 并发会话与 PR 合并闭环；
2. Git 仓库下将 `v1.2` 的回退入口无缝升级为对话分支加 Git 工作区联合 Rewind。

## 5. 暂缓 / 按需备选池

以下方向因日常使用频率较低或上游已提供可手动开启的实验包，当前暂不投入开发，保留为按需重新排期的备选池：

- **桌面级独立壳层**：PWA Manifest / 图标 Reins 品牌化与 `reins app`（Chromium `--app=` 独立无地址栏窗口 + 快捷唤起）；
- **本地 SenseVoice 语音输入 + Read Aloud 朗读**：上游 `voice-input-bundle` 与 `read-aloud-bundle` 仍保留在插件页实验列表供按需手动开启，暂不投入 CVM 模型镜像、跨平台 `sherpa-onnx` 裁剪与免账号本地 TTS 扩展。
