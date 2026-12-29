# 架构地图与治理进度

本页用于选择可独立交付的重构。运行时契约、文件格式和组件规范分别以[架构说明](architecture-notes.md)、[数据说明](data-notes.md)和[界面规范](ui-guidelines.md)所指的实现为准。调查起点为 `b991fa34`。

## 依赖与运行边界

```mermaid
flowchart TD
    Browser[浏览器面板] -->|HTTP| CLI[CLI 服务]
    Demo[CLI demo] -->|匿名快照| DemoAPI[只读内存 API]
    Browser -->|演示模式 HTTP| DemoAPI
    Renderer[Desktop 窗口和托盘] --> Preload[window.tud]
    Preload --> Rust[Tauri 宿主]
    Rust --> Sidecar[Node sidecar]
    Sidecar --> Worker[采集与会话分析子进程]
    Sidecar --> API[Core local-api]
    Sidecar -.->|窗口事件| Rust
    Rust -.->|按目标窗口或广播| Preload
    CLI --> API
    Worker --> Core[Core 解析和查询]
    API --> Core
    CLI -->|只读命令| Core
    Core --> Data[配置、游标、统计桶、快照]
    Renderer -->|复用页面和组件| Dashboard[Dashboard 源码]
    Browser --> Dashboard
    Dashboard --> Pure[Core 浏览器子入口和 i18n]
    Renderer --> Pure
    Dashboard --> Shared[dashboard-shared 查询与刷新]
    Renderer --> Shared
    Shared --> Pure
    Dashboard --> UI[ui 外观定义]
    Renderer --> UI
```

CLI 构建时打入 Dashboard dist，独立部署的 Dashboard 也能通过 HTTP 消费 API。Desktop renderer 直接引用部分 Dashboard 页面，两个 Vite 项目分别解析自己的 `@/`。修改共享页面前须确认注入的 API、Tailwind 扫描目录和宿主路由。Node 服务、读磁盘的命令和浏览器模块有不同的加载边界。

开发服务通过 [Vite 插件](../scripts/vite-core-source.mjs)将登记的 Core 浏览器子入口解析到 TypeScript 源码，生产构建消费包导出。常规 CLI 使用本机数据目录。[演示入口](../packages/cli/src/demo.ts)从指定快照构造内存 API，页面时钟固定在导出数据的参考时间，浏览器偏好键含导出标识。Desktop 使用 Tauri/Rust 管理窗口和系统资源，Node sidecar 负责文件及采集，preload 将窗口事件交给 React；单向事件和有返回值的 IPC 调用分别验收。

在 `bcdb1cc3` 按两个宿主的别名分别解析静态导入、再加入可解析的字面量动态导入，均未发现文件级循环。Desktop renderer 有 61 处静态导入指向 Dashboard；反方向的 5 处值导入只使用不依赖平台的 `apps/desktop/src/shared/appearance.ts`，由[主题设计决策](superpowers/specs/2026-11-13-appearance-themes-design.md)约定。Desktop 主窗口可达的 Dashboard 源码中有 114 处引用在该宿主下解析到 40 个 Desktop 模块，包含会话页面的 IPC 数据入口。此统计不解析计算出的模块名、原生调用或运行时注入的 IPC。

## 所有权与并行修改边界

| 业务概念或运行状态 | 权威入口 | 调用方与验证 |
| --- | --- | --- |
| 统计桶、Token 口径与来源 | Core `types.ts`、`parsers/`、`sync/index.ts` | 增量游标及快照替换由各来源决定。用合成日志、旧版游标和重复同步验证 |
| 持久配置、文件锁与互斥运行 | Core `config.ts`、`data-transaction.ts`、`runtime-pid.ts`、`owner-sync.ts` | 每个数据目录只由一个常驻进程采集，其他进程将同步请求转发给它。目录锁在备份或采集前恢复未提交完的批次 |
| 磁盘历史、内存索引与封存日 | Core `queue/`、`server/state.ts`、`aggregate-cache.ts` | 写入改变桶版本，查询缓存按实际依赖失效。备份、回放、扩大范围分别验证 |
| 生效价格、数值归属与报表 | Core `pricing/`、`usage-report.ts`、`usage-trend.ts` | CLI 只读查询和 runtime API 共用口径。测试余额、部分计价、滚动窗口与本地自然日 |
| 会话范围、分页与分析快照 | Core `session-query.ts`，Desktop `main/session-analysis-host.ts` | API 持有范围缓存，Desktop 另管分析子进程与快照版本 |
| 额度、身份及权限 | Core `quota/` 持有配置、调度与历史，Desktop `sidecar/quotas.ts` 持有会话授权 | 平台 reader 负责读取登录状态，Rust 按窗口授权，Node 校验本地 API 的方法与路径。用虚构账户状态验证 |
| 同步失败、退避与日志 | Core `sync/poll-backoff.ts`、`debug-log.ts`，Desktop `main/local-runtime.ts` | 采集错误按来源呈现，进程退出和读请求超时分别由其生命周期所有者处理 |
| 窗口、托盘、快捷键和更新 | Desktop `src-tauri/src/`；preload 提供窗口内桥接 | 原生窗口与系统操作验证见[运行说明](runtime-notes.md)，合成 renderer 测试仅覆盖其装配的传输 |
| 界面布局、交互与偏好 | Dashboard 与 Desktop renderer；现有共享组件见[UI 清单](ui-guidelines.md) | HTTP、演示时钟、桌面桥接和宿主窗口各有独立入口。语言资源由 `packages/i18n` 提供 |
| Dashboard 视图数据与单日明细 | [视图模型](../packages/dashboard/src/lib/dashboard-model.ts)定义公共字段。[范围与单日计算](../packages/dashboard/src/lib/dashboard-projection.ts)复用日汇总、小时和热力图数据。[明细计算](../packages/dashboard/src/lib/dashboard-breakdown.ts)合并项目、模型与来源 | 网页、Desktop 主窗口与分享均从同一模型取数。两端保留各自的时钟、空数据处理、旧格式估算和趋势算法。[双端对照测试](../apps/desktop/scripts/dashboard-projection.test.mjs)直接调用两个宿主的入口 |
| Desktop 跨窗口偏好 | [sidecar preferences](../apps/desktop/src/sidecar/preferences.ts) 串行写入 `desktop-prefs.json`；[外观存储](../apps/desktop/src/main/appearance-store.ts)负责 `appearance.json` | 保存后同步语言、明暗、范围和外观给相关窗口。网页按 origin 保存偏好，演示再按快照隔离 |
| 环境变量、开发实例与发布 | Core `paths.ts`；`scripts/dev-instance.mjs`；包清单、Vite 配置、根脚本和 CI | 各 worktree 隔离数据与端口；发行版依赖平台构建、升级与包验收，参见[发布规范](../RELEASE.md) |

## 决策记录

| 事项 | 选择及原因 | 保留的契约 |
| --- | --- | --- |
| Core 的静态循环 | 配置、队列和来源解析器直接依赖共用的叶模块。改为延迟导入只会隐藏依赖，注入文件服务则会把参数传到更多调用方 | npm 根导出、原子替换的权限与退避、来源排除、项目归属和游标 |
| 两个渲染器 | 先迁移语义一致的类型和纯逻辑。整体合并待架构决策。基线 119 个同路径文件，43 对 Git blob 相同（含 13 对资源），其余包含宿主适配和已有转导出 | Web 子路径与演示、Desktop hash 路由与托盘/宠物入口 |
| 旧模型的归属与费用 | 旧日记录没有来源标签时，按范围明细中首次出现的来源恢复归属。图表选择代表来源时按 Token 权重决定。只有从紧凑日记录恢复明细时才按比例分摊已有费用 | 保留旧数据的来源次序、未知来源、分币余数和同额排序，以及实际价格查询的独立口径 |
| 两端概览的差异 | 公共模型描述两端现有的 19 个字段，网页的比较趋势另由必填字段表达。分享读取公共模型，选日时直接计算结果 | 保留网页样例与桌面空态、模型排序和占比精度，以及比较区间的差别。网页比较等长区间，Desktop 的变更值使用最近两行 |
| 共享页面及其依赖 | 共享实现用相对路径指向唯一源码。需要 HTTP/IPC、本地化时长或窗口设置时，通过原有 `@/` 别名选择宿主模块。共享 Hook 和数值偏好用 `#demo-runtime` 选择网页快照或 Desktop 普通模式；网页包的 imports 也供 Node 直接运行测试 | 两端各自拥有窗口、路由、文案差异和样式入口，Desktop 为共享 Tailwind 类登记 `@source` |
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
| 已完成 | Cursor 登录切换与采集写入 | [用量解析器](../packages/core/src/parsers/cursor.ts)使用当前登录凭据，导出完成后复核来源文件和凭据才提交桶与游标。合成 SQLite 和 HTTP 覆盖换号、过期缓存和请求中的竞态 |
| 已完成 | 热力图、小时趋势和来源筛选 | [小时投影](../packages/dashboard/src/lib/dashboard-hourly.ts)按统计自然日合并来源，保留未知请求数和未计价用量。滚动区间按日复用投影。两个宿主共用[来源筛选](../packages/dashboard/src/lib/usage-filter.ts)、热力图布局和查询订阅，各自提供时钟与事件。跨午夜并带半小时偏移的 24 小时样例保留首尾共 25 列 |
| 已完成 | 会话概览、图表组件、操作反馈及数值格式 | 两个宿主使用同一个图表 Context、Toast Context 和会话指标卡。队列由窗口创建。网页和桌面共用 Token 单位及金额格式；演示修改单位有独立键。费用解释、会话指标和会话活动分别保有取数与刷新条件。历史页面仍可引用保留在 Dashboard 的展示组件 |
| 已完成 | 浏览器验收的价格目录与截图 | 价格筛选等到异步目录含真实选项才操作。截图保留当前视口及滚动偏移，窄屏用例同时断言实际 PNG 宽度与页面宽度，避免把 1120px 截图误记为 375px。浏览器、桌面合成桥接与原生 WebView 各走独立入口 |
| 已完成 | 范围汇总与按日拆分 | 两端直接使用同一份明细投影。契约样例覆盖旧模型键、无归属记录、并列权重的分币分配，以及超过六项时的“其他”汇总 |
| 已完成 | 两端的视图类型与导出分享 | 两份夹具模块重复声明的 14 个公共类型迁至视图模型，已迁移实际引用，删除 Desktop 两个无调用方的夹具函数。[分享测试](../packages/dashboard/src/lib/share-snapshot.test.ts)用有、无网页趋势的输入验证同一日导出的金额、Token 和排名 |
| 已确认 | 同一来源多个账号的历史总量 | Cursor、Trae 有效导出在覆盖范围内以当前账号为准，可以替换旧账号。统计键不按账号拆分，保留 JSONL 修订及可核实的匿名导出身份。Codex 创建者证据独立，不反推扣款人。见[数据说明](data-notes.md#统计桶与增量状态) |
| 已确认 | 旧统计记录缺乏来源身份或覆盖证据 | 冲突范围以新来源为准，允许下降。Trae 只撤回本地有记录的日子，ZCode 缺失桶等重新出现再替换，Codex 匿名归档按项目重放，独立会话和账本保留。无新证据的旧历史不推算。恢复使用独立目录，见[回归测试](../packages/core/test/zcode-codex-dedup.test.ts) |
| 待确认 | 统一全部 renderer、移除旧 preload 方法、改变持久格式 | 分别核实外部调用方、能力和回滚边界后决定；现阶段保留 |

## 用量存储选型

保留按月追加的 JSONL 和独立游标。采集在目录锁内先写暂存游标和包含绝对桶值的批次记录，再追加桶、替换游标、移除记录。进程中断后由 [底层存储](../packages/core/src/queue/storage.ts) 在下次事务前重放，按桶键取最后一条。封存日缓存按内容指纹核对，只是可重建的派生数据。备份和已有历史格式保持兼容。

SQLite 能将桶、来源水位和去重状态放进一次事务，并用时间、来源索引缩小读取范围。当前 [SQLite 适配](../packages/core/src/parsers/sqlite.ts) 用于读取上游库，依赖可用的 `node:sqlite` 或系统命令。兼容 Node 20.10 的 CLI 不能假设存在统一的写入驱动。先将查询合并到同一内存快照，持续关注大目录冷启动耗时、追加文件与有效桶的体积比、每次同步写入量和查询尾延迟。若瓶颈仍在磁盘回放或写入放大，再以相同负载评估 SQLite。

在仓库根运行 `corepack pnpm bench:usage --days 1095 --per-day 96 --samples 20`。两个独立 Node 进程在临时目录写同一批合成记录，每四个桶追加一次修订，再循环更新并读取最近七天。比较完整回读摘要、范围行数、末次增量、文件体积、打开后首次全量读取、增量和范围查询 P95、进程峰值 RSS。首次回读保留操作系统文件缓存。记时仅覆盖桶存储，排除来源解析、游标、价格和界面；SQLite 候选只保留每个键的最后一版，JSONL 保留旧版本。此实验使用开发环境内置的 `node:sqlite`，生产包无新增驱动。常规测试核对内容和规模，耗时只作同机比较。

2026-12-12 在 macOS arm64、Node 22.24.0 的一轮 1095 天、每天 96 桶、20 次样本中，JSONL / SQLite 的七日查询 P95 分别为 3.60 / 0.72 毫秒，打开后全量读取约 166 / 92 毫秒。增加到 2000 天、每天 500 桶、10 次样本时，七日查询 P95 为 12.69 / 3.24 毫秒，首次全读约 1.73 / 0.91 秒，磁盘用量约 327 / 514 MB。两组都逐行核对了完整回读摘要。当前保留 JSONL，按 UTC 月裁剪近期查询。SQLite 的读取优势值得保留为后续对照，测试没有覆盖驱动分发、全部历史版本及崩溃恢复。

切换前须验证以下条件。

- 在采集进程中独立构建候选库，验证事务中断、WAL 检查点与备份的一致性，避免在窗口或 sidecar 请求中同步扫描历史。
- 与原队列并行核对全年、滚动 24 小时、范围扩展、迟到明细、恢复导入和价格变更后的桶、游标与报表。任何差异都保留原队列为准。
- 切换时暂停该目录写入并核对水位，保留可还原的独立备份。先验证回导能保留切换后的增量，再允许新库接管。

## 重复实现与保留项

以两个 Git 树中的相对路径和 blob ID 比对。起点 `b991fa34` 有 106 对同路径 TS、TSX 或 CSS，其中 30 对内容完全相同。`16e36e06` 有 75 对同路径源码，其中 5 对完全相同，另有 13 对相同资源。相同源码是三个 TanStack 文件路由、设置页入口和主题切换。其余同路径文件包含真实宿主实现、转导出以及格式化、数据载入和布局差异。

[双端架构检查](../packages/dashboard/src/lib/module-boundaries.test.ts)同时比较同路径 TypeScript 的语法树，忽略注释和静态导入的模块路径，保留导入的符号与再导出的目标。路由文件负责两端路由发现与页面装配，设置页和主题切换分别绑定各自事件及主题偏好。例外文件由检查中的 `hostEntries` 列出。不同路径的副本、动态加载和仅部分相同的业务逻辑仍需沿调用方复核。网页端对 Desktop 源码的反向依赖已移除。外观定义归 [ui](../packages/ui/src/appearance.ts) 所有，Desktop 旧入口仅转导出。两端共用 [查询与刷新逻辑](../packages/dashboard-shared/src/use-dashboard-data.ts)，宿主提供传输、时钟、样例数据和同步探测。

Web 的 `src/old` 是存档入口。小时活动矩阵在两端总览的调用都已注释，恢复展示需先明确产品需求。订阅品牌资源、会话时长显示、分享/设置窗口及数据访问受各宿主契约约束，具体保留边界见[UI 清单](ui-guidelines.md)。新增来源、跨宿主共享或存储格式变更，分别更新对应的穷举表、依赖检查或历史夹具。
