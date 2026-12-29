# 架构注意事项

项目在本机采集 Coding Agent 用量，以 Core 统一解析、存储和计算，由 CLI 浏览器面板或 Tauri 2 桌面端展示。修改功能时，先确定数据归属和运行进程，再选择实现入口。

相关说明：[依赖图、状态归属与治理任务](./architecture-governance.md)、[数据采集与统计](./data-notes.md)、[运行维护](./runtime-notes.md)、[开发协作](./development-notes.md)。

## 模块职责

| 路径 | 职责 | 修改时注意 |
| --- | --- | --- |
| `packages/core` | 数据源发现、parser、queue、sync、定价、聚合与 local-api | 统计规则放在这里，避免各端自行解释同一字段 |
| `packages/cli` | 命令解析、后台服务、HTTP 与 Dashboard 静态资源托管 | CLI 构建依赖 Core 和 Dashboard；服务注册与进程运行是两个状态 |
| `packages/dashboard-shared` | 两端共用范围缓存、刷新调度与用量查询 | 通过宿主传入 HTTP 或 IPC 适配器，保留演示数据和时钟 |
| `packages/ui` | 两端共用外观定义 | 不引用宿主窗口、存储或原生接口 |
| `packages/dashboard` | 浏览器面板，构建后随 CLI 分发 | 开发请求代理到本机 CLI，发布构建默认使用根路径 |
| `apps/desktop/src-tauri/src/main.rs` | Tauri 原生宿主、窗口及桥接 | 通过私有通道与 Node sidecar 通信 |
| `apps/desktop/src/sidecar/index.ts` | Node sidecar 入口和本地 runtime | 采集与会话分析由捆绑 Node fork 子进程执行 |
| `apps/desktop/src/preload` | `window.tud` 桥接与 `tauri-transport.ts` | 只暴露明确的方法及必要的返回数据 |
| `apps/desktop/src/renderer` | 桌面主窗口和托盘面板 | 与 Dashboard 同构但独立，存在需要同步修改的同名文件 |

两份 UI 的 transport 不同。浏览器通过 HTTP；桌面端通过 `window.tud.api.request`、Tauri 桥接进入 Node sidecar 的内存 local-api，重会话查询分发给分析子进程。不要整目录复制 `api.ts`；共享字段含义和展示逻辑时，保留各自的 transport 和恢复处理。实际分流范围见[运行维护](runtime-notes.md#会话分析与窗口响应)。

## 数据流

```text
Agent 日志或数据库 / 需要登录状态的数据源
  → parser：增量读取、来源归一化、去重
  → sync：合并或替换统计桶，写入 queue 和 cursors
  → BucketStore + AggregateCache：本机统计与历史日缓存
  → local-api
      ├─ CLI HTTP → Dashboard
      └─ Desktop IPC → Renderer / 托盘
```

订阅额度走另一条链路，`QuotaManager` 调度并保存有效额度采样。CLI 经 `/functions/tud-quota` HTTP 提供查询、刷新及偏好操作。Desktop 启动时自动查询已开启的官方 CLI 与本地登录态渠道，也支持会话内输入 API 密钥和打开官方用量入口。具体渠道及凭据有效期见 [订阅额度管理](quota-management.md)。额度余额和已采集 Token 总量分别计算。

## Desktop 响应性约束

这些约束适用于新增和修改的执行路径；既有例外必须保留明确的适用范围，并单独验证，不作为新代码的默认模式。

- **先追踪执行进程。** Core 的同一函数在 CLI 中可能运行于独立 Node 服务，在 Desktop 中可能经桥接进入 Node sidecar。复用 Core、把函数声明为 `async`、套 `Promise` 或使用异步 IPC，都不会自动把同步解析、遍历和计算移出 sidecar。
- **周期任务不得阻塞窗口线程。** 不在新增的主进程轮询、watchdog、聚焦或 IPC 查询路径中使用 `execSync`、`execFileSync`、`spawnSync`，或执行随历史数据增长的全量解析、多重扫描与同步目录递归。系统探测使用异步入口并合并在途请求；重计算放入独立执行单元。公开同步诊断 helper 仍存在，调用前必须确认所在进程。
- **先减少工作，再隔离计算。** 会话关联使用共享索引；相同范围的在途查询与未变化的洞察结果复用。同步、历史快照、价格和窗口变化应正确失效，标题与账号标签保持当前值，返回对象不得污染缓存。仅降低刷新频率不能替代消除重复扫描。
- **分析隔离必须覆盖生命周期。** 沿用 [session-analysis-host.ts](../apps/desktop/src/main/session-analysis-host.ts) 与对应协议，保证快照一致、旧代响应隔离、超时有界、停止期间及等待恢复的旧请求不能重建进程；分析失败返回错误，不回退主进程重算。现有采集 worker 的主进程 fallback 是单独的兼容路径，不能据此给分析新增同类降级。
- **Windows 桌宠不恢复全局鼠标转发。** 内置与独立 helper 两条路径都禁用 `forward: true`，通过既有光标采样和去重 IPC 处理输入。helper 修复通过生成补丁接入，不能只看 vendor 快照；验证时同时核对实际生成产物，见 [Desktop 桌宠说明](../apps/desktop/README.md#原有图集宠物)。

具体排查步骤、回归范围和已有事故线索见[卡顿排查与回归验收](runtime-notes.md#卡顿排查与回归验收)。

## 本地接口

路由定义以 [local-api.ts](../packages/core/src/server/local-api.ts) 为准。CLI 默认监听 `127.0.0.1:8252`；Desktop 直接调用内存 app，不监听该端口。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /health` | HTTP 就绪检查，返回 `{ ok: true }` |
| `GET /functions/tud-usage-summary` | 本机汇总，`todayUnpricedTokens` 为今日未计价的 Token 数，大于零时 `todayCostUsd` 仅为已知小计。旧版本可能不返回该字段。`tud-account-usage-summary` 是同处理函数的另一入口 |
| `GET /functions/tud-usage-dataset` | `query` 为 JSON，必传 `dailyDays`、`hourlyDays`、`breakdownDays`，可选各自的 `*Range`。汇总、按日、按小时和分布共用同一桶版本 `revision`。滚动窗口含上一周期，同步诊断不可用时 `syncStatus` 为 null。只有旧版 404 或演示预载走分项请求 |
| `GET /functions/tud-usage-daily` | 按日统计，默认 90 天 |
| `GET /functions/tud-usage-hourly` | 按小时展示，默认 1 天 |
| `GET /functions/tud-usage-model-breakdown` | 模型与项目分布，默认 30 天 |
| `GET /functions/tud-usage-report` | 只读报表与费用依据；`period=summary\|overview\|daily\|weekly\|monthly\|models\|projects`，默认 `summary` / 7 天；支持 `days` 或成对 `fromDate/toDate`，可按 `sources`（逗号分隔）、`model`、`project` 筛选；拒绝未知、重复参数 |
| 上述三个统计端点的日期参数 | 可同时传 `fromDate=YYYY-MM-DD&toDate=YYYY-MM-DD`，按北京时间包含两端；无参数时保留 `days` 语义，缺一端、无效日期、倒序或未来日期返回 400 |
| 滚动时间窗口 | 日、小时、模型/项目、report、trend、sessions 和 session-activity 支持成对 `fromTime/toTime`（含时区的 ISO 时间，`[fromTime,toTime)`），与日期参数互斥；report / trend 也与 `days` 互斥。Dashboard / Desktop 的 `1D` 共用最近 24 小时边界，环比取前一段 24 小时；“今天”保留自然日统计。Token 和费用按已有 30 分钟桶起点筛选，不能拆分边界桶；会话 Token 归属沿用桶时间，消息计数和任务时长按实际时间筛选/裁剪。时间窗口绕过整日封存缓存，热力图仍保留自然日历史。 |
| `GET /functions/tud-sync-status` | 同步时间、来源和 Hook 状态 |
| `GET /functions/tud-config` | 设备标识、统计下限、采集下限、最近同步时间 |
| `GET /functions/tud-pricing` | runtime 生效价格表与 `hasOverlay/updatedAt/refreshing` 状态；不下载远端、不暴露自定义源地址，响应禁止缓存；Desktop 经 IPC 走同一接口 |
| `GET /functions/tud-tasks` | 开发任务。时间及 `sources` 先限定会话范围，`q/project/sort/page` 在归组后应用。每页 12 项，按最近活动、Token、费用或跨度降序，返回总数、项目、当前页成员及记录版本。`projects` 保留项目名称列表，`projectCounts` 按原始项目名给出符合搜索条件的全量任务数，忽略当前项目选择。同一任务在每个涉及的项目中各计一次 |
| `GET /functions/tud-subscription-usage` | 近 30 天有明确订阅模式和账号引用的账目，返回实际日期范围、Token、已知费用、费用依据与会话数。仅按同一账号引用关联 |
| `GET/POST /functions/tud-analysis-notes` | 本机读写任务记录与每账号美元月费。GET 返回当前版本、月费和能力令牌。POST 须发送 JSON、`X-Quotern-Analysis`、原版本与 `task`、`ungroup` 或 `price` 动作。冲突返回 409，数据目录忙返回 503。三个分析接口都要求本机访问，匿名演示不注册 |
| `GET /functions/tud-performance` | 从原始有效证据聚合首字时间 P50/P95、估算输出速度及每日趋势；支持日期/时间、`sources/model/project` 和 `groupBy=model\|source\|project`，最近样本最多 100 条，汇总覆盖完整匹配集合。`facets.projects` 保留名称列表，`facets.projectCounts` 按项目给出当前时间、来源和模型下的全部有效样本数，忽略项目选择。同一条记录同时具备两项指标时只计一次 |
| `GET/POST /functions/tud-local-admin/pricing` | 读取和修改独立手动单价；POST 携带 `revision/model/rates`，`rates:null` 恢复参考价，版本冲突返回 409 |
| `GET/POST /functions/tud-local-admin/backup` | GET 提供本机能力与建议恢复目录；POST 的 `action=create\|verify\|restore` 创建、校验或恢复快照，恢复仅接受新目录 |
| `GET /functions/tud-session-list` | 轻量会话列表；日期/时间和 `sources` 限定统计范围，`q/filterSources/project/model/group/sort/direction` 在完整范围内筛选排序；`page` 从 1 开始，`pageSize=12\|24\|48` 按主会话分页。返回当前页及匹配子树、完整 facets、`pagination`（根总数和匹配会话总数分开），越界页夹到有效范围；摘要行标记 `detailLevel=summary`，包含当前页及关联子树的 `taskSeconds/taskTimingKind`，复用按会话缓存的计时计算；不含完整模型与活动详情 |
| `GET /functions/tud-session-detail?source=AGENT&sessionId=ID` | 按需计算目标的完整明细及关联用量；可带日期/时间和统计来源 `sources`，保持列表分母；无窗口时查询已采集历史。找不到返回 `session:null`，不扩大指定窗口 |
| `GET /functions/tud-session-list?format=csv` | 导出完整筛选排序结果，忽略页码；`format=export` 返回同内容的 JSON envelope `{csv}`，供 HTTP/IPC 统一 transport 使用 |
| `POST /functions/tud-trigger-sync` | 可传 `{ source }`；省略或 `all` 为全量，未知来源返回 400。data.status 与逐来源 status 区分 success、skipped、partial 和 failed，部分成功或失败时 data.ok 为 false |
| `POST /functions/tud-ensure-local-range` | 可传 `{ days }`；支持 1、7、30、90；自定义范围传 `{ days, custom: true }`，支持 1–365 的整数，按需扩展采集范围 |
| `GET /functions/tud-share-backgrounds` | 读取本机共享背景图库，返回图片 Data URL 和元数据 |
| `POST /functions/tud-share-backgrounds` | `operation` 为 `add` / `remove` / `touch` / `import`；导入返回图库、已接收与待导入旧 ID，满额不自动覆盖 |

统计接口成功时返回 `{ success: true, message: 'ok', data }`，已处理的参数错误返回 `{ success: false, message, data: null }`。调用方同时处理 HTTP 错误、非 JSON 响应和业务状态；`trigger-sync` 的 `data.ok` 还表示实际同步结果，不能只检查外层 `success`。

本地管理接口检查连接端、实际 Host 和 Origin；写请求还需 JSON Content-Type 及 GET 返回的 `X-Quotern-Local-Admin` 令牌。Desktop 只通过内存 IPC 使用 `tud.local`。这些入口不供远端管理，演示服务继续拒绝写请求。

桌面 runtime 暂未就绪时，IPC 可返回 503 / `LOCAL_RUNTIME_NOT_READY`。Renderer 的 [api.ts](../apps/desktop/src/renderer/lib/api.ts) 每 500 毫秒重试，最多等待 20 秒。新增入口应沿用现有 transport，不在组件中另建轮询或直接访问文件。

会话查询由 [session-query.ts](../packages/core/src/session-query.ts) 维护每个 API 实例最多 12 份范围缓存，页码从同一范围派生；同步后的来源快照文件变化、bucket revision、有效价格表或实际窗口变化均参与失效。历史整理按来源快照复用，同文件同版本的并发读取合并；版本检查包含 mtime/ctime/size/inode，并在读取期间文件被替换时重试。标题及账号显示名在响应阶段更新，响应派生不修改缓存对象。范围读取期间 bucket revision 变化会重试，避免旧分母写入新版本。旧 `tud-session-activity` 继续提供完整快照和通知语义，并复用同一查询层；新页面遇到旧 runtime 的 404 时回退完整快照后本地分页。缓存只保存已允许持久化的元数据，不新增对话正文。

## 数据目录与文件归属

默认数据目录由 [paths.ts](../packages/core/src/paths.ts) 定义为用户主目录下的 `.quotern`。

| 文件 | 作用 |
| --- | --- |
| `config.json` | 本机配置，所有写入经过 Core 配置锁 |
| `cursors.json` | 文件偏移、去重集合、累计水位等增量状态 |
| `queue/YYYY-MM.jsonl` | 按 UTC 月分文件的统计桶版本记录 |
| `queue/manifest.json` | 队列月份与时间范围索引 |
| `cache/daily-sealed.json` | 已结束日期的聚合缓存 |
| `pricing-overlay.json` | 最近成功获取的价格覆盖表 |
| `analysis-notes.json` | 用户命名、会话引用、补记的提交、测试结论、验收、返工次数与订阅月费。数据目录事务锁内检查版本并原子替换，纳入备份和重建 |
| `pricing-manual.json` | 独立的用户基础单价；不写入远端价格缓存 |
| `.data-transaction.lock` | 采集、设置和快照之间的跨进程写入互斥；不是崩溃恢复日志 |
| `tud.pid`、`tud.heartbeat` | runtime owner 与存活状态 |
| `notify.signal`、`sync.done` | Hook 唤醒与同步完成信号 |
| `bin/notify.sh` 或 `bin/notify.cmd`、`bin/notify.ps1` | 平台对应的 Hook 信号脚本 |
| `logs/` | 同步、通知与后台服务排障日志 |
| `share-backgrounds/` | Core 管理的共享背景图片及 `index.json`；独立文件锁协调 CLI、Desktop 多进程访问，备份须复制完整目录 |

设备标识还有独立 sidecar：Windows 使用 `%APPDATA%/quotern/device-id`，其他平台使用 `$XDG_CONFIG_HOME/quotern/device-id`，未设置时使用 `~/.config/quotern/device-id`。可用 `QUOTERN_CONFIG_HOME` 覆盖配置目录。仅清理统计数据目录不会生成新的设备身份。从旧目录升级时，应先按[状态迁移步骤](runtime-notes.md#升级前迁移状态)复制设备身份和 Desktop 设置；运行时只使用 Quotern 目录。

## 网络与数据边界

显式 `demo export` 将持久化统计、规范化会话、只读成就投影和分层价格写成匿名演示快照；`demo start --file` 走独立 CLI 分支，直接构造内存 API，不调用正常 runtime 初始化。`LocalApiDeps.demo` 仅在该入口启用：API 拒绝写请求，历史与成就从快照读取，分享图库为空，不初始化额度。HTML 在 React 模块之前注入少量只读/参考时间元数据；普通 CLI HTML 与 Desktop 入口不注入。命令与边界见 [CLI 演示说明](../CLI.md#演示快照与只读面板)。

统计桶包含来源、模型、项目归属和 Token 等数值。部分 parser 为计算用量需要读取 Agent 会话文件；持久化统计桶的结构以 [QueueBucket](../packages/core/src/types.ts) 为准，不应把原始对话或认证材料扩展进该结构。

运行时仍可能访问网络：Cursor 账单采集、价格覆盖表、供应商订阅额度与公开服务状态、桌面更新和安装包下载各有独立入口。修改网络行为时，应同时检查调用目的、目标地址、超时、账号隔离和失败降级；不能从“本机统计”推断所有数据源都能离线取得最新读数。

## 修改入口

- 统计与价格口径：先看 [data-notes.md](./data-notes.md)，改 Core 及对应测试，再核对两份面板。
- 采集进程、启动或退出：先看 [runtime-notes.md](./runtime-notes.md)，核对 owner、worker、窗口与更新的先后顺序。
- 订阅卡：一起检查主进程 reader、shared 类型、preload、renderer 和账号缓存。
- 打包或依赖：按 [development-notes.md](./development-notes.md) 验证消费该包的入口，发版另见 [RELEASE.md](../RELEASE.md)。

## 会话诊断与导出契约

| 方法与路径 | 用途 |
| --- | --- |
| `GET /functions/tud-session-activity?format=csv` | 导出 metadata CSV；公式单元格会转义，内容不含本地目录 |
| `GET /functions/tud-context-audit` | 检查本机 Origin；只返回数值和相对来源名 |
| `GET /functions/tud-session-directory?source=AGENT&sessionId=ID` | 本地详情按需读取目录；检查本机 Origin，不写入缓存或批量导出 |

CLI 命令：`quotern sessions [--days N|--from DATE --to DATE] [--source AGENT] [--model MODEL] [--project NAME] [--format text|json|csv] [--data-dir DIR]`。该命令在 runtime 初始化前读取已采集缓存，不触发同步。

目录查询读取最多 1 MiB 原始前缀、1 MiB 解压输出和 512 行；逐帧检查 zstd window（上限 8 MiB），支持 Codex `.jsonl.zst` 与 DSH `.jsonl.zstd`。元数据超出预算或原日志不可用时目录保持未知。
