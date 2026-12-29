# 订阅额度管理

主窗口、托盘和 Windows 桌宠共用额度状态。桌面版启动时默认查询已开启的官方 CLI（Codex、Claude、Copilot、Muse Code、MiniMax）和本地登录态渠道（Gemini CLI、Cursor、Grok、ZCode、Antigravity、Qoder、Trae Global、Trae CN、Grok Bot），沿用本机官方 CLI 或客户端的登录状态。已启用的 Codex 和 Claude 监控目录分别读取各自的账号。渠道开关控制显示与轮询。Kimi 本地服务令牌、DeepSeek 和 OpenCode Go API 密钥通过卡片手动连接，仅用于当前桌面会话。详情弹窗仍保留各来源官方用量页或使用指南入口。Token 与费用由 Core 的本地统计链路计算。

CLI 浏览器面板也提供同一套卡片、详情、趋势和手动刷新。CLI 可独立读取现有 17 个订阅通道（含 Gemini CLI、Trae 国际版、Trae 国内版、Grok Bot 与 Cursor 周计费 / Grok Bot 池），无需运行 Quotern Desktop；仍需各 Agent 自身的有效登录状态，依赖 Agent 客户端/CLI 的来源保留原要求。网页显示的是提供 HTTP 服务的那台机器的额度。网页在可见时每 15 秒读取本地快照，回到页面时更新；上游读取仍受管理器间隔和退避约束。

额度的采样、归一化和分析位于 `packages/core/src/quota`。Desktop 的查询和密钥连接入口在 `apps/desktop/src/sidecar/quotas.ts` 与 `official-providers.ts`，复用 Core 的订阅读取器，Tauri 负责系统窗口和通知。各宿主的授权和读取方式见[逐渠道对照](subscription-plan-design.md#读取方式)。下文中 OMP 发现、附加凭据和逐供应商读取细节适用于对应的 Core 读取器。桌面端仅展示各来源实际给出的字段。

[历史采集源](../packages/core/src/sync/sources.ts)与额度渠道分开登记。Trae 的两个地区、独立 Grok Bot 和 DeepSeek API 余额按渠道对照表的授权边界处理。DeepSeek Harness 的 `dsh` 会话只证明有本地记录。OMP 额外提供本地观察，其他仅有会话采集的来源不据此查询或推算订阅。

## 查看与设置

总览和桌面托盘默认展示有额度或余额、明确账号或配置的渠道，包括已启用的监控目录、自定义服务和已连接的会话密钥。登录过期、权限不足、不支持的账号或套餐等状态在两处都保留。本次浏览中已显示的渠道短暂失败或需要重新登录时继续显示原因，页面只使用当前读数。仅安装客户端、存在其他产品的会话记录、具备接入方式或已开启检测，都不能单独确定渠道正在使用。

展开「其他渠道」可查看其余启用渠道的检测结果、进入详情或按指引连接。首次使用时从「查看全部渠道」进入。检测到有效账号或连接成功后，渠道自动移入默认列表，正在查看的详情关闭后再移动。断开会话密钥后回到其他渠道。主窗口和托盘分别记录当前展开状态。折叠不影响检测和提醒。要停止检测仍需在「设置 → 订阅」关闭渠道。

点击额度通知时，托盘从全部已启用渠道中核对目标，直接打开对应的额度窗口或服务详情。目标在「其他渠道」内时，关闭详情后仍保持原来的展开或收起状态。即使在自定义概览中隐藏整个订阅模块，通知仍可定位。

- 点击 Windows / macOS 托盘图标打开概览；右键菜单提供主窗口、自启动、设置和退出，Windows 另有当前桌面宠物的勾选开关。概览失焦或按 Esc 关闭，内容超过屏幕高度时内部滚动。
- 主窗口一张卡显示一个通道，默认保留名称、套餐、最多三个额度窗口与重置/到期时间。Antigravity 按官方模型组完整显示各周期和各自的重置时间。托盘卡片显示一个主要额度窗口，更多窗口可在卡片详情查看。时间窗口按月、周、日、小时从长到短排序，独立模型额度保留原有次序。剩余额度显示在分段进度条上方，周期使用「5 小时限额」「周限额」「月限额」「日限额」等中文说明，模型分组明确显示为「Opus 模型周限额」。Cursor 两个模型池显示为「Cursor模型额度」「其他模型额度」。除 Antigravity 外，至少两个窗口且全部已知的实际重置时间戳完全相同时，在套餐下显示一次「统一重置」；时间不同、未知或包含到期窗口时仍逐项显示，不按相同的分钟文案推断。Codex 在套餐旁以叠卡图标和 `xN` 显示重置次数。点击次数可直接查看每张重置卡的到期时间。只有状态说明的来源使用紧凑状态卡，保留名称和原因；状态行预留两行文字高度，同排卡片拉齐，避免重试按钮造成高度跳动。有效分析默认最多一行，优先展示耗尽估算，其次节奏；完整窗口与可交互趋势收在详情弹窗。点击整张卡片打开详情弹窗；悬停时高亮并延迟显示「点击查看详情」，键盘聚焦也会提示，Enter / Space 可打开。拖选文字与点击重试不会打开弹窗。
- 详情首页顶部显示各窗口的剩余额度和自动重置时间，刷新旁显示当前额度观测时间。进度条颜色和剩余百分比表达接近上限，0% 表达当前窗口耗尽；读数过旧、登录失效、组织共享池耗尽等额外状态保留，临时读取失败时可就地重试。旧数据不会生成当前耗尽预测，供应商未提供窗口或比例时不补造零值。卡片与详情仍可直接切换日期和倒计时显示。
- 已接入官方状态页的来源在详情中显示整体服务状态：绿色「服务正常」、黄色「轻微异常」、橙色「严重异常」、红色「重大故障」、蓝色「维护中」。绿色状态默认紧凑。点击卡片绿点直达右侧服务抽屉，关闭后焦点回到绿点。从额度详情打开同一抽屉时，返回后仍停在详情的服务摘要。轻微异常与维护状态可查看说明，严重异常或重大故障保持突出显示。获取失败或结果过期时显示灰色「状态未确认」。服务区域保留状态说明与官方状态页入口；具体产品与地区的影响以官方页面为准。只有配置了官方状态页的来源才轮询和显示。
- 两端「设置 → 订阅」按已验证账号配置额度提醒，保留原选择和规则帮助。Desktop 还可分别关闭接近上限提醒、恢复提醒、微型趋势，选择均匀 / 工作日 / 历史习惯参考节奏，或关闭通道。关闭通道同时暂停它的后台读取和提醒。
- Dashboard 和 Desktop 的「监控目录」自动读取默认目录，可额外添加最多 20 个已登录的 Codex home / Claude 配置目录，并编辑、移除或分别关闭监控、提醒。这里不执行登录或账号切换；同一目录切换登录后，后续读数跟随当前账号。新建、改路径或重新启用时按规范路径拒绝重复目录及默认目录；旧重复配置仍可移除或暂停。每个 profile 使用独立 reader 与缓存；变更配置会废弃旧请求结果。目录属于提供服务的本机，设置保存目录和备注，不复制认证文件。原有 Token / 会话采集目录配置保持独立；添加额度 profile 不会改变历史 Token 桶的采集范围。
- 目录列表显示读取状态与已核实的匿名账号标识；不同来源识别为同一账号时给出提示。同一通道、同一已核实账号的新鲜成功额度卡片只显示一份，优先观察时间较新的读数，同时间优先原生来源；失败、陈旧或身份未知的来源保持独立显示。合并仅影响展示，不合并配置、修改历史或停止监控。

## 多来源额度

点击 Codex 额度详情的叠卡 `xN`，相邻浮层列出可用重置资格的逐项到期时间。按 Esc 收起日期时焦点回到次数按钮。读取使用与额度快照相同的账号及只读凭据，优先使用额度响应内的明细，否则从独立接口查询。该接口的错误和限流单独处理，不影响已有额度或次数。缺失的到期时间保持未知，陈旧读数不显示为当前有效明细。Quotern 不使用重置资格。

OMP 的 `~/.omp/agent/agent.db` 中 `usage_history` 可自动发现多个订阅账号并列显示（可用 `QUOTERN_OMP_AGENT_DB` 指定数据库，或 `OMP_AGENT_DIR` 指定 agent 目录）。只读取窗口投影，不读取 `auth_credentials.data`。OMP 卡片标注本地记录与实际观察时间，缺少账号证据时注明未核实，过 30 分钟标记陈旧；独立观察卡不发额度通知或写账号分析历史。

官方读数与 OMP 记录只有在账号精确匹配、窗口词汇已知且本地观察更晚并仍在 30 分钟内时才替补。Claude 同时核对邮箱与组织，只从 `account_key` 中无冲突的 `org:` 或 `selected-org:` 段取组织，不能拿用户 ID 当组织 ID。Codex primary/secondary 是序号，必须有明确的 `window_label` 才确定时长。模型额度和账号额度分开，只有模型读数时不替补官方账号。只合并 `recorded_at` 完全相同的窗口。未登录或账号冲突不借用；旧的 OMP 不能覆盖较新的官方陈旧快照；原请求的 Retry-After 继续约束轮询。来源本身的时间与完成本机查询的时间分别保留。

## 提醒与分析口径

Gemini CLI 保留有效的 model/tokenType 窗口和服务端重置时间，不合并模型池或推测固定日周期。当前协议未提供周期长度，也未提供可验证的账号归属，因此该渠道只展示额度，不生成趋势、耗尽预测或阈值通知。认证与版本边界见 [Gemini CLI](subscription-plan-design.md#gemini-cli)。

5h 等短周期在已用 90% 时提醒；长周期在 70% 和 90% 时提醒。首次观察、账号变化、重新启用通知或通道时建立新基线，不补发旧提醒；同一周期每个阈值各提醒一次。利用率回调不重新触发阈值。只有供应商重置时间推进且消耗明显下降时才发送恢复提醒；套餐到期不当成额度重置。

节奏在界面显示为「额度消耗较慢」「额度消耗较快」「额度消耗正常」，悬停查看「当前已用 X%，按当前周期进度预计使用 Y%」及工作日/历史习惯等实际参考依据。内部仍以参考曲线与已用比例之间的百分点差值计算，不代表近期消耗速度或耗尽时间。工作日按系统本地日历的周一至周五计算，短于两天的窗口仍按均匀节奏。自动参考曲线需要近 28 天内至少 14 个不同日期的观察，否则退回均匀；长时间未观察的增量不会直接全部归到醒来的那一天。

耗尽预测使用近 90 分钟的有效额度样本，至少三条且跨度至少 30 分钟，斜率为正、预计耗尽早于已知重置时刻时才生成。最新样本过旧、账号身份不明、窗口已耗尽、周期变化或缺少重置证据时不生成预测。展示时，在已知同一账号/功能的限额范围内只保留最早一条，不跨相关窗口重置或已耗尽池外推；短周期重置未知时不展示其长周期预测。长周期余额可能先耗尽，因此不固定只显示最短周期。Codex 附加功能和独立模型池分别判断；未知范围不凭相同名称或重置时间合并。此筛选仅影响卡片与详情，不删除历史、修改原始分析或阈值通知。同一额度池的多个周期仅在最短周期显示趋势，卡片摘要与详情使用同一规则；最短周期采样不足时不回退到长周期。独立模型与功能额度池分别保留各自的最短周期趋势，后台仍完整记录各窗口历史。详情中的趋势图高 36px，保留 0–100% 纵轴，显示最近六小时的有效样本，支持鼠标与左右方向键查看；采样不足三条时不画线。

Copilot 的 Code completions 显示为「代码补全」。仅当实际快照明确返回聊天与代码补全都无限时，合并为「聊天与代码补全 · 无限」；有限、未知、缺失或共享池耗尽不合并。当前付费套餐的 Chat 消耗 AI Credits，代码补全无限，Free 补全有限额；不按套餐名称猜测权限，见 [GitHub 官方计费说明](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing)。旧版快照的双无限权益仍可正确展示。

OpenCode Go 保留五小时、周、月三种窗口，兼容官方 `usage.rolling/weekly/monthly` 与早期 `rollingUsage/weeklyUsage/monthlyUsage` 响应；官方百分比 1 表示已用 1%。月重置以接口时间为准，上游没有给出确切周期长度时不假设 30 天，因此月窗口可显示读数与趋势，但不生成依赖周期长度的节奏判断。

Antigravity 按[官方用量面板](https://antigravity.google/docs/cli/commands/usage/)的分组展示 Gemini Models 和 Claude and GPT models。主卡和详情默认在每组内先显示周限额，再显示 5 小时限额。手动指定重点窗口时，该窗口及其所在组前移。托盘摘要保留组名和周期。各组分别判断风险，耗尽的窗口仍显示 0%。满额时隐藏未开始周期的倒计时，未返回比例的窗口不显示。OMP 记录只识别对应的 `gemini-weekly`、`gemini-5h`、`3p-weekly` 和 `3p-5h`。

## 数据、刷新与故障

后台采样不依赖窗口或宠物是否可见。基础读取间隔：Codex 3 分钟，Claude / Cursor 等 5 分钟，Antigravity 10 分钟，Copilot 15 分钟。交互后较频繁，空闲后降低频率，最大周期 30 分钟。手动刷新会发起查询，进行中的同来源请求合并，按钮在等待期间禁用。收到恢复信号后会安排重新尝试。网络源的 Retry-After 被保留到调度层，未提供时逐步退避。

旧 Electron 版本使用独立的内存 Chromium session 读取额度。明确的连接关闭、重置、网络变化或网络挂起错误会合并重建代理配置与连接，并对 GET / HEAD 最多重试一次，沿用原请求的超时与取消信号；HTTP 401 / 403 / 429 和证书错误不走连接重试。连接重建等待同 session 的在途读取结束，不影响渲染器或更新服务。恢复/解锁先重建该网络 session，随后可越过本地失败退避尝试一次，但仍遵守服务端 Retry-After。

额度读数在查询完成后立即发布。首次历史导入占用数据锁时，后台合并等待中的采样写入，失败会提示，正常退出等待保存完成。Desktop 采样保存在用户配置目录的 `quota/history.json`，设置在同目录的 `preferences.json`。开发模式位于本 worktree 的 `.quotern-dev/electron/` 下。采样只保存不可逆账号键、来源、窗口身份、时间、百分比和重置时间，保留 90 天；不保存令牌或原始供应商响应。凭据指纹与历史账号键分离，稳定账号 ID 优先；只有不透明凭据时保守使用指纹，凭据更新可能开启新的历史序列。无法确认账号的本地引擎只显示当前额度。

CLI 将额度采样 `quota/history.json` 与设置保存在其数据目录下（正式运行默认 `~/.quotern/quota/`，隔离开发为 `.quotern-dev/data/quota/`）。两端不共享这两个可写文件，也不自动迁移对方的偏好和采样，避免同时运行时互相覆盖。

两端另将安全查询快照发布到 Core dataDir 下的 `quota-snapshots/cli.json` 和 `desktop.json`，按 runtime 分文件串行原子替换；Desktop 使用 `resolveDataDir()`，同样遵守开发隔离。`quotern quota` 与 `quotern mcp` 只读这些文件，既不打开偏好/历史 store，也不触发网页 GET 所带的交互刷新。默认选最近生成的有效文件；文件上限 1 MiB，读坏文件不修复。观察时间和文件生成时间分别校验 30 分钟新鲜度，已重置窗口清除预测。查询命令和 JSON 语义见 [CLI 文档](../CLI.md#额度查询与只读-mcp)。

`quota diagnostics` 将本次读取的固定阶段、HTTP 状态及错误码导出。通用 HTTP 层记录网络和限流，Codex/Claude/Gemini 另外记录认证与解析阶段；其余 reader 的未细分失败使用 `UNAVAILABLE`，不声称已重建所有内部尝试。`retainedFrom` 区分缓存保留和 OMP 替补，来源是实际展示数据的来源；native 失败后采用 OMP 时仍保留先前失败轨迹。`retryAt` 是后台失败退避时间，手动刷新仍沿用现有可主动重试规则。

快照发布失败会结束并报告当前批次，不自动循环重试文件系统错误；后续状态发布仍可再次尝试。Gemini 设置兼容 CLI 的 JSON 注释格式，认证缓存继续只读。

CLI 和 Tauri Desktop 的 Node sidecar 都会使用本机代理设置，启动环境可能不同。若网络需要代理，已设置 `HTTP_PROXY` / `HTTPS_PROXY` 仍可能不足；使用 Node 24 时，在启动 CLI 的同一终端先设置 `NODE_USE_ENV_PROXY=1`（PowerShell：`$env:NODE_USE_ENV_PROXY = '1'`）。这让 Node 的 `fetch` 使用已有环境代理，不会修改系统代理，见 [Node 官方说明](https://nodejs.org/docs/v24.0.2/api/cli.html#node_use_env_proxy1)。该开关不适用于所有早期 Node 版本。

写入采用串行原子替换。设置读取失败时暂停提醒并拒绝覆盖未知设置；保存失败不应用新选择。历史写入失败会提示，但不阻断当前额度展示。临时失败只在确认同账号时沿用旧值；账号切换或身份未知时清除旧账号展示与分析。

具体数据源限制及只读凭据边界见 [订阅数据说明](subscription-plan-design.md)。系统通知能否送达还取决于操作系统、应用打包身份与用户通知设置。

## Agent 建议、终端与扩展契约

桌面端在自动切换 Claude 默认账号和发起 Claude / Codex 五小时窗口请求前复查系统会话。锁屏、会话断开或状态无法确认时暂停这两项操作。解锁后，下一次符合条件的额度更新可以继续执行。锁屏取消的启动不计入当期尝试次数。

`quotern quota recommend` / MCP `quota_recommend` 基于已有快照提供精确模型组或功能池的监控账号建议；`quotern prompt` 提供只读终端摘要。模型池未知、身份未知、陈旧、失败、OMP 观察或旧快照不强行推荐；不执行登录或切换。命令与限制见 [CLI 使用说明](../CLI.md#账号建议渠道描述与终端摘要)。

Claude 缺少五小时或共享周窗口时，推荐保守返回未知，原有部分额度展示保留。Codex 单共享窗口仍可参与判断，功能池的全部已知周期均参与瓶颈计算。

`packages/core/src/quota/shared/provider-descriptors.ts` 是浏览器安全、版本化的渠道元数据契约：平台/策略限制、认证类别、刷新间隔、状态页、数值/诊断/profile 能力集中登记。`subscription-channels.ts` 从表投影兼容的 ID/名称；runtime reader 绑定使用穷尽类型检查。`quota providers --json` 可检查该契约。

新增来源仍需显式实现 reader、注册绑定、双端品牌图标与测试。该表不执行脚本、读取外部插件或推断实际账号权限。能力表示结构上限，不代替窗口自身的身份/周期/新鲜度证据；basic 诊断不宣称重建全部内部尝试。原 native 间隔、profile 间隔、OMP 独立 60 秒和四个状态页不变。

## 上游协议复核

[协议清单](../scripts/upstream-contracts.json)记录人工复核过的 npm 版本、字段和官方文档关键表述。每周检查会对比最新版本和文档。文档只允许在原 HTTPS 站点内跳转，最多三次，共用 15 秒超时。版本变化、未建基线或文案缺失都会触发复核。检查失败时保留原 Issue，全部一致才会自动关闭。工作流不会自行更新 `verifiedVersion`。

复核新版本时，先对照对应版本的发布物、源码或脱敏实测记录，核实字段及单位，更新[契约用例](../packages/core/test/upstream-contracts.test.ts)。运行 `corepack pnpm --filter quotern-core test` 和 `corepack pnpm test:replay`，确认通过后再更新对应版本。用 `corepack pnpm test:upstream-contracts` 验证检查器，`corepack pnpm check:upstream-contracts` 生成在线报告到 `.quotern-dev/upstream-contracts/`。

### 2026-12-12 复核依据

基线覆盖下表的字段、命令和合成样本。线上订阅权益、所有账号类型及未来版本仍须另外验证。

| 来源 | 核实方式与边界 |
| --- | --- |
| Codex 0.177.3 | [发布版协议](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/protocol/src/protocol.rs#L2626-L2736)与[额度结构](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/codex-backend-openapi-models/src/models/rate_limit_window_snapshot.rs)。回放累计与单次用量，核对已用百分比和以秒计的窗口时长。 |
| Claude Code 2.1.346 | [官方 CLI](https://github.com/anthropics/claude-code/releases/tag/v2.1.346) 连接回环模拟服务，实际生成 assistant 与手动压缩日志。核对 `message.usage` 和 `compactMetadata.postTokens`。另实测 `auth status --json` 和 `-p /usage --output-format json`，本机只返回费用摘要，未给出订阅窗口。此时额度保持未知，带窗口的响应由合成用例覆盖。 |
| OpenCode 1.19.6 | [消息计量](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/session/session.ts#L338-L377)、[凭据结构](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/auth/index.ts)与[Go 用量接口](https://opencode.ai/docs/console/go/#usage)。回放独立缓存与推理计数、渠道、三个百分比窗口和切换账号期间的响应。 |
| Grok 1.0.106 | [官方 macOS arm64 发布物](https://registry.npmjs.org/@xai-official%2fgrok-darwin-arm64/1.0.106)，构建号 `f5c6f2a85b5a`。以本地测试身份和回环服务运行 ACP 初始化、`cached_token` 和 `_x.ai/billing`，核对周窗口、旧版 `used.val / monthlyLimit.val` 与自定义认证文件。[公开结构](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/extensions/billing.rs#L19-L109)另用于核对套餐字段。 |
| OMP 19.5.1 | [输出分项](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/catalog/src/types.ts#L229-L262)、[额度写入](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/auth/usage.ts#L623-L645)、[身份键](https://github.com/can1357/oh-my-pi/blob/1260b67459232c47a4bfacc979d95c929f6e3525/packages/ai/src/auth/usage-cache.ts#L131-L160)。以 JSONL 和临时 SQLite 核对推理分项、账号、额度比例、毫秒时间戳及账号与模型窗口的隔离。 |
| Pi 1.10.0 | [用量结构](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/ai/src/types.ts#L485-L504)与[会话写入](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/src/core/session-manager.ts#L1243-L1252)。回放输入、输出、推理、缓存与 provider，复读同一条消息不重复计量。 |
