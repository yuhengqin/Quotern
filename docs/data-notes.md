# 数据采集与统计注意事项

采集结果必须在重复执行、扩大日期范围、日志写入中途和应用重启后保持一致。下列规则以 Core 的实际合并和读取方式为依据；扩展 parser 时应保留对应的回归用例。

## 统计桶与增量状态

面板扩围时，`localCollectSince` 记录请求的最早日期，`coveredBeforeBackfill` 暂存此前成功覆盖的起点。只有补采完成且没有失败或部分失败时才清除该标记。失败后重试和重启后的同范围请求都会重新补采，已覆盖的短范围可继续查询。扩围等待在途采集结束后独立执行，保留队列和 Codex 待抵扣明细。

[bucketKey](../packages/core/src/queue/keys.ts) 由 `source | collector | model | project | hour_start` 组成。`hour_start` 的名字虽含 hour，实际按 UTC 半小时对齐。队列按 UTC 月写入 JSONL，同 key 可以有多个版本；[读取队列](../packages/core/src/queue/index.ts)时以后出现的版本为准，不能把文件中的所有行直接求和。构造内存键时依次转义字段中的 `%` 和 `|`，避免项目与模型被错误合并，磁盘字段保留原文。按范围回读从起点所在的 UTC 月开始，兼容非标准命名的旧队列文件。

通用合并路径 [syncSourceBuckets](../packages/core/src/sync/index.ts) 用 `parsedFullRescan` 区分 parser 返回的两种桶语义：

- 解析前无有效游标、解析后出现状态：结果是重扫快照，替换同 key 旧桶。
- 有增量状态的续读：结果是差额，与旧桶累加。

通用路径不会仅因旧 key 未再次出现就清除它；`unknown` 模型归并仍可能撤销旧桶。专用来源另有规则：

- Cursor 以当前账号非空导出替换同 key 桶。在本轮涉及月份内，从快照最早半小时起，消失的旧桶连同费用一起清零。空导出没有覆盖下界，保留历史。格式损坏或导出期间换号时跳过本轮。
- Trae 国际版桌面客户端存在官方用量接口凭据时，`syncTraeApi` 以绝对快照同步 `collector=trae-global-api` 并优先采用来源上报费用 `reported_cost_usd`；同时清零旧国际版 `trae-ide` 桶而保留 `trae-cn-ide`。切号只替换本次查询范围，完整分页明确返回空集也可撤回该范围。换号拉取失败、登录文件或其中的账号记录损坏、从备份恢复后暂时无法访问 API 时，保留已有 API 快照。退出登录后，按本地 SQLite 实际提供用量的北京时间自然日撤回对应 API 桶，即便只剩部分记录也采用本地数值，总量可能下降。无本地记录的日子保留 API 数据。
- ZCode 遇到达到 50,000 条旧上限的游标或补采时，用可读数据库中的绝对值替换同键旧数值。暂时缺失的桶保留原值，游标的 `deferredBuckets` 记住这些键，恢复后首次出现按绝对值写入，避免把保留的历史再加一次。相关替换可在修订中看到 `zcode-rescan`。
- AutoClaw / WorkBuddy 还识别 parser 的 `fullRescan` 迁移标记，分别撤销迁移后不再产出的旧项目桶或旧 `unknown` 项目桶。
- 除 Trae 国际版已完成分页的 API 快照外，空桶结果不会清空已有统计。

DevEco Code（[deveco.ts](../packages/core/src/parsers/deveco.ts)）、CodeArts Agent（[codearts-agent.ts](../packages/core/src/parsers/codearts-agent.ts)）和 PI-Desktop（[pi-desktop.ts](../packages/core/src/parsers/pi-desktop.ts)）的游标推进均要求在有效差额、时间戳和半小时槽位确认后再写入，避免原地更新的消息行或缺少时间戳的消息提前消耗累计总额。

扩大采集窗时清游标并通知 Desktop worker 丢弃自己的游标缓存，保留 queue 后补扫；缩小展示范围不收缩采集下限。桶写盘后立即保存游标可以缩短重复读取窗口，但两个文件的写入不是一个数据库事务，不应宣称具备任意崩溃下的严格一次性保证。

例：已有一条 120 Token 的记录，范围从 7 天扩大到 90 天后再次读到它，结果仍应是 120；以后新读到 30 才累加为 150。

证据：[范围扩展测试](../packages/core/test/range-expand.test.ts)、[项目迁移测试](../packages/core/test/workbuddy-autoclaw-migration.test.ts)、[ensureLocalCollectRange](../packages/core/src/server/state.ts)。

## 旧日志用量补录

在设置的本地备份附近选择 Claude Code 的原始 `.jsonl`，预览后再确认。每批最多 20 个文件、8 MiB；本机采集实例负责写入。预览仅保留冻结的数值候选，不能确定身份或与旧统计重叠的记录不补入。Codex 的分叉与账本补差暂无法可靠对账，不作为补录来源。当前支持原始日志，不将 Quotern 备份文件当作日志导入。

确认会在数据锁内重新核对，若已采集到预览中的记录，须重新预览。补录保存在 `usage-recovery.json`，只保留请求哈希、日期、项目标签、模型及用量证据，不保留日志正文或凭据。读取时将它与正常用量合并；后来采集到同一请求时以正常读数为准。补录可扩展报表的起点，不更改采集设置及游标；计入本地备份，不生成会话正文或补造实际费用。

## JSONL 尾部与文件变化

Muse 的 `model_completed` / `automated_review_completed` 以事件 ID 去重，输入计数包含缓存，普通输入扣除缓存读写。变化文件重读数值投影，按前后桶差额处理重写与后到项目元数据；保留帧只解析一层 `children[].record_json`，不递归任意正文。Muse 额度保留 `asOfMs`，无身份的缓存不用于可信账号提醒或自动请求。

使用 [JsonlLineReader](../packages/core/src/parsers/jsonl-tail.ts) 返回的 `nextOffset` 保存字节偏移，不能用开始扫描时的文件大小代替实际消费位置。

- 带换行的完整记录可以推进游标；损坏的已换行记录会被越过，避免永久卡住。
- 无换行尾部只有在可判为完整 JSON 时才提交；半条记录留待下轮重读。
- 多字节字符、CRLF、文件追加与截断需要独立处理，字符数不能充当字节偏移。
- 文件替换或缩短时按各 parser 的 inode / size 检测规则重新读取，并保持快照与差额语义一致。

证据：[JSONL 边界测试](../packages/core/test/jsonl-tail.test.ts)。

## 采集中断恢复

同一数据目录的写入共用数据锁。游标缓存以文件身份、大小和纳秒级时间戳确认是否有效。写入队列前先暂存下一版游标，再原子发布包含绝对桶值的提交记录。进程中断后，下一次事务在锁内重放未完成的绝对值并替换游标，最后移除记录。查询只在内存覆盖批次中的绝对值，读取期间提交状态变化时重新取快照。只有写事务执行恢复，重放前修复未换行的断写残片。该机制处理进程中断，不承诺掉电后的文件系统持久性。

新批次在 v1 记录中增加行内容与暂存游标的 SHA-256 摘要。恢复前验证两者及游标结构；暂存游标已改名时核对正式文件。发现损坏即停止恢复并保留提交记录。旧批次没有摘要时继续校验结构。日常追加先分隔没有换行的旧尾行，保留原始内容。只有恢复进行中的追加会截掉无法解析的尾部残片。回归用例见[队列完整性测试](../packages/core/test/queue-integrity.test.ts)。

已封存日期在载入时按实际桶内容指纹核对，变更日期重算，缺失日期移除。每次桶更新生成新的快照，重复查询可复用当日投影。

核查历史时，非法 UTF-8 行以 `invalid_encoding` 和行号记录并跳过，不能把损坏字节当成项目名的一部分。待写批次损坏时，核查报告 `invalid_pending_batch`、只汇总可核实的行并标为不完整。常规写入和副本重建仍会停止，保留原件。手动补录仅与通过数量校验的请求证据去重，旧记录缺少可靠证据时新导入仍按存疑处理。已确认的补录不会因损坏的同名请求而消失。

## 流式请求与续读

Claude 和 Command Code 用消息标识合并同一调用的累计快照，Claude 有请求标识时一并匹配。整次读完或中途重启都按五个 Token 分项分别保留已见最大值，仅追加增长量。旧片段重现不会降低下次比较的基数。流式输出跨半小时仍归最先读到的桶，旧游标缺少该时间时从下一次可核实的快照开始记录。首行只写了一部分时不沿用临时推断的项目名。无消息标识的记录不能跨文件判重，按已消费的字节位置续读。

Claude 对每个有身份的请求保留首个明确模型，缺少模型的片段不会沿用另一请求的模型。后续补充模型时，即使用量没有增长，也按相同的请求摘要和首次计量时间将这一笔用量移到对应模型。其他未确认的请求保留在 `unknown`。无请求证据的旧桶沿用原有的同时间段归并规则。

Claude 文件游标缺少 `streamRevision` 或仍为 1 时，采集器会复核原文件中已经读过的部分。按请求摘要、首次计量时间、会话引用和五项用量核对游标与队列。旧版可能把一次调用的后续增量计入同一项目、采集端和半小时的另一模型。只有原日志能证实各次累计量、涉及的桶分项和请求数都能对平时，才把这笔请求归回对应模型。缓存写入时长优先采用原片段依次提供的证据，已归属的写入不会被迟到片段覆盖。

v1.1.3 的记录没有会话引用，需要原始消息和请求标识共同匹配。整读只保存末段的记录，还需各片段明确属于同一会话、旧用量与末段完全相符，才能补回漏记的分项。[升级回放](../packages/core/test/claude-upgrade.test.ts)覆盖直接升级和已做过一次复核的历史。校正以绝对值追加，与游标和新读到的增量一并提交。离线文件等重新出现后再检查。身份冲突、缺少请求明细或分项无法对平时保留原记录，队列与重新读取的会话可能仍有差异。

## 累计账本与多来源去重

Codex JSONL 提供拆分明细，线程数据库提供生命周期累计量。[codex-ledger.ts](../packages/core/src/parsers/codex-ledger.ts) 只补尚未被文件或已记水位解释的差额，不能把数据库累计值直接加到文件结果上。

水位表示已经贡献的生命周期总量，会随本轮精确明细和已观察文件累计量推进。窗口外记录和 fork replay 也会影响已观察量，避免它们重新成为补差。已有 rollout 游标但没有账本水位时先初始化，不再次计入整段历史。

例如账本累计 100、已解释文件累计 60，仅补 40。新补差按线程保留原桶、累计区间和未抵扣金额。普通明细或确认继承的事件迟到时，先核对账本周期，再按区间或账本时间抵扣并写回原桶。扩大采集范围时保留未结算补差的归属。旧版未保存这类归属，无法可靠地自动反推历史抵扣。fork 按规范化用量和响应标识或累计事件时间匹配连续回放前缀，遇到分叉即固定边界。无累计和响应标识的旧日志保留时钟可变的前缀匹配。账本缺少输入、输出和缓存拆分，补差当前归入 `input_tokens`，并标记 `collector=codex-ledger`；这部分费用是估算，不能解释为完整请求明细。

证据：[账本补差测试](../packages/core/test/codex-ledger.test.ts)。

Codex 计量读取 `sessions` 和 `archived_sessions` 中的 `.jsonl` / `.jsonl.zst`。同目录双副本优先普通文件，共用逻辑路径；游标偏移始终指向解压后的字节。格式切换或归档移动依赖事件身份去重，损坏压缩文件报错且不提交半轮游标。会话元数据采集也读取这两种格式，使用独立快照。

匿名 Codex 日志压缩、移位或被替换时，先核对已计量前缀指纹。旧游标缺少指纹或无法匹配时，采集按项目重读可见匿名日志，在重叠时间桶内以新匿名用量为准，保留能独立核实的会话请求和压缩明细，不冲销独立账本。无来源证据的旧余额可能下降，原值保存在 JSONL 修订中，`codex-replay` 表示此次匿名重放。没有对应新桶的历史不凭空迁移。重放时暂时缺失的同项目匿名文件保留重读标记。文件恢复后即使长度和指纹不变，也重新核对同一时段内的所有可读匿名记录，之后恢复增量采集。参见[截断与归档回放](../packages/core/test/zcode-codex-dedup.test.ts)。

独立 compaction 通过 `token_usage_record.response_id` 和 `compacted.compaction_response_id` 配对；仅匹配标记的用量进入统计，状态跨扫描保存。最新请求已被推进的 `token_count` 覆盖时不另加一次；独立用量不改变普通累计差分的基线。首次升级会重放旧文件前缀补识别 compaction，已记录普通事件不重复输出。

compaction 与账本采取保守重叠口径：账本先补出差额时，可将该额度分配给同线程待配对请求；标记晚到只输出剩余量，部分剩余仍标为账本补齐，不能恢复精确输入/输出/请求数。旧游标升级也用已记账本水位超过普通用量的部分抵扣。账本没有 response ID，无法证明差额属于哪个请求；在请求记录出现之前已经补出的差额，以及旧数据无法恢复的关联，是这一口径的限制。账本实际读数与“普通用量 + 独立 compaction + 补差”的水位分别保存，避免把账本暂时落后误判为重置。

数据源目录支持范围要逐个确认。当前 [WorkBuddy parser](../packages/core/src/parsers/workbuddy.ts) 读取单个 `WORKBUDDY_HOME`（默认 `~/.workbuddy`）及其 `workbuddy.db`，没有同时合并两个安装目录的逻辑。其他 Agent 的多目录支持不能直接类推到 WorkBuddy。

## 计量事件和归属

[usageEventsForBucket](../packages/core/src/usage-event.ts) 将一个生效桶拆成互不重叠的本地事件。每条保留来源、采集器、模型、项目、半小时起点、五类用量和证据质量。完整请求为 `request`，明确配对的独立压缩为 `compaction`，只有差量依据时为 `delta`，账本补差为 `ledger`，未覆盖量为 `aggregate`。事件数不等于请求数。费用仍由桶级规则计算，来源上报金额不会按 Token 比例虚分到单个请求。

Claude、Codex 的新明细仅在日志给出会话身份时附加来源内的 SHA-256 引用，可用 `usageSessionReference(source, sessionId)` 从已知本地会话核对。Claude 流式更新冲突时保留冲突标志。Codex 仅从已读的 `creator_account_id` 生成 OpenAI 账号引用，切换会话时清空，文件尾续扫从游标恢复。这是创建者证据，不能证明扣款账号、订阅或实付金额。历史缺失、手动恢复的数值记录和无身份依据的来源都保留未知，不按时间、模型或当前登录人猜测。导入去重仍以来源和请求摘要为准。对外发送的聚合结构不包含这些引用。

Cursor 和 Trae 按当前有效快照统计，重叠部分跨账号替换，不叠加。JSONL 修订的可选 `snapshot.basis` 记录 Cursor 导出、Trae 官网或本地日替换。仅当 Cursor 成功的候选身份来自当前令牌的明确主体，或 Trae 登录信息有稳定用户 ID 时，才给新快照附加匿名 `accountRef`。仅有旧 CLI 配置、无主体凭据或本地 SQLite 时保持未知。换号且用量相同仍追加证据修订。旧行保持原样，备份、恢复、重建保留修订，可在独立目录复核旧值。见[快照回归](../packages/core/test/snapshot-history.test.ts)。

[计价和追溯](../packages/core/src/pricing/request-pricing.ts) 共用校验和扣减规则。重复、损坏或超过剩余分项的请求不消耗明细，未能解释的数量保留汇总定价。校验只影响证据使用，不改桶的五项总量。异常通过事件接口返回。覆盖样例见[增量与旧数据](../packages/core/test/usage-evidence.test.ts)和[压缩与会话切换](../packages/core/test/codex-compaction.test.ts)。

[历史核查](../packages/core/src/usage-history.ts)逐月读取物理行，重放绝对记录和已发布的待恢复批次，再对手动补录按原始请求身份去重。查询在文件版本变化时最多读取三次，各次按目录内已验证的价格同步计算，不沿用其他目录的手动价或覆盖表。对比时仅在价格指纹不同的情况下分批复算旧桶。`audit` 的文件结构检查覆盖全部历史，计量警告只检查筛选后的生效桶。旧记录无法说明上游实际操作时，只提供观测到的字段变化。调用方法和重建边界见 [CLI 用量历史](../CLI.md#核查与重建用量历史)。

`pricing_requests` 缺省或为空数组都表示没有逐条请求证据。显式的 `null` 是损坏的证据，核查报告 `invalid_fact`。即使用量和费用相同，`trace` 与 `diff` 也会将此类损坏的出现或修复列为 `evidence` 变化。

## Token 总量与展示拆分

[computeTokens](../packages/core/src/pricing/index.ts) 按下面五项相加，缺失字段按 0 处理：

```text
input_tokens + output_tokens + cached_input_tokens
  + cache_creation_input_tokens + reasoning_output_tokens
```

该函数直接计算明细，不信任存量 `total_tokens`。来源归一化仍由 parser 负责，例如 ZCode 输入包含缓存时先拆出缓存，其供应商总量不含 reasoning 时要补齐。不要在 UI 再做一轮相同扣减。

趋势图使用 API 提供的权威总量，拆分未覆盖的部分保留为 `otherTokens`。小时 API 的输入是未缓存输入：输入 10、缓存读 12,000、输出 8 时，图表仍应显示输入 10，总量 12,018。

主面板和托盘复用 [dashboard-trend.ts](../packages/core/src/dashboard-trend.ts) 和[来源筛选](../packages/dashboard/src/lib/usage-filter.ts)。浏览器和 Desktop 通过各自的 `dashboard-data.ts` 调用[同一套范围和单日计算](../packages/dashboard/src/lib/dashboard-projection.ts)，一次计算使用同一时钟，宿主分别传入演示时间或系统时间。修改范围、小时、热力图或比较趋势时要检查两端的实际入口。

日汇总、项目和来源明细保留原始费用精度，零费用明细不分摊其他模型的费用。旧日快照仅有 Token 权重时才按权重估算分项金额，整分金额保留原有余数分配，不足整分的金额按比例保留精度。旧格式只有总 Token 时，两端保留各自的输入和缓存比例估算，这些分项不能作为请求计量证据。

证据：[趋势测试](../packages/core/test/dashboard-trend.test.ts)、[Dashboard 数据测试](../packages/dashboard/src/lib/dashboard-data.test.ts)、[来源筛选测试](../packages/dashboard/src/lib/usage-filter.test.ts)。

## 请求数与缓存命中率

会话概览通过独立的 `sessions/<source>.json` 本地元数据缓存采集，不从 Token 桶的 `conversation_count` 推导。保存会话/消息身份、角色、时间和不可逆的回放匹配摘要，不保存消息正文。Schema 5 额外为 Claude/Codex 的明确 cwd 保存项目路径哈希和末级目录名，不保存完整路径；自动重读仍存在的旧日志补齐证据。独立游标首次补扫原始消息，后续 JSONL 追加增量读取；文件重写重建对应快照。消息单独变化也触发面板刷新。

会话数按来源和逻辑会话去重，总消息数只计用户与 AI 逻辑消息，排除工具、元数据及事件镜像。日期筛选只使用范围内的消息：跨天会话计一次，总时长是各会话范围内首末消息跨度之和；同时进行的会话分别累计。不具备完整消息元数据的来源显示覆盖不完整。

Pi 的 `reasoning` 和 OMP 的 `reasoningTokens` 都已包含在 `output` 中。解析时将推理从普通输出中拆出，保留上游额外报告的总量。OpenCode 的持久化输出已扣除推理。Pi 和 OMP 新采集记录及可重读的会话明细采用修正后的口径。历史汇总桶缺少逐条归属，升级时不盲目扣减，因此旧汇总与重新读取的明细可能存在差异。

Schema 8 增加独立用量事件与上下文观察，首批支持 Claude、Codex、OpenCode、Pi、OMP，不改变既有消息计数或 Token 桶。OpenCode SQL 只投影用量、模型、provider、费用和时钟，计入 compaction 调用但不把它计作逻辑消息。旧缓存继续可读并重扫仍存在的日志，已删除的原始日志无法恢复会话用量归属。

Claude 和 Codex 的文件快照用 `usageRevision` 单独记录会话计量规则版本。旧快照在下一次发现对应日志时从头重读该文件，暂时缺失的文件保留历史，重现后再更新。重读不修改用量队列和采集游标。两条路径分别从原始日志提取数据，能确认事件身份时，可用会话观察的 `pricingFact.id` 核对计量事件的 `evidenceRef`，参见[逐笔对账回放](../packages/core/test/collector-replay.test.ts)。

- Claude 的一次调用沿用首次有效计量时间，流式更新对五个分项分别取最大值，同时保留已有的缓存写入时长和服务档位。缺少时长分项不等于零，迟到片段不能降低已确认的一小时或五分钟写入量。新增分项只占用尚未归类的写入量，分项合计不超过实际写入总量。上下文的观察时间单独记录。
- Codex 复用[用量差分规则](../packages/core/src/parsers/codex-usage.ts)。有单次报告时优先用报告，否则按模型跟踪累计值，首条可计量的累计值计入用量，不能据此推断一次调用。相同累计快照不重复计量。事件序号包括空的 `info` 对象或时钟无效的通知，独立压缩不推进普通请求序号和累计值。父子会话仍按继承前缀排除回放。归档或压缩导致路径变化时，在同一 Codex 目录和同名日志内核对会话、时间、模型及日志或请求摘要。若仍有旧路径快照，重读归档时同时保留 v1.1.3 的计量摘要。归档也已离线时，只用相同文件摘要或经新旧摘要双向核实的用量匹配。可按原顺序核对显式零值、单次总量和各模型累计值，无法完整还原并核对的记录继续保留。新版本中同一时刻的多次调用按各自序号保留，未匹配的离线记录继续可查。参见[归档升级回归](../packages/core/test/codex-compressed.test.ts)。

会话只使用来源提供的命名信息，不截取聊天正文生成标题。标题会清理控制字符并限制为 200 字符，只显示在已聚合出的会话上。没有标题时，会话列表和详情按昵称、角色、未命名的顺序显示，并保留短会话 ID。昵称可搜索，不写进标题字段。

- 从 Schema 9 起，Claude 的 `custom-title` 优先于 `ai-title`。查询时另读 Codex 的 `session_index.jsonl` 中的 `thread_name`、最新 state 数据库的 `threads.name` 和 OpenCode 的 `session.title`。Codex 的 `title` 和 `first_user_message` 可能包含提示词，不作为标题。
- pi 采用最后一条 `session_info.name`，空名称清除旧标题。DeepSeek Harness 的普通及压缩日志均读取 `session/title` 的 `data.title`，手动命名优先于模型标题，排除继承前缀和可能包含原始提示词的 `fallback`。子会话的 `subagent/descriptor` 中的 `data.label` 作为昵称。这两类文件用 `titleRevision` 记录是否已扫描命名事件，旧文件在升级后首次同步时补读一次。暂时离线的文件保留快照，重新发现后再补读。
- Antigravity 的应用、IDE 和 CLI 分别读取各自的 `conversation_summaries.db`。按会话 ID 匹配 `conversation_summaries.title` 和 `agent_name`，主表缺行时才使用 `conversations_fts` 中 `chunk_index = -1` 的标题。不读取预览或正文列。每次同步独立检查索引，单独改名或清空标题无需追加会话消息，索引或记录暂不可用时保留上次取得的名称。
- Antigravity 的会话索引可能只有消息和时间。[用量采集](../packages/core/src/parsers/antigravity.ts) 把会话 ID 存在用量桶的 `project` 字段中。会话查询只用所选范围内有正用量的 Antigravity 桶为同 ID 的已有会话补充模型名，跳过未知标记。多个已知模型都可搜索、筛选和匹配导出，不推断最后使用的模型。估算用量不写入会话 Token、费用或请求明细。其他 Agent 的项目名不参与这项匹配。

`GET /functions/tud-session-activity` 使用与主面板相同的日期及 Agent 筛选，返回最近活动、上下文、逐会话 Token 与按事件计费归属。上下文容量只采用来源明确记录的数字，最近请求输入标为估计；Claude 压缩后采用 postTokens，没有该数字时清除旧占用，显示压缩后用量未知。最近活动不证明 Agent 正在执行。贡献名为“本机 Token 消耗占比”，保留未归属 Token；会话与桶口径不一致时明确标记并用两者较大的总量作为分母。

provider 和认证类型分别保留；普通 OpenAI/Anthropic 名称不能证明订阅。会话内切换渠道时逐事件归属，不把整段会话算给最后一个服务。来源记录费用、按当前价格估算、混合/缺失分别标注；Claude cost-state 的会话费用覆盖同范围请求估价，部分模型金额未知时保持不完整。来源金额不等于实际账单。账号仅保留本地不可逆关联键，有相同账号证据时关联额度 profile 名称，不用当前登录状态反推旧会话付费方式。不提供会话级缓存诊断。

Codex 的明确 chatgpt 认证标记，或 OpenAI 来源事件中已知的 rate_limits.plan_type，可作为订阅/API 证据；显式认证优先，缺少限额或不认识的套餐值仍保持未知。“用量归属”按服务商、计费方式和账号标识分组，始终显示订阅/API/未知状态，以及匹配的账号名称和匿名短标识；未记录账号时明确显示未知。接口的 `billing[].sessionRefs` 按来源和会话 ID 去重，来自通过时间筛选、流式去重和 fork 排除后的贡献事件，包含仅记录费用的会话；汇总补差不虚构会话引用。关联会话弹窗复用搜索、Agent/项目筛选和每页 12 条分页，展示会话在当前范围内的完整用量；跨多个归属组的会话不能重复加总。旧服务未提供引用时提示更新重启，不根据折叠后的会话归属猜测关联。

任务执行时长使用独立的工作事件时钟，不改变消息数、会话数或总时长。Codex 按 `turn_id` 配对任务，优先使用 `task_complete.duration_ms`，缺失时用任务开始与完成/取消事件的时间差；真实 turn UUID 的跨文件/继承副本只计一次，旧格式任务标签按会话隔离。进行中或缺少结束证据的任务不通过下一次 prompt 补全。任务时长包含 TTFT、思考和工具执行，不能将减去第一次 TTFT 后的数值称为纯生成时长。

其他 Agent 以真实用户消息划分回合，累加用户消息到该轮最后工作事件的跨度，并明确标注“估算”。工作事件包括已核实的助手输出、思考、工具及步骤进展；排除设置、元数据、usage 与注入事件。OpenCode/ZCode 使用消息 created/completed 以及助手归属的 text/reasoning/tool part 时钟；Antigravity 使用 model 的 created/completed 时钟。估算可能包含排队等待。消息统计仍只计用户和 AI 逻辑消息。

任务区间按本地日期窗口裁剪，跨午夜只累计窗口内的部分；总时长继续按范围内首末消息计算。接口 `taskSeconds` 提供任务时长，`taskTimingKind` 区分 recorded/estimated/mixed/empty/unavailable，附带估算与缺失计时的来源。旧 `activeSeconds` 保留原助手消息跨度估算以兼容接口，面板改用 `taskSeconds`。Schema 4 会独立补扫历史工作事件，保留原始日志已经删除的消息元数据；只持久化身份、事件类别和时钟，不保存正文。

[local-metrics.ts](../packages/core/src/local-metrics.ts) 区分完整请求计数与已知下界：有完整证据时使用 `requestCount`；证据不足时 `requestCount` 可以为 `null`，`knownRequestCount` 使用已有证据或合法的 `conversation_count`。

缓存命中率为：

```text
缓存读 /（未缓存输入 + 缓存读 + 缓存写）
```

先汇总原始数量，再计算比例。缓存字段未知或分母为零时返回 `null`；未知不能显示成已确认的零命中。合并时保留 `missingReasons`，不要用均值代替总量计算。证据：[本地指标测试](../packages/core/test/local-metrics.test.ts)。

## 费用与价格匹配

价格单位是美元 / 百万 Token。费用算法与统计总量算法分别维护：Codex 和 Every Code 的 reasoning 费用已包含在 output 中，不能再收一次；Cursor 在有效来源金额大于零时优先使用 `reported_cost_usd`，否则依照参考单价估算。`trae-global-api` 同样优先使用来源金额，并保留明确上报的零金额。其他来源及无价格模型的兜底以 [computeRowCost](../packages/core/src/pricing/index.ts) 为准。

来源金额字段不一定直接用于面板费用：例如 KinetAios 保存 `reported_cost_usd`，当前费用函数仍按模型价格计算该来源。QwenWork 根据消息内容估算 Token，也不能当作供应商账单的精确读数。

[价格匹配](../packages/core/src/pricing/matcher.ts)在单层表内按精确名称及其规范化形式、来源别名、全局别名、推理后缀剥离、供应商前缀派生、模糊匹配等顺序查找。覆盖表先于内置表查询；不要把单层的精确优先误写成跨两层全局精确优先。供应商键有多个候选时，优先路径层级少的键，再按字典序稳定选择。

`auto`、`composer` 等名称要按来源解释，不能仅凭宽泛子串猜成另一供应商的模型。更新价格时保留人工条目并核对覆盖表行为，详见 [pricing.test.ts](../packages/core/test/pricing.test.ts)。

CLI / Desktop 启动先加载内置表和有效磁盘覆盖缓存，再并行读取 `https://models.dev/catalog.json` 与 LiteLLM 价格表。models.dev 为主源，LiteLLM 通过 `litellm_provider` 和调用 ID 白名单补充同厂商直连文本模型；不引入 OpenRouter、Azure、Bedrock 等转售/合作渠道价格。只在基础 input/output 一致时补缺缓存字段，不把缺失值补为零。运行时与 `sync:pricing` 共用筛选、转换和差异检查，保留人工补充、别名、请求规则与手工元数据；订阅渠道仅更新目录元数据，不作为零价 API。

默认每 24 小时重验证，Desktop resume 共用过期检查；单句柄合并在途请求，失败至少间隔一小时重试。启动仍最多等待 3 秒，公共源请求共享 30 秒超时，稍后成功仍应用；单源失败保留其已有价格，全部失败保留整个表。停止 runtime 会取消请求及计时器，已停止的旧代不能覆盖新缓存。成功表原子发布到 `pricing-overlay.json`，不修改仓库底表；CLI observer 不建立重复的周期下载，监听 owner 的覆盖文件变化。自定义 Quotern JSON 地址不请求公共源。原失效 raw 地址迁移至默认源；旧默认源的 60 秒废弃值迁移为 24h，其他有效自定义 TTL 保留。`TUD_PRICING_URL` / `PRICING_URL` 或 `config.pricing.url` 继续指定覆盖表，环境变量优先。

`price_metadata` 记录逐 ID 来源、最近确认时间及 `carried` 沿用状态；`_meta.checked_at` 与有界 `sync_report` 记录检查时间、来源失败、变价/冲突等摘要。上游成功返回但删除曾同步的模型时保留旧价并标记；请求失败不等于删除。旧表没有逐项来源时保持未知，不根据整体生成时间补造核实日期。检查记录不是供应商调价时间。只有费率、匹配规则、请求规则、用户价格或算法修订变化才使费用版本失效；单纯时间和目录说明变化不重算历史。

浏览器与 Desktop 价格页经 HTTP / IPC 的 `GET /functions/tud-pricing` 读取 runtime 的生效表与状态，与费用计算共用价格。打开或刷新网页不会直接下载公共价格源；请求尚未结束时每秒重读本地表直至结束，随后在数据更新事件、聚焦/恢复可见和可见页面每分钟重读本地生效表，固定演示不自动刷新。渠道详情保留逐 ID 来源、确认日期与沿用旧价提示，数据说明保留检查摘要；用户单价标记为用户价格，未覆盖项仍继承参考价。无可用 runtime 的独立页面可通过 `VITE_PRICING_URL` 获取公开 Quotern 目录（不携带凭据），否则回退内置表。实际变价后重建聚合费用，展示值是当前计价结果，不是冻结的历史发票。

维护底表使用 `pnpm sync:pricing`，请求自动读取 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（也支持小写形式），不需要额外设置 `NODE_USE_ENV_PROXY`。`_meta.generated_at` 记录本次生成的实际 UTC 时间，页面按本地时区显示；它不是供应商调价时间，也不再固定为当天 UTC 零点。

价格页的「用户价格」单独保存在 `pricing-manual.json`。输入、输出、缓存读写均为 USD / 1M Token，留空继承参考表，0 是明确零价。只按输入的明确 ID、精确匹配或明确别名应用，不把手动条目用于模糊匹配；删除后恢复当时的远端/内置价格。上下文、档位和 TTL 规则仍在基础单价之后应用，来源报告金额保持优先。远端转换读取不含手动层的参考表，避免删除后残留旧价。保存后重建聚合估算；封存与会话缓存包含有效价格版本，其他本机进程观察手动文件变化后刷新。

同步从 models.dev 的 `catalog.json` 同时读取 provider 调用 ID 和标准模型元数据。`model_metadata` 保存 `display_name` / `canonical_model_id`，价格页按调用 ID、展示名与标准模型 ID 搜索，保留不同渠道及 highspeed 等调用变体。经明确名单核实的厂商 Coding / Token / Step Plan 保存在独立的 `subscription_models` 目录，缺少 cost 仍可收录；上游的零值或非零占位费率均不进入 `exact`，不影响按 Token 的费用估算。名单不能仅凭 provider 名称包含 plan 或 cost 为零来扩大。两条历史人工补充的 `moonshotai/kimi-for-coding*` 费率仍供原有费用估算使用，公开目录由当前 Kimi Code 订阅渠道取代。

Dashboard 与 Desktop 共享价格页及目录转换，订阅行显示“订阅制 / 按套餐额度使用”，不显示为免费 API，也不参与 API 单价排序。官方套餐由销售平台归类，套餐内的第三方模型不因此成为模型原厂 API；标准名关联只用于目录展示和搜索，不作为费用匹配 alias。

[每日价格同步](../.github/workflows/sync-pricing.yml)计划于北京时间 09:23 运行，也支持手动触发。任务使用 `pnpm sync:pricing --if-changed`，仅当模型费率或元数据有实际变化时生成新表，由 `github-actions[bot]` 提交并推送默认分支；数据未变时保留原文件和生成时间。该任务需要 `contents: write` 权限，并遵守仓库的分支保护规则。

费用卡的说明按当前日期和 Agent 筛选读取 `/functions/tud-usage-report`，展示来源报告金额、费率估算、默认价格占比、未计价 Token、匹配模型/方式和表来源。价格日期来自表内发布时间元数据，缺少时明确显示未知，不使用进程加载时间。已有费用数值算法保持不变；报表另提供 `costUsd=null` 和 `knownCostUsd` 区分不完整价格与已知小计。

本地费用卡金额与说明共用报表的已计价小计，加载或失败时显示占位，全部未计价时显示“未知”。Agent 筛选后的旧趋势数据按 Token 占比分摊费用，不能作为各模型费率汇总，因此费用卡不再用该比例生成筛选后的金额、迷你趋势和比较徽标；其他趋势图仍沿用原有口径。异步说明绑定筛选条件及概览数据版本，刷新或快速切回旧筛选时不会展示过期报告。

桶的可选 `token_quality` 独立记录 `recorded`（日志字段）、`estimated`（文本估算）、`ledger`（无完整拆分的补差）或 `mixed`。仅在解析器有明确证据的入口标记。缺字段的旧记录在报表中归 `unknown`，能从采集器确定为 Codex 账本补差的归 `ledger`。字段存在但值非法时归 `unknown`，核查报告 `invalid_quality` 并保留可核实的用量。合并不同来源或已知与未知证据时归 `mixed`，不事后猜测明细比例。

价格页默认“最新旗舰”，并保存用户的排序选择。`pricing.json` 的 `model_metadata` 按定价 ID 保存 `release_date`、`release_date_source` 和人工维护的 `featured`；`pnpm sync:pricing` 同步 models.dev 的首次发布日期并保留主推标记。手动校正日期时把 `release_date_source` 改为官方公告链接，同步会保留该日期；新型号替代旧型号时需要撤销旧条目的主推标记，同一个型号只选一个主要版本。主推模型排在前面，各组按发布日期降序，未知或无效日期排在所属组末尾。发布日期与价格表更新时间含义不同，不得相互代替；已发布远端表比内置表旧时，页面保留较新的内置表。

“我的常用”使用固定近 30 天的模型 Token 用量，先按 `{source, model}` 解析到准确定价 ID，再跨 Agent 汇总。身份解析使用精确名称、明确的来源别名及无歧义的规范化，不采用费用估算的模糊匹配或默认价格，保留 fast/flex/batch 和独立快照等计价条目。用量请求独立于价格目录；无可匹配用量或请求失败时，价格仍可查看并暂按最新旗舰排序。Desktop 共享价格页通过显式适配器读取 IPC 用量，不依赖浏览器 HTTP 端口。

## 请求级计价、模型趋势与会话详情

`QueueBucket.pricing_requests` 是可选的本地数值证据，不改变桶的五类 Token 数量、不参与上传。Claude 对同一调用保留完整流式快照和首次桶归属；后续快照按请求哈希替换，单纯补充 TTL/档位也会发出零 Token 更新。Codex 保存日志中的 Standard/Fast/Flex 档位，并在旧游标首次续读时从已消费前缀恢复状态；明确未知值会清除旧档位。累计差分和账本补差不能被伪装成完整单请求输入。

费用计算先从旧桶数量中扣掉有完整证据的请求，再计算这些请求的费用，其余数量沿用原估价。新 Codex 请求的输出与推理已在 parser 拆开，按两者之和计一次输出费用；未带请求证据的旧桶仍保留原有兼容口径。不能据此声称所有历史推理费用已校正。

覆盖表可提供 `request_rules` 数组，每条明确 `model`（准确定价 ID）、`source`、`rates` 与 HTTPS `reference`，可选 `serviceTier`、`minInputTokens`、`effectiveFrom` 和 `effectiveTo`。阈值是整个请求输入严格大于阈值时，对整个请求采用该档费率；只看半小时累计值不会触发。时间为左闭右开，未提供边界的规则由维护者承担适用范围。TTL 费率使用 `cache_write_5m` / `cache_write_1h`，未指定的费率继续取基础表；缺失与明确零费率分别保留。

内置修饰规则最初于 2026-10-18 核对 [Anthropic 定价](https://platform.claude.com/docs/en/about-claude/pricing)与 [OpenAI 定价](https://developers.openai.com/api/docs/pricing)：Claude 官方定价 ID 的 5m/1h 缓存、明确支持型号的 Fast 与 Haiku 5.5 请求长度档，以及 Codex 中 GPT-6 Astra / GPT-6.1 Sol / GPT-6 Luna 的 Fast/Flex，保留从该日 UTC 起应用的下界，不能反向证明历史费率。

2026-11-14 补核上述三个 Codex 官方定价 ID 的 API 长上下文规则：完整单请求输入（未缓存输入 + 缓存读 + 缓存写）严格超过 272,000 时，对整个请求的输入及缓存读写使用 2 倍费率，输出（含推理）使用 1.5 倍费率，Fast/Flex 再分别乘 2 / 0.5。这项新增规则按当前 API 参考价重估已有完整请求证据，不虚构供应商的历史生效日期；原有档位规则的日期下界仍保留。订阅标记不取消 API 等价估价中的加价，实际订阅支付仍以服务商账单为准。没有完整请求输入的累计差额和旧桶不推断长上下文，继续沿用原估价；多个短请求合桶也不触发阈值。其他型号或渠道需明确规则，不能套用相同倍率。

计费时，请求、计量桶和跨日汇总使用未舍入的费用小计，历史封存与当天数据合并后再舍入。总览、来源、模型、项目和每个日、小时分组分别按接口精度保留 8 位美元小数。单个分组显示为零时，合计仍可能大于零，不能用已舍入的分组金额反推总额。来源明确上报的有效费用即便没有对应 Token 也保留。参见[冷查询、封存与重启对照](../packages/core/test/aggregate-cache.test.ts)。

价格指纹同时包含内置请求计价修订号，规则更新后拒绝旧指纹的磁盘费用封存并按数值事实重算，不要求重采原日志。手动基础单价继续接受相应修饰；显式 `request_rules` 沿用“档位优先、同档位高阈值优先、同条件后提供者优先”的逐字段覆盖顺序。表生成时间和规则核实时间仍不是供应商调价时间，`requestPricing` 另报告请求覆盖、沿用旧口径的 Token、档位与规则出处。证据：[Codex 长上下文回归](../packages/core/test/codex-long-context-pricing.test.ts)。

LiteLLM 明确发布的 GPT/Claude 长上下文、priority/flex、Anthropic fast 与 5m/1h 缓存价格转换为带 `origin=litellm` 的自动请求规则。转换为 USD/1M，并保留逐字段的已发布倍率，使用户基础价继续接受相同关系；明确手工规则仍按绝对报价覆盖相同条件。不同渠道或基础价冲突时不引入该模型的二级规则。未发布的服务档位/上下文组合不通过两个独立倍率拼出报价，对应分项保持未计价；已有明确规则可补齐。规则只用于完整请求事实，不能用整桶 Token 推断长度。

明确维护的条件同时拥有其生效日期边界，自动规则不能在该边界外替补同一条件；当前基础价缺失的字段也不能被自动规则的旧绝对报价填回。`automatic_rule_sources` 声明覆盖表拥有完整的自动规则集合，使新集合能替代内置同源规则；源失败仍保留上一有效集合。明确未计价的 TTL 组合不回退普通缓存写单价。再次同步时按 `supplemental_fields` 更新 LiteLLM 所属缓存字段，主源新发布的明确值优先，失败不丢失补缺归属。

会话缓存 Schema 10 在原独立观察上增加可选 `tokenParts`、`pricingFact` 与请求证据。已有日志会重扫补齐，已删除日志的旧总量继续可读，但拆分未知。带新事实的估价在读取时按当前规则重算，来源报告金额保持原记录。模型表逐调用归属，同一窗口的会话来源累计金额不按模型比例分配；模型表可能是调用估价而会话总额来自来源，界面明确说明。任务时长在分会话前按真实 turn UUID 及父子关系确定归属，避免 fork 重复计时。确定的 Codex 重复累计通知不污染已知请求数。

分项费用的可选 `conditions` 来自实际计算时每个费率字段的最终生效规则，包含 Fast/Flex、完整请求输入的严格下界及可确认的上界；未知请求长度不补造上下文档位。相同类别和单价但条件不同的分项，在 Core 会话聚合与前端关联聚合中均分开保留。旧 runtime 缺少条件时保持未记录，来源金额及分项未知语义不变。前端将四类项目汇总展示，单价入口按需显示完整档位及缓存 TTL；费率与金额均由原算式提供，不以展示值反算费用。此信息在读取数值事实时生成，不改变原日志采集或持久缓存版本。

`GET /functions/tud-usage-trend` 支持 `granularity=hourly|daily|weekly|monthly`、`days` 或成对 `fromDate/toDate`，以及 `sources/model/project`。沿用报告的参数、采集下限和时区，图表范围最多 367 个自然日；小时 key 包含日期，今天补零截止当前小时。每个时间点直接按桶计算模型费用，不按 Token 占比分摊；周一开周，首末周/月只含选定日期。`costUsd=null` 保留未知价格，图表显示 `knownCostUsd` 并提示部分未计价。粒度仅影响图表，不修改日期、来源、概览或分享筛选。

Dashboard 与 Desktop 主页面的两张趋势图共用日期标签、粒度和一次趋势请求。自动粒度为单日按小时、2–90 日按日、更长范围按周；小时选项限 7 日以内，周/月选项要求范围超过 7 日且跨越至少两个对应日历桶。切换范围后，失效的手动粒度恢复为自动。单日标签只显示一次日期，今天附“今天”；单日小时轴省略重复日期。显示粒度规则见 [usage-trend-controls.ts](../packages/dashboard/src/lib/usage-trend-controls.ts)。

## 性能样本与额度采样

独立性能页复用 [performance-analysis.ts](../packages/core/src/performance-analysis.ts)，首字时间分位数直接来自有效原始样本，不从会话均值推导。输出速度沿用至少 200 输出 Token、1 秒至 1 小时的有效采样范围，以总输出除以总采样耗时加权；两种指标分别计数，不强行配对，也不推导完整请求成功率。已确认的 fork 祖系重复证据只计一次，父记录缺失时也保留此去重边界。

额度采样跨时段保存，用于趋势、节奏和耗尽预测；账号身份、窗口和重置证据限制可使用的样本范围。采样文件及保留策略见[额度管理](quota-management.md#数据刷新与故障)。

## 日历、封存与配置写入

队列时间使用 UTC，面板日期分组使用 [timezone.ts](../packages/core/src/timezone.ts) 的本地日历规则。今天实时计算，过去日期读取封存缓存。启动时补齐有记录但未封存的日期；跨午夜或休眠多日后，即使同步没有写出新桶，也要触发日历封存检查。历史桶变化时重封受影响日期。

证据：[AggregateCache](../packages/core/src/aggregate-cache.ts)、[缓存测试](../packages/core/test/aggregate-cache.test.ts)、[createApplyAfterSync](../packages/core/src/server/state.ts)。

配置初始化、保存和运行时完成时间都经过 [config.ts](../packages/core/src/config.ts) 的跨进程锁。后台任务完成时先读最新配置，只更新自己的 `lastSyncAt`；设置保存也保留较新的运行时时间。临时文件与 rename 负责完整写入，Windows 的占用错误有重试，不能直接对 `config.json` 并发覆盖写入。

证据：[配置并发测试](../packages/core/test/config-concurrency.test.ts)。其中并发读取压力用例在 Windows 跳过，不能把其他平台的通过结果当作该分支的实机验证。

## 成就与个人足迹

成就使用完整的已采集队列与会话历史，独立于面板筛选和内存统计下限；跨进程状态保存、系列阈值、项目覆盖、费用与会话跨度口径、分享隐私见[成就说明](./achievements.md)。规则测试覆盖日历边界与历史回补，存储测试覆盖多进程领取、永久保存和损坏文件处理。

项目成就优先使用仓库根，关联 worktree 与子目录合并，独立同名仓库保持分离；无明确项目配置的目录需手动确认。同日跨 Agent 或手动合并的项目按日期集合去重。Schema 6 回补项目根与旧身份别名，原始收藏保留，手动合并、命名和忽略为可撤回的独立设置。主页的系列数、对象数与实际徽章数分别统计。

## 会话诊断与导出

数值证据缓存版本为 13。fork 与 subagent 分开统计；`own` 是可加总口径，`combined` 不重复汇总。缺少费用时保留 `null` 和已知小计；排除 DSH 继承 seed。Droid 与 Grok 的累计快照保留原始计量点，并按会话差分。

Codex 会话观察将 `token_usage_record.response_id` 与 `compacted.compaction_response_id` 配对，补齐独立压缩请求。状态仅保存响应哈希及数值投影，保留请求原有时间、模型、档位和匿名归属，不改变普通累计基线或任务计时。最近响应已由普通请求明细或明确的线程累计快照覆盖时不重复计量；覆盖判定在日期筛选前完成，也适用于分次采集后到达的普通通知。升级会重读仍存在的日志，原日志已删除的旧会话数值继续保留。证据：[会话压缩回归](../packages/core/test/session-codex-compaction.test.ts)。

Droid/Grok 对新出现的较小累计值保留此前高水位，避免旧副本和压缩后读数重复收费。缺少前次 Token 细项时，后续差额的费用保持未知。Grok 仅有总 Token 时沿用采集器的输入 80%／输出 20% 估价假设，并在会话定价解释中明确披露；请求数和真实输入输出拆分仍为未知。

性能指标根据日志样本推算请求吞吐，TTFT 仅采用原生字段。效率信号不代表任务成功，未知值不等于 0。

上下文审计只对发现的文件估算体积；实际加载 Token 数和 MCP schema 未知，且不返回正文或配置。

项目目录只在打开本地详情时从原始会话日志按需读取，不持久化完整 cwd，不进入 CSV/CLI 批量报告。项目显示名仍按既有归属规则保留。

## 开发任务

「开发任务」先按总览传入的日期、时刻和来源取出范围内的会话，再按 [task-analysis.ts](../packages/core/src/task-analysis.ts) 归组。每个会话只计自身用量。明确的子代理关系、跨工具命令中的目标会话或配对结果中的确切目标可自动关联。相似项目、时间接近、分支、循环和归属冲突均不足以自动归组。项目筛选和搜索命中任意成员时显示本组在范围内的全部成员。

可跨页勾选至多四项对比，合并时最多含一个已有手动任务和 256 个会话。保存后以手动成员为准。编辑时保留范围外的成员，统计只计算当前范围。解除手动归组会清除整组手填记录，原会话继续按自动规则归类。会话引用由来源和会话 ID 生成。手填验收、返工与测试结论只保存在本机，命令结果与手填结论分别展示。

首末活动的跨度包含等待，累计执行时长使用原会话计时口径，并行执行可相加。重试沿用相邻相同用户请求信号，编辑次数、压缩和错误按过程事件去重。无完整过程记录时不把未知写成零。费用有缺口时保留已知小计，估价包含按生效模型价格计算的部分。

采集器只识别独立测试命令、Git 提交命令以及同一会话内调用 ID 配对的结果。测试需明确退出状态，Git 需可识别的提交号。复合命令和缺少结果的调用不推断成功。首次同步时对含命令事件且仍可读的旧 Codex、Claude 日志重读一次，离线归档保留已有投影。新增字段仅存命令类别、提交号和退出码，原始参数及输出不写入任务记录。
