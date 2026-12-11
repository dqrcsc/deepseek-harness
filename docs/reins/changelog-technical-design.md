# Reins 应用内更新日志（Changelog & What's New）技术方案设计

本方案面向 Reins 独立迭代版本（计划在 `v1.3` 发布完成后立项推出），解决用户在自动更新或跨版本升级后“不知道新增了什么能力、不知道去哪里试用”的感知断层。方案遵循 [roadmap.md](roadmap.md) 的防冲突公约：零新增工作区包、唯一人话数据源、100% 离线可用、不改动 `latest.json` 与 CVM 镜像同步链路。

## 1. 目标与三大触达场景

1. **升级前预览（`ReinsUpdateModal`）**：后台静默下载校验完成（`phase === 'ready'`）后，用户在点击“立即更新并重启”前即可预览即将安装的新版内容；若跨多个版本升级（例如 `v1.2.1 → v1.4.0`），自动汇总 `(currentVersion, targetVersion]` 之间的全部版本亮点。
2. **升级后首次打开自动弹窗（What's New）**：升级重启后首次打开 Reins，自动展示一次「新版亮点」弹窗（合并展示自上次已读以来所有未读版本），并对重点功能提供一键「去试试 / 去设置」快捷跳转，形成“感知 → 试用”闭环。
3. **常驻历史更新日志（History Timeline）**：在「设置 → 通用 → 更新」与左侧栏底栏提供常驻「更新日志」入口，支持随时回看从 `v1.0.11` 起的完整版本时间线、按类型筛选，并随时回头试用错过的能力。

## 2. 总体架构与数据流

```mermaid
flowchart TD
    SRC["唯一数据源<br/>packages/client/ui-settings-general/src/reins-changelog.json"]

    SRC -->|"前端静态打包 (离线秒开)"| CLIENT["ReinsChangelogSource + ReinsChangelogModal<br/>(What's New 自动弹窗 / 完整历史时间线 / 去试试跳转)"]
    SRC -->|"build-reins-release 随槽位拷贝"| SLOT["~/.reins/releases/<targetVersion>/changelog.json"]
    SLOT -->|"phase === 'ready' 时安全读取"| HOST["reins-update-host.ts<br/>GET /api/reins/update/status -> pendingReleases"]
    HOST -->|"复用既有轮询，零新增请求"| MODAL["ReinsUpdateModal<br/>(升级前跨版本亮点预览)"]
```

### 为什么选“前端内置 + 读取暂存槽 `changelog.json`”

- **单一数据源**：每次发版只需在 `reins-changelog.json` 顶部追加一个版本对象，前端打包与发布包产物自动同步，无双份维护漂移。
- **支持旧版前端预览未来版本**：`ReinsUpdateModal` 仅在 `status.phase === 'ready'` 时允许触发更新，此时目标版本已经由 `upgrader.ts` 下载、通过 SHA-256 校验并解压至 `<root>/releases/<targetVersion>/`。运行中的旧版 Host 直接读取新槽根目录下的 `changelog.json`，即可在重启前拿到未来版本的完整人话说明。
- **零外部链路改动**：不扩展 `latest.json` schema，不改 `sync-mirror.sh` 与 CVM 镜像布局，离线环境同样毫秒级加载。

## 3. 数据模型与校验规则

### 3.1 `reins-changelog.json` 结构

文件位置：`packages/client/ui-settings-general/src/reins-changelog.json`（按 `version` 严格降序排列，最新在最前）：

```json
{
  "schemaVersion": 1,
  "releases": [
    {
      "version": "v1.2.1",
      "date": "2026-12-11",
      "title": {
        "zh": "修复插话粘贴长文丢失",
        "en": "Fix long-paste text loss on steering"
      },
      "summary": {
        "zh": "修复粘贴大段文字折叠成标签后按回车插话导致内容丢失的问题。",
        "en": "Preserve collapsed long-paste snippets when submitting or steering via keyboard."
      },
      "highlights": [
        {
          "id": "v1.2.1-paste-fix",
          "kind": "fix",
          "title": {
            "zh": "长文本折叠后回车/插话不再丢内容",
            "en": "Collapsed long pastes survive Enter and Ctrl+Enter steering"
          },
          "description": {
            "zh": "粘贴超过 12 行再补充说明并按 Enter / Ctrl+Enter 发送，全文与引用都会完整送达；发送失败也会保留草稿。",
            "en": "Pasted blocks stay intact alongside typed notes, file references, and quotes, and are kept on send failure."
          },
          "action": { "kind": "none" }
        }
      ]
    }
  ]
}
```

### 3.2 类型定义与前向兼容约束

在 `packages/client/ui-settings-general/src/changelog.ts` 定义共享类型与校验函数：

- **`ReinsChangelogItemKind`**：`'feature' | 'improvement' | 'fix'`（界面分别映射为「新功能」「体验优化」「问题修复」）。
- **`ReinsChangelogLocalizedText`**：`{ readonly zh: string; readonly en: string }`，客户端根据当前语言读取，非中文回退 `en`。
- **`ReinsChangelogAction`**（封闭联合，解析器遇到高版本未知 `kind` 时安全降级为 `{ kind: 'none' }`）：
  - `{ readonly kind: 'none' }`
  - `{ readonly kind: 'open-settings'; readonly sectionId: string; readonly label: ReinsChangelogLocalizedText }` — 直达对应设置页（如 `models`、`general`、`plugins`）。
  - `{ readonly kind: 'try-prompt'; readonly prompt: string; readonly label: ReinsChangelogLocalizedText }` — 关闭弹窗并将引导语写入当前会话输入框并聚焦（如 `/side `）。
  - `{ readonly kind: 'open-memory'; readonly label: ReinsChangelogLocalizedText }` — 直达记忆中心页面。
- **首批内置版本覆盖**：回溯补齐 `v1.0.11`（幽灵回复）、`v1.1.0`、`v1.2.0`、`v1.2.1`、`v1.3.0` 及本功能上线版本，统一使用面向普通用户的通俗描述，避免工程内部术语。

## 4. 三大触达交互细节

### 4.1 升级前预览（`ReinsUpdateModal`）

- 在现有版本变更条（`currentVersion → targetVersion`）下方新增可滚动预览卡片区。
- 展示 Host 返回的 `status.pendingReleases`（区间 `(currentVersion, targetVersion]`，新版在上）。
- 升级前预览**不渲染** `action` 按钮（新版尚未重启生效，避免触发不存在的入口）。
- 当 `pendingReleases` 为空或未返回时（例如暂存包为旧版构建），该预览区不渲染，原更新弹窗行为完全不变。

### 4.2 升级后首次打开自动弹窗（What's New）

- **已读水位存储**：浏览器 `localStorage` 键 `reins.changelog.lastSeenVersion`。
- **当前版本来源**：优先取 `reinsUpdate.status.currentVersion`（Reins daemon 真实运行版本）；非 daemon 源码模式下回退 `process.env.DSH_CLIENT_VERSION` 或内置清单最新版本号。
- **触发与防打扰规则**（`resolveWhatsNewReleases` 纯函数）：
  1. 正在进行首次空工作区 Onboarding（`onboardingActive === true`）时绝不弹窗；若 `lastSeenVersion` 为空且处于全新空白会话，静默写入 `lastSeenVersion = currentVersion`，避免与新手引导叠弹窗。
  2. 设置面板或 `ReinsUpdateModal` 已打开时暂缓弹窗，不抢焦点。
  3. 当存在 `lastSeenVersion` 且 `compareVersions(currentVersion, lastSeenVersion) > 0` 时，自动展示 `(lastSeenVersion, currentVersion]` 之间全部未读版本（跳过小版本的用户可一次看全）。
  4. 当 `lastSeenVersion` 缺失但检测到已有历史会话（老用户首次升级至带 Changelog 的版本）时，展示当前运行版本对应条目一次。
  5. 点击「知道了」、关闭弹窗或点击任一「去试试」按钮时，立即持久化 `lastSeenVersion = currentVersion`。
- **“去试试”动作执行**：
  - 按钮渲染前先校验当前环境能力可用性（例如目标设置页存在、记忆中心已挂载、当前存在可编辑会话输入框），不可用时隐藏按钮，不出现无效点击。
  - 点击后：标记已读 → 关闭亮点弹窗 → 执行目标跳转。
- 弹窗底部提供「查看全部历史版本」按钮（就地切换为 `history` 模式）与「知道了」主按钮。

### 4.3 常驻「更新日志」历史入口

- **入口位置**：
  - 「设置 → 通用 → 更新」中 `ReinsUpdateRow`（及非 daemon 下的版本行）新增轻量「更新日志」按钮。
  - `SettingsRoot` 左侧栏底部操作区新增紧凑入口（或与版本/设置入口收拢在同一操作组，遵循底栏留白与响应式折行规则）。
- **历史时间线弹窗（`ReinsChangelogModal`）**：
  - 宽弹窗布局（桌面约 `640px`，移动端全屏自适应），顶部提供分类筛选胶囊（全部 / 新功能 / 体验优化 / 修复）。
  - 标注「当前版本」徽标，未读版本带「NEW」标识，所有历史亮点同样支持点击「去试试 / 去设置」。

## 5. 模块落点与最小改动面

| 文件 | 变更性质 | 职责 |
|---|---|---|
| `packages/client/ui-settings-general/src/reins-changelog.json` | 新增 | 唯一结构化中英文更新日志数据源 |
| `packages/client/ui-settings-general/src/changelog.ts` | 新增 | SemVer 比较、严格 JSON 校验、区间筛选与 What's New 判定纯函数 |
| `packages/client/ui-settings-general/src/types.ts` | 扩展 | `ReinsUpdateStatusResponse` 增加可选 `pendingReleases` |
| `packages/client/ui-settings-general/src/reins-update-host.ts` | 扩展 | `phase === 'ready'` 时安全读取 `<root>/releases/<targetVersion>/changelog.json` 并过滤 `(currentVersion, targetVersion]` |
| `packages/client/ui-settings-general/src/client/reins-changelog-source.ts` | 新增 | `SnapshotStore` 管理弹窗开关/模式与 `localStorage` 已读水位 |
| `packages/client/ui-settings-general/src/client/ReinsChangelogModal.{tsx,module.css}` | 新增 | What's New 与完整历史时间线共用弹窗（通过 `shell.overlay` 挂载） |
| `packages/client/ui-settings-general/src/client/ReinsUpdateModal.{tsx,module.css}` | 扩展 | 渲染升级前 `pendingReleases` 跨版本摘要列表 |
| `packages/client/ui-settings-general/src/client/ReinsUpdateRow.tsx`、`SettingsRoot.tsx`、`index.ts`、`locales.ts` | 扩展 | 挂载常驻入口、自动弹窗协调器、动作桥接与国际化词条 |
| `scripts/build-reins-release.ts` | 扩展 | 打包槽位时将 `reins-changelog.json` 拷贝至 `slotDir/changelog.json` |
| `scripts/translation-pairing.manifest.json` | 扩展 | 提交本设计文档时登记单语文档豁免 |

## 6. 安全边界与容错约束

- **严格路径边界**：`reins-update-host.ts` 拼接暂存槽路径前，必须校验 `targetVersion` 符合 `/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u`，且规范化后的 `changelog.json` 路径严格位于 `<root>/releases/` 内，拒绝任何 `..` 或符号链接穿越。
- **体积与解析上限**：Host 读取暂存 `changelog.json` 设 512 KiB 上限；文件不存在、超限、JSON 损坏或 `schemaVersion !== 1` 时一律返回 `undefined`，绝不影响 `/api/reins/update/status` 正常返回与更新安装。
- **前向兼容**：高版本新增未知 `action.kind` 时降级为 `none`，新增未知 `kind` 分类条目安全跳过，保证老版本客户端读取未来版本 `changelog.json` 永不崩溃。
- **国际化门禁**：全部 UI 固定文案走 `locales.ts`（通过 `verify-client-ui-i18n`），正文双语字段在单测中强制非空校验。

## 7. 测试与验收矩阵

1. **数据自检与纯逻辑单测（`packages/client/ui-settings-general/tests/reins-changelog.spec.ts`）**：
   - 校验仓库内真实 `reins-changelog.json`：合法 schema、版本号唯一且严格降序、中英文标题与摘要非空、动作参数有效。
   - 校验 `filterReleasesBetween`（单版本、跨多版本、同版本/降级返回空）、`resolveWhatsNewReleases`（首次新装 Onboarding 不弹、老用户首次升级触发、跳过多版本合并、已读不复弹）及未知字段/损坏 JSON 降级。
2. **Host 路由单测（`packages/client/ui-settings-general/tests/reins-update.host.spec.ts`）**：
   - 模拟 `<root>/releases/v1.4.0/changelog.json`，验证 `phase === 'ready'` 时 `/api/reins/update/status` 返回 `(currentVersion, targetVersion]` 合并列表。
   - 验证非法 `targetVersion`（如 `../etc`）被拒绝、缺失/损坏/超限文件安全降级为无 `pendingReleases`。
3. **Client 交互单测（`packages/client/ui-settings-general/tests/reins-changelog.client.spec.tsx`）**：
   - 升级后首次打开自动弹出 What's New，Onboarding 期间抑制弹出，点击关闭写 `localStorage` 后不再复弹。
   - 点击「去试试」按钮触发目标动作、标记已读并关闭弹窗；动作目标不可用时按钮自动隐藏。
   - `ReinsUpdateModal` 正确展示 `pendingReleases` 跨版本摘要且隐藏「去试试」按钮；历史模式支持分类筛选与「当前版本」标注。
4. **发布打包单测（`scripts/reins/tests/reins.spec.ts`）**：
   - 验证打包槽位产物包含合法的 `changelog.json` 且与源文件内容一致。
5. **发版收口规范**：后续每次 Reins 发版前，按统一流程在 `reins-changelog.json` 顶部追加当前版本的大白话亮点即可。
