# 订阅数据获取与接口注意事项

CLI 使用 Core 订阅读取器。Tauri Desktop 通过 Node 辅助进程的 `official-providers.ts` 自动查询已开启的官方 CLI 与本地登录态渠道（共 14 个），并为其余 3 个 API 密钥渠道提供会话内手动连接，同时保留官方用量入口。网页及桌面 WebView 接收展示快照。本机 Token 统计与订阅余额分别计算。

以下来源实现与逐项协议描述记录 CLI 读取器。桌面卡片通过 `quota.getState` 和 `refresh` 使用官方接入，`authorize` 和 `disconnect` 用于当前会话的密钥连接。实际可见信息以接入渠道返回的数据为准。动态窗口、通知、历史分析、刷新策略及偏好路径见 [订阅额度管理](quota-management.md)。

## 数据流与职责

```text
本机 Agent 登录状态 / CLI / 本地服务 / 官方额度接口
  → Core reader：发现、读取、超时、校验、缓存
  → shared mapper：转换字段、百分比、时间和套餐名称
  → QuotaManager：统一调度、身份隔离、历史、提醒和偏好
  ├─ Desktop preload：quota.getState / refresh / setPreferences / onChanged
  │   → renderer：订阅额度卡片、刷新状态与订阅卡片开关
  └─ CLI HTTP：/functions/tud-quota、/refresh、/preferences
      → Dashboard：订阅额度卡片、详情与刷新
```

各订阅 reader 保留自己的 shared 类型与 Desktop 兼容 IPC。新增来源时同时核对 [Core reader](../packages/core/src/quota/readers)、[shared](../packages/core/src/quota/shared) 原始类型与规范映射，以及 [runtime.ts](../packages/core/src/quota/runtime.ts) 注册和调度间隔。HTTP 仅返回规范 `QuotaState`，不返回凭据、账号标识或上游原始对象；拒绝不受支持的网页 Origin，刷新及偏好写入要求 JSON 并校验参数。Cursor/Copilot 使用可选 Node SQLite 与只读 sqlite3 回退，缺少两者时保留读取失败状态，不阻止 CLI 启动。

当前显示的订阅来源以 [provider-descriptors.ts](../packages/core/src/quota/shared/provider-descriptors.ts) 与 [subscription-channels.ts](../packages/core/src/quota/shared/subscription-channels.ts) 为准，共 17 个渠道：Codex、Claude、Gemini CLI、Muse Code、Cursor、Copilot、Grok、Kimi、ZCode、Antigravity、Qoder、MiniMax、OpenCode、DeepSeek、Trae Global、Trae CN、Grok Bot。WorkBuddy 的旧适配器文件不代表它已进入当前界面。

## 读取方式

安装信号只用于判断下一步需要安装、启动还是登录。可执行文件、历史会话、插件和账号目录都不能单独证明有订阅。未检测到安装表示在受支持的位置没有发现对应产品。描述符列出两个宿主的能力并集，实际凭据按下表选择。

| 渠道 | CLI 服务 | Tauri Desktop 与边界 |
| --- | --- | --- |
| Codex | 只读当前目录的 `auth.json`，查询 wham usage，发布前复核凭据 | [App Server](https://developers.openai.com/codex/app-server/) 在 `account/rateLimits/read` 前后执行 `account/read`，明确不请求刷新令牌。API Key 和 Bedrock 不当作 ChatGPT 订阅。 |
| Claude Code | [auth status](https://code.claude.com/docs/en/cli-reference) 确认第一方 OAuth 后才读 `/usage` | 同左，复核邮箱、组织及认证方式。自定义地址和按量 API 不查订阅。上游未承诺所有版本的非交互命令行为一致。 |
| Gemini CLI | 仅受支持的 Google OAuth 明文缓存，详见下节 | 同左。只有 Antigravity 数据目录时不提示 Gemini 已安装。 |
| Muse Code | [muse usage](https://dev.meta.ai/docs/muse-code/changelog) 的 JSON 输出 | 同左。缺少观测时间或过时的缓存不作为新读数。 |
| Cursor | IDE 登录库及账号用量，按套餐查询周窗口 | 同左。组织共享的 Grok Bot 池不列入个人额度。 |
| Copilot | Copilot 专用令牌或匹配 GitHub.com 账号的 Copilot OAuth 缓存，VS Code 仅提供账号线索 | 独立 CLI 的 `auth.getStatus` 与 [account.getQuota](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing)。扩展和会话目录不能代替 CLI。 |
| Grok | [Grok Build CLI](https://docs.grok.com/build/cli/headless-scripting) 用缓存登录执行 ACP 账单查询 | 同左。自定义密钥和不兼容的账单协议不提供读数。 |
| Kimi | 独立核对桌面 IPC 与 Code 托管登录。尊重[临时模型覆盖](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars) | 仅使用本次连接的本地服务令牌，读取回环端口 58627 的用量。 |
| ZCode | 使用[当前区域](https://zcode.z.ai/en/docs/configuration)的凭据查询限额 | 同左。套餐查询可单独失败，不用 BigModel 凭据填补 Z.ai 缺项。 |
| Antigravity | 先核实本地引擎和账号，旧版云端来源见下文 | 同左。按官方模型组读取周限额与 5 小时限额。 |
| Qoder | App 优先，CLI 支持 [QODER_CONFIG_DIR](https://docs.qoder.com/cli/authentication)。PAT 或服务账号覆盖时不借用 CLI 缓存 | 同左。不用缺少当前账号归属的历史日志恢复额度。 |
| MiniMax | 读取明确的 Coding Plan 密钥或单一 mcode 登录，按地区、凭据类型和身份隔离 | [mmx quota show](https://github.com/MiniMax-AI/cli) 读模型剩余百分比。按量余额单独提示。 |
| OpenCode Go | 仅 OpenCode 数据目录里的 Go 专用登录项 | 会话内 Go 密钥。仅明确的订阅缺失错误判无订阅，普通 403 表示权限不足。 |
| DeepSeek | 依次识别 `DEEPSEEK_API_KEY`、本地 API 密钥文件、OpenCode 的 DeepSeek API 项 | 会话内 API 密钥。两端按币种展示[余额接口](https://api-docs.deepseek.com/api/get-user-balance/)的总余额。[Harness 账号授权](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/account/deepseek-account/README.md) 属于另一套协议，不发送至余额接口。 |
| Trae Global | 国际版存储，按当前地区查询美元金额包 | 同左。存储不可读、地区不匹配、登录失效分别提示。 |
| Trae CN | 国内版存储及积分接口 | 同左。保留无限量权益，不跨区借用登录。 |
| Grok Bot | 当前 Bot 账号和团队上下文，读[个人周额度或试用权益](https://docs.grok.com/grok-bot/settings-and-notifications) | 同左。共享池不重复计入，钥匙串可能需要手动刷新授权。 |

CLI 查找使用 [cli-runtime.ts](../packages/core/src/quota/readers/cli-runtime.ts)。GUI 环境补齐 Homebrew、用户安装、pnpm 和常见 Node 版本目录，忽略相对 PATH 和项目内 shim。macOS 只在查找 Codex 时追加系统及用户 Applications 目录下 ChatGPT、Codex 应用的内置 CLI，不向其他命令注入应用私有路径。Node sidecar 通过异步探测合并并发版本目录读取。外部 CLI 自身如何管理认证仍由上游决定。

### Antigravity 本地引擎

macOS 与 Linux 从 `~/.gemini/antigravity/daemon/hub_<端口>.json` 读取实际 HTTP 端口。校验文件归属、进程、引擎路径及回环监听者，拒绝多个活动实例。旧 IDE 只对匹配的进程查启动参数，同样核实监听者。从本机 `RetrieveUserQuotaSummary` 读取 `response.groups[].buckets[]`，查询前后通过 `GetUserStatus` 复核账号与套餐，每次请求后复查服务归属。身份字段只在进程内用于一致性核验及隔离。身份未知时要求两次额度摘要一致，仅展示当前值，不建立账号历史。

本地引擎不依赖 Gemini OAuth。发现独立桌面服务目录但服务已停、实例切换、权限失败或响应无额度时，不换用另一个 Google 登录。兼容旧版 Cloud Code 时用 `loadCodeAssist` 获取项目，再查 `retrieveUserQuotaSummary`，明确标注 Gemini OAuth 来源。两条路径均不从模型可用性或相同的剩余比例推算分组额度。本地引擎和各 IDE 的内部接口可能随版本变化。[官方 CLI](https://antigravity.google/docs/cli/commands/usage/) 另提供 `agy usage --json`，本实现没有把它当作桌面登录。

## 实际响应字段

协议以各订阅来源的 shared TypeScript 类型为准。下列差异会影响渲染和校验，不能把所有快照强制套进同一种结构。

| 订阅来源 | 关键字段 | 语义 |
| --- | --- | --- |
| [Codex](../apps/desktop/src/shared/codex-subscription.ts) | `hasAccount`、`fiveHour`、`weekly`、`windows`、`resetCredits` | 动态窗口保留实际上报周期和模型限制；窗口可为空，重置次数独立展示 |
| [Claude](../apps/desktop/src/shared/claude-subscription.ts) | `hasAccount`、`fiveHour`、`sevenDay`、`windows` | 从 CLI 结果保留总额度和模型分组，不新增直接读取认证的路径 |
| [Gemini CLI](../packages/core/src/quota/readers/gemini-subscription.ts) | `buckets[].modelId/tokenType/remainingFraction/resetTime` → `windows` | 每个有效 bucket 单独保留；缺失比例为未知，0 为耗尽，周期长度未知 |
| [Cursor](../packages/core/src/quota/shared/cursor-subscription.ts) | `cursorModels`、`otherModels`、`grokBot`、`plan` | 模型池、可选 `grokBot` 独立/试用池，以及按周计费周期或合并套餐额度 |
| [Trae Global / CN](../packages/core/src/quota/shared/trae-subscription.ts) | `limits[].usedPercent`、`unlimited`、`amounts`（`USD` / `credits`） | 国际版使用 USD 金额包，国内版使用积分并保留不限量明细 |
| [Grok Bot](../packages/core/src/quota/shared/grokbot-subscription.ts) | `weekly`、`planLabel` | 读取本机 Grok Bot 登录凭据并排除企业共享池；区分周重置与试用期到期 |
| [Copilot](../apps/desktop/src/shared/copilot-subscription.ts) | `limits[].remainingPercent`、`unlimited`、可选 `exhausted` | 已是剩余比例；缺失比例可为 `null`，不能再次用 `100 - value` 解释 |
| [Kimi](../apps/desktop/src/shared/kimi-subscription.ts) | `limits`、`region`、可选 `source` | 区分账号区域与读取来源 |
| [ZCode](../apps/desktop/src/shared/zcode-subscription.ts) | `limits`、`provider` | 保留提供方区别 |
| [OpenCode](../apps/desktop/src/shared/opencode-subscription.ts) | `limits`，含 `five-hour`、`weekly`、`monthly` | 优先解析官方 `usage.*.percent/resetsAt`；兼容旧 `*Usage.usagePercent/resetInSec`。月周期长度未知时保留 `null` |
| [Antigravity](../apps/desktop/src/shared/antigravity-subscription.ts) | 以 `bucketId` 标识的 `limits`，保留 `groupLabel` 和周期 | 用 `remainingFraction` 计算剩余比例。各窗口独立读取 `resetTime`，满额窗口不显示滚动的重置时间 |

当前 shared 快照均含 `status`、`planLabel`、`message`、`fetchedAt` 和 `stale`；具体状态枚举、空值与附加字段由各类型定义。`fetchedAt` 与 `resetsAt` 使用 Unix 秒：前者表示获取时间，后者表示窗口刷新或到期时间，不能混用。

[subscription-snapshot.schema.json](./schemas/subscription-snapshot.schema.json) 是供应商无关的结构示例，未覆盖上述所有字段差异，不能直接校验全部运行时 IPC 响应。修改实际协议时以 shared 类型、mapper 和对应测试为依据；需要统一运行时 Schema 时，应先补齐所有订阅来源的字段并验证真实结构。

例如一个虚构的 Codex 就绪快照为：

```json
{
  "status": "ready",
  "hasAccount": true,
  "fetchedAt": 1790000000,
  "stale": false,
  "planLabel": "Pro",
  "fiveHour": { "usedPercent": 36.5, "resetsAt": 1790003600 },
  "weekly": null,
  "message": null
}
```

## 比例、余额与套餐

`usedPercent` 的剩余比例按 `100 - usedPercent` 计算；Copilot 的 `remainingPercent` 在规范映射中只转换一次。未知、零额度、耗尽与无限额是不同状态。余额型订阅来源还保留金额信息，缺分母时不能制造百分比；金额余额不参与百分比预测和托盘风险判断。

各 mapper 按自身协议识别秒、毫秒或 ISO 时间；不要把某个订阅来源的转换规则推广为所有入口都接受同样格式。套餐名使用上游名称与有限归一化映射，不能据名称推断限额或刷新周期。

Tauri Desktop 通过卡片接收本次会话授权的 OpenCode Go API 密钥，调用 [OpenCode Go 官方用量 API](https://opencode.ai/docs/console/go/#usage) 查询五小时、周、月额度。官方响应给出 0–100 的已用百分比和重置时间，`1` 表示已用 1%。月周期时长与套餐档位在响应缺失时保留未知。CLI 使用同一官方用量接口，从 OpenCode 数据目录的 `auth.json` 读取 `opencode-go` 的 API 登录项，保留旧 `go` 项兼容，忽略其他渠道的密钥。按 `OPENCODE_HOME`、`XDG_DATA_HOME/opencode`、`~/.local/share/opencode` 确定目录，无显式路径且缺少默认认证文件时兼容原有 macOS 和 Windows 目录。请求期间切换账号或退出登录会废弃旧响应。解析仍兼容 [v1.19.0 usage 路由](https://github.com/anomalyco/opencode/blob/v1.19.0/packages/console/app/src/routes/zen/go/v1/usage.ts)和[早期响应结构](https://github.com/anomalyco/opencode/blob/2b8a596/packages/console/app/src/routes/zen/go/v1/usage.ts)。

CLI 中 Kimi 桌面版与 Code 是独立来源，卡片选择有效读数，不拼接不同来源的套餐和额度、不把共享池相加。Code 只登录时无需启动桌面版。路径与账号要求见 [Desktop README](../apps/desktop/README.md#kimi-桌面版与-kimi-code)。

## 缓存和失败处理

### Gemini CLI

凭据目录为 `(GEMINI_CLI_HOME || 用户 home)/.gemini`；`GEMINI_CLI_HOME` 指向 home 而非 `.gemini` 本身。要求 `settings.json` 的 `security.auth.selectedType` 为 `oauth-personal`，且 `oauth_creds.json` 的 `access_token` 和毫秒有效期 `expiry_date` 均有效。认证模式缺失、API key/Vertex 等模式、`GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true`、缺明文缓存、损坏或过期都返回明确失败；请在 Gemini CLI 中完成登录或更新缓存。

仅 POST 固定 `https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` 和 `:retrieveUserQuota`。已有 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_PROJECT_ID` 可作为 loadCodeAssist 的项目提示，优先使用响应项目；若响应确认已有 currentTier 却未返回项目，则使用已校验的配置项目。两者都缺失或尚未初始化时拒绝继续；不枚举项目、不调用 onboarding、不使用 refresh token、不切换 Antigravity 或网页身份。文件和响应均限制为 1 MiB，每次请求超时 20 秒，禁止重定向。

响应的 `remainingFraction` 只接受 [0,1] 内有限数，缺失/无效窗口不补零；model/tokenType 不相加，服务端 resetTime 单独保留，不猜 24 小时周期。套餐名称优先 paidTier.name，其次 currentTier.name/id，不按名称猜权益。未从响应获得验证身份，公开 `identityVerified=false`，内部仅以凭据指纹阻止跨凭据缓存继承；不写分析历史或发预测提醒。

实现依据是官方 Gemini CLI 固定提交 [`b041de017` 的存储路径](https://github.com/google-gemini/gemini-cli/blob/b041de017/packages/core/src/config/storage.ts)、[认证存储](https://github.com/google-gemini/gemini-cli/blob/b041de017/packages/core/src/code_assist/oauth-credential-storage.ts)、[请求契约](https://github.com/google-gemini/gemini-cli/blob/b041de017/packages/core/src/code_assist/types.ts) 和 [项目初始化](https://github.com/google-gemini/gemini-cli/blob/b041de017/packages/core/src/code_assist/setup.ts)。`v1internal` 是内部接口，不承诺第三方长期兼容；自动化验证使用脱敏模拟响应，不代表真实账号已完成联调。

### 通用缓存

当前读取器提供 `forceRefresh`，通常合并进行中的请求；绕过缓存不等于取消进行中的请求，也不保证上游提供新数据。各适配器的缓存语义不同：

- CLI 的 Codex、Claude、Gemini、DeepSeek、MiniMax 和 OpenCode 使用 [subscription-cache.ts](../packages/core/src/quota/readers/subscription-cache.ts)，按身份键区分，返回状态缓存 60 秒。只有临时失败才沿用最近成功数据并标记 `stale`；账号变化或认证等状态会清除当前成功展示，generation 防止旧请求回填缓存。
- Copilot、Kimi 的 reader 有各自的身份与来源检查，行为以相应测试为准。
- Cursor、ZCode 等读取器单独维护成功缓存，在发布结果前核对当前登录信息。

统一调度强制尝试刷新，并在主进程中以不可序列化的身份标记检查缓存归属。只有确认同账号时才沿用旧值；没有身份标记的旧快照不会进入当前账号卡片、历史或提醒。本地 Antigravity 引擎无法确认其账号时只显示实时读数，不采集账号历史。

新增或修改缓存时，应明确账号、来源、区域的键，以及认证失败、退出和并发迟到结果的处理。建议用测试固定这些边界，避免一次切换后展示上一账号额度。不要把“所有失败都可沿用旧数据”写成统一规则。

## 凭据与进程边界

以下是开发约束：

- 凭据读取与请求拼装留在主进程；IPC 只传递界面需要的字段，不传令牌、Cookie、认证文件内容或完整上游响应。
- 识别自定义端点和账号区域，不把不匹配的凭据发送到默认主机。网络 reader 使用受限目的地、超时及明确错误映射。
- 本应用直接读取认证文件时保持只读；调用 Agent CLI 的订阅来源另外考虑该 Agent 自身的行为。
- 用户可见错误只说明安装、登录、权限、兼容性或网络状态，避免展示包含凭据的底层响应。
- 本地日志或缓存降级只读取必要目录和大小范围；示例与测试使用虚构数据。

这些要求需要在每个 reader 中单独验证，不能仅因类型里没有 token 字段，就断言整个网络与认证过程已经满足所有边界。

## 展示与验证

订阅额度卡片位于主面板概览卡下方，macOS / Windows 托盘复用相同状态。设置中的通道开关默认开启，保存在 Desktop 用户配置目录的 `quota/preferences.json`；关闭后停止该来源的后台读取和提醒。首次启动可迁移旧 `localStorage` 的通道选择。是否显示还取决于账号与数据状态，读取失败并不总是隐藏。趋势、节奏、提醒阈值与验证范围见 [Desktop 额度管理](quota-management.md)。

修改时覆盖以下场景：未安装、未登录、过期、读取失败、未知套餐、缺失窗口、无限额、账号切换、并发返回、强制刷新及暂存旧读数。以各 reader 和 shared mapper 的 `*.test.ts` 为入口，运行方式见 [Desktop 测试说明](../apps/desktop/README.md#测试)。
