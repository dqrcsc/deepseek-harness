# Reins 升级路线图与防冲突架构公约（`v1.1` – `v1.6`）

本路线图基于 Reins 当前基线 `reins-v1.0.11`（上游对齐 `dsh-v0.2.3-alpha.3`）制定，并针对核心使用场景做了显式加权：**数据分析与探查、PPT 编写、方案设计等混合知识工作 > 纯大型代码开发**。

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
| Sidechat vs Branch vs Rewind | 严格遵守 append-only Session 日志铁律。`Sidechat` 为临时右栏 fork（`origin: 'side'`，不入左栏）；`Branch` 为主栏新建分支对话；`Rewind` 不删改旧事件，统一通过历史切点 fork 加工作区快照还原实现。 |
| Steer vs Queue vs Approval/Question | 当会话阻塞于 `approval`、`plan-review` 或 `question` 时，禁止触发即时 `steer`，并提示先完成当前阻塞交互；`QueueDock` 清晰分栏展示 `next-step`（即将注入下一步）与 `next-turn`（排队下一轮）。 |
| Plan / Markdown / HTML / PPT / Excel / Diff 批注与截图框选 | 严禁各预览器与截图工具各自造批注/画框 UI。由统一的 Review Annotation Bus 维护草稿池、原位定位锚点与一键回喂动作，各预览器仅提供轻量 Anchor Provider（划词 / 自动页码 / Sheet / 行号 / 画面框选坐标），截图轻量标注复用同一几何标注层。 |
| 非 Git 目录快照 vs Git `workspace-changes` | 文件历史与回滚抽象为统一接口：非 Git 目录走基于内容哈希的轻量 Turn 快照（同时覆盖 `file-tool` 与 Python/Bash 产物）；Git 仓库在 `v1.6` 升级为完整 Git 工作区联合回滚，UI 入口唯一。 |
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
    V14 --> V15["v1.5 桌面级壳层·语音多模态·迁移<br/>PWA+reins app / SenseVoice语音+朗读 / 一键迁移向导"]
    V14 --> V16["v1.6 可选工程进阶包<br/>Git Worktree并发 / Forge PR面板 / Git联合Rewind"]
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

### `v1.5` · 桌面级壳层、语音多模态与零摩擦迁移

消除浏览器 Tab 迷路与长需求打字摩擦（截图轻量标注已前移并入 `v1.4` 统一几何标注层）：

1. PWA Manifest + `reins app`（无地址栏独立窗口模式 + 快捷唤起）；
2. 本地 SenseVoice 语音输入 + Read Aloud 朗读（模型权重通过 CVM 镜像按需下载）；
3. 零摩擦迁移向导：一键导入 Codex / Claude Code 的 MCP、Skills 与 DeepSeek 官网历史记录。

### `v1.6` · 可选工程进阶包

面向偶尔的重度软件工程，严格按需开启，不增加非代码工作区复杂度：

1. 封装上游 `worktree` + `forge-bundle`，仅 Git 仓库可见的独立 Worktree 并发会话与 PR 合并闭环；
2. Git 仓库下将 `v1.2` 的回退入口无缝升级为对话分支加 Git 工作区联合 Rewind。
