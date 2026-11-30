# 架构地图与治理进度

本页用于选择可独立交付的重构。运行时契约、文件格式和组件规范分别以[架构说明](architecture-notes.md)、[数据说明](data-notes.md)和[界面规范](ui-guidelines.md)所指的实现为准。调查起点为 `b991fa34`。

## 依赖与运行边界

```mermaid
flowchart TD
    Browser[浏览器面板] -->|HTTP| CLI[CLI 服务]
    Renderer[Desktop 窗口和托盘] --> Preload[window.tud]
    Preload --> Rust[Tauri 宿主]
    Rust --> Sidecar[Node sidecar]
    Sidecar --> Worker[采集与会话分析子进程]
    Sidecar --> API[Core local-api]
    CLI --> API
    Worker --> Core[Core 解析和查询]
    API --> Core
    CLI -->|只读命令| Core
    Core --> Data[配置、游标、统计桶、快照]
    Renderer -->|复用页面和组件| Dashboard[Dashboard 源码]
    Browser --> Dashboard
    Dashboard --> Pure[Core 浏览器子入口和 i18n]
    Renderer --> Pure
```

CLI 构建时打入 Dashboard dist，独立部署的 Dashboard 也能通过 HTTP 消费 API。Desktop renderer 直接引用部分 Dashboard 页面，两个 Vite 项目分别解析自己的 `@/`。修改共享页面前须确认注入的 API、Tailwind 扫描目录和宿主路由。Node 服务、读磁盘的命令和浏览器模块有不同的加载边界。

在 `bcdb1cc3` 按两个宿主的别名分别解析静态导入、再加入可解析的字面量动态导入，均未发现文件级循环。Desktop renderer 有 61 处静态导入指向 Dashboard；反方向的 5 处值导入只使用不依赖平台的 `apps/desktop/src/shared/appearance.ts`，由[主题设计决策](superpowers/specs/2026-11-13-appearance-themes-design.md)约定。Desktop 主窗口可达的 Dashboard 源码中有 114 处引用在该宿主下解析到 40 个 Desktop 模块，包含会话页面的 IPC 数据入口。此统计不解析计算出的模块名、原生调用或运行时注入的 IPC。

## 所有权与并行修改边界

| 业务概念或运行状态 | 权威入口 | 调用方与验证 |
| --- | --- | --- |
| 统计桶、Token 口径与来源 | Core `types.ts`、`parsers/`、`sync/index.ts` | 增量游标及快照替换由各来源决定。用合成日志、旧版游标和重复同步验证 |
| 持久配置、文件锁与互斥运行 | Core `config.ts`、`data-transaction.ts`、`runtime-pid.ts` | CLI 与 Desktop 共用一个数据目录时必须按 owner 协议运行 |
| 磁盘历史、内存索引与封存日 | Core `queue/`、`server/state.ts`、`aggregate-cache.ts` | 写入改变桶版本，查询缓存按实际依赖失效。备份、回放、扩大范围分别验证 |
| 生效价格、数值归属与报表 | Core `pricing/`、`usage-report.ts`、`usage-trend.ts` | CLI 只读查询和 runtime API 共用口径。测试余额、部分计价、滚动窗口与本地自然日 |
| 会话范围、分页与分析快照 | Core `session-query.ts`，Desktop `main/session-analysis-host.ts` | API 持有范围缓存，Desktop 另管分析子进程与快照版本 |
| 额度、身份及权限 | Core `quota/` 持有配置、调度与历史，Desktop `sidecar/quotas.ts` 持有会话授权 | 平台 reader 负责读取登录状态，Rust 按窗口授权，Node 校验本地 API 的方法与路径。用虚构账户状态验证 |
| 同步失败、退避与日志 | Core `sync/poll-backoff.ts`、`debug-log.ts`，Desktop `main/local-runtime.ts` | 采集错误按来源呈现，进程退出和读请求超时分别由其生命周期所有者处理 |
| 窗口、托盘、快捷键和更新 | Desktop `src-tauri/src/`；preload 提供窗口内桥接 | 原生窗口与系统操作验证见[运行说明](runtime-notes.md)，合成 renderer 测试仅覆盖其装配的传输 |
| 界面布局、交互与偏好 | Dashboard 与 Desktop renderer；现有共享组件见[UI 清单](ui-guidelines.md) | HTTP、演示时钟、桌面桥接和宿主窗口各有独立入口。语言资源由 `packages/i18n` 提供 |
| 环境变量、开发实例与发布 | Core `paths.ts`；`scripts/dev-instance.mjs`；包清单、Vite 配置、根脚本和 CI | 各 worktree 隔离数据与端口；发行版依赖平台构建、升级与包验收，参见[发布规范](../RELEASE.md) |

## 决策记录

| 事项 | 选择及原因 | 保留的契约 |
| --- | --- | --- |
| Core 的静态循环 | 配置、队列和来源解析器直接依赖共用的叶模块。改为延迟导入只会隐藏依赖，注入文件服务则会把参数传到更多调用方 | npm 根导出、原子替换的权限与退避、来源排除、项目归属和游标 |
| 两个渲染器 | 先迁移语义一致的类型和纯逻辑。整体合并待架构决策。基线 119 个同路径文件，43 对 Git blob 相同（含 13 对资源），其余包含宿主适配和已有转导出 | Web 子路径与演示、Desktop hash 路由与托盘/宠物入口 |
| 进程及认证边界 | 保留 Rust 窗口授权、Node 方法与路径校验、事件接收窗口过滤。保留采集 worker 与只读分析 worker 各自的退出恢复协议 | 原生授权、会话隔离、单写入方和重试行为 |

## 任务池与验收

| 状态 | 工作项 | 闭环条件 |
| --- | --- | --- |
| 已完成 | 解除 Core 两个静态环 | 基线守卫检出两条环，迁移后为零。631 个根运行时导出名称一致。Core 测试通过 1054 项，跳过 2 项；定价脚本可单独执行。[静态导入检查](../packages/core/test/module-boundaries.test.ts) |
| 已完成 | 报表与趋势共用有效桶及覆盖范围 | [选择规则](../packages/core/src/usage-selection.ts)保留请求范围与实际采集起点。趋势按一次费用解释填充模型、点位和排序。负会话数的样例在迁移前多计 100 万 Token，回归测试现与报表一致 |
| 已完成 | 两端的范围查询缓存及用量响应类型 | 两端消费 Core 定义的九种响应类型与 [RangeQueryCache](../packages/core/src/range-query-cache.ts)，保留旧响应可缺省的项目明细。乱序、挂起刷新、失败、零值与容量测试随实现迁移，两端保留宿主联动测试 |
| 已完成 | 刷新后的图表、项目与费用 | 两端复用[视图字段比较](../packages/dashboard/src/lib/stabilize-dashboard-data.ts)。只有完整相等的字段才沿用上次的引用。每次取数均读取当前日数据；已访问范围仍可即时展示上次结果。回归样例覆盖总量相同的每日修订、项目更名、低于一美分的费用变化和切回范围 |
| 已完成 | 干净工作区及三条界面验收路径 | 根测试先生成 i18n 的包入口再读取翻译目录。浏览器及合成桥接覆盖实际的五个设置栏目；真实 WebView 对照同一合成运行时核实整组卡片身份、四列占满网格、窄屏单列。会话详情另经生产构建验证 |
| 已完成 | 两端查询日期、缓存键和小时取数范围 | 两端共用 [dashboard-range](../packages/core/src/dashboard-range.ts)。演示时钟和系统时钟在各宿主入口注入。自定义日期、滚动 24 小时、上海午夜和请求覆盖范围分别验证；Desktop 共享日期选择器及分享窗口沿用宿主适配 |
| 已完成 | 报表、API、持久偏好和会话链接的自然日校验 | [isCalendarDate](../packages/core/src/timezone.ts)判定日期是否存在，各调用方保有范围限制和时间戳规则。旧包导出名继续可用，闰年和四位年份边界随测试运行 |
| 已完成 | 同步来源的有序表、别名、分派及状态计数 | [来源表](../packages/core/src/sync/sources.ts)独立于解析器，类型检查覆盖 42 种分派；保留公开参数和直接调用各自接受的拼写。39 项状态从扫描历史 39 次降为 1 次。与基线逐项比对 Hook 开关与 Cursor 错误组合，保留顺序、消息和旧计数函数的 npm 导出 |
| 已完成 | Desktop provider 的元数据与 reader 分派 | 元数据表和读取函数分别对 `QuotaProviderId` 做穷举检查。新增来源必须同时提供展示信息和读取实现；元数据经桥接序列化，读取函数保留在 sidecar |
| 已完成 | 额度面板快捷键 | [Rust 宿主](../apps/desktop/src-tauri/src/quota_shortcut.rs)独占注册与按键分派，启动恢复与编辑串行。先预留、再保存、最后切换。写入失败沿用旧键；已保存而旧键释放失败，则只响应新键并提示退出可解除占用。重新选用释放状态不明的键须先取得新的注册成功回执。Rust 测试覆盖回滚、并发、退出和连续切换，Windows WebView 设置页覆盖启停与故障提示 |
| 已完成 | 两端图表转换、设计常量、刷新订阅和展示辅助函数 | 两端消费 Dashboard 的同一组纯函数和浏览器工具。宿主各自提供时钟、API 和只读演示标志。额度展示规则直接来自 Core 子入口；浏览器 TypeScript 依赖树由[边界测试](../packages/dashboard/src/lib/module-boundaries.test.ts)约束，可达的 Desktop 源码仅限已有外观叶模块 |
| 已完成 | Windows 中文路径归档与 macOS 原生测试构建 | 源码打包覆盖 Unicode 文件名，macOS 调试构建共用一个 Tauri context。sidecar 打包测试解析临时目录的真实路径，并逐目标核对原生库、ABI 和输出目录 |
| 待确认 | 旧统计记录缺乏来源身份或覆盖证据 | Trae 本地库只覆盖 API 日汇总的一部分、旧 ZCode 截断游标遇到残缺数据库，以及无指纹无会话 ID 的旧 Codex 日志被压缩或替换时，现有记录不足以区分同一事件与新事件。选择历史优先或新来源优先会影响账面总量；须先约定可见状态、来源切换与恢复规则 |
| 待确认 | 统一全部 renderer、移除旧 preload 方法、改变持久格式 | 分别核实外部调用方、能力和回滚边界后决定；现阶段保留 |

每轮在本页更新完成条件和待办。涉及底层统计、IPC 或原生能力的变更还需根据对应文档执行专项验证。
