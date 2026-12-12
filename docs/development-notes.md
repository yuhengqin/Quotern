# 开发协作注意事项

协作修改前先确认模块范围和运行入口，提交时让文档、代码及验证结果对应同一份实现。架构见 [architecture-notes.md](./architecture-notes.md)，统计规则见 [data-notes.md](./data-notes.md)，运行恢复见 [runtime-notes.md](./runtime-notes.md)。

## 环境与启动

并行 worktree、分支及开发服务归属遵守 [worktree 开发规范](./worktree-development.md)。开发用 `pnpm dev:*` 的私有运行目录与端口；不要停止其他会话的服务来腾端口。实际地址及归属记录由启动输出和 `pnpm dev:status` 提供。

发布产物声明 Node.js >= 20；仓库开发和测试使用 Node.js 22.13+，以满足 `node:sqlite` 和 TypeScript 测试运行需求。包管理器版本由根 [package.json](../package.json) 的 `packageManager` 指定，当前为 pnpm 11.1.2。依赖版本以 lockfile 为准。

```bash
pnpm install --frozen-lockfile
pnpm dev:cli
# 实际 API / Vite 地址见启动输出；默认端口占用时选择空闲端口
```

桌面开发使用 `pnpm dev:desktop`。CLI 托管构建产物时使用 `pnpm start:cli`，该命令先构建 Core / Dashboard / CLI，再启动服务；它不提供浏览器页面 HMR。Desktop 使用 Tauri 2 和内置 Node，源码构建需要 Rust 和目标平台的 Tauri 构建依赖。

## 修改范围

1. 修改 `packages/dashboard/src` 的共享 UI 或数据层时，检查 `apps/desktop/src/renderer` 的同名副本；需要同步时在同一变更中处理。
   UI 组件选择、复用边界、筛选菜单及界面验收遵守 [UI 组件与交互规范](./ui-guidelines.md)。
2. Core 类型或计算规则变更需要核对 CLI 和 Desktop 消费方。浏览器共享模块必须保持 browser-safe，不能引入 Node 文件系统依赖。
3. 新增数据源时同时检查 parser、来源规范化、sync 调度、状态展示、图标映射与相应测试，不直接复用其他来源的累计量假设。
4. 新测试使用临时目录、虚构凭据、受控环境变量和模拟网络；避免扫描开发者真实主目录、读取实际账号或影响已运行服务。

开发时使用 [Contributing Guide](../CONTRIBUTING.md) 的分支、提交及 PR 规范。浏览器面板假数据需要通过 `VITE_ENABLE_MOCK_DATA=true` 显式开启；不要把本地环境文件或测试账户状态打入分发产物。

## 构建与验证

与 [CI](../.github/workflows/ci.yml) 对齐的检查为：

```bash
pnpm build
pnpm --filter quotern-desktop typecheck
pnpm -r --if-present test
```

根命令 `pnpm test` 包含发布、开发运行时等检查、构建及各包测试。Desktop 构建不能代替单独的 `typecheck`；CI 还运行 Tauri 的 Cargo 测试，使用 Node 22，并在 Ubuntu、macOS、Windows 上分别运行。

只验证相关包时，先构建依赖；例如：

```bash
pnpm --filter quotern-core build
pnpm --filter quotern-core test
pnpm --filter quotern-desktop test
```

测试报告要区分自动化断言、当前机器检查和平台实机结果。某平台跳过的测试不能写成已通过；桌面单元测试也不能代替签名安装包、更新安装或原生窗口验收。

## 采集器兼容回放

在仓库根运行 `corepack pnpm test:replay`，只执行[回放目录](../packages/core/test/fixtures/replay-catalog.ts)登记的采集用例。常规 Core 测试和 CI 也会检查这些用例的实际通过记录。新增来源时，必须在 `SYNC_SOURCE_IDS` 对应的目录项登记至少一个解析或同步用例。每个用例用测试文件名和完整标题定位，跳过、待办和重命名未同步都会导致检查失败。定位单个用例时，可在 `packages/core` 中直接用 `node --test` 运行已编译的对应测试。

记录已验证的文件结构或字段组合。没有上游版本证据时不推定版本号。JSONL、CSV、SQLite、压缩记录和接口快照用合成数据或脱敏样本复现，保留计量与去重所需字段，不放入真实账号、凭据、对话和工作路径。数据库等二进制样本由用例临时生成。[流式日志样本](../packages/core/test/fixtures/usage-replay/)经真实同步入口逐行分段写入，每次重新读取磁盘游标，和一次读完的结果对照。新增格式时同时核对五项 Token、时间归属、身份依据、费用和重复读取，不能只判断文件可读。

### 历史版本与证据范围

[历史数值回放](../packages/core/test/versioned-replay.test.ts)使用合成标识、时间和用量，核对半小时、五项分量、匿名状态、上报费用和重复读取。下表只说明字段的出处，不代表运行过对应版本的上游客户端。

| 来源 | 可复核的历史定义 | 本轮验证范围 |
| --- | --- | --- |
| Codex | [rust-v0.50.0 的协议定义](https://github.com/openai/codex/blob/b4123b7b1db22a3c0a8b133a23c7b30a477d7b65/codex-rs/protocol/src/protocol.rs#L573-L653)以及同文件的 RolloutLine | `token_count` 的累计、单次、缓存和推理字段。上下文只保留测试所需的模型 |
| Gemini CLI | [v0.15.0 的会话记录](https://github.com/google-gemini/gemini-cli/blob/90adfb9a5ab1190c663ceac6c2c2119562247e0c/packages/core/src/services/chatRecordingService.ts#L25-L89) | 旧版 JSON 的 `messages[].tokens`、工具和思考用量。单消息、无缓存，不外推多轮累计口径 |
| Claude | [@anthropic-ai/sdk 0.54.0 发布包](https://registry.npmjs.org/@anthropic-ai/sdk/-/sdk-0.54.0.tgz)内 `src/resources/messages/messages.ts` 的 Usage 类型 | 输入、输出、读缓存和写缓存。外层 Claude Code 日志为合成结构，该样本的 CLI 版本未知 |
| Cursor、Trae、ZCode | Quotern [v1.1.3 解析器](https://github.com/yuhengqin/Quotern/tree/bc9ebd6f89c40006eff792eed551a6afb5ea151f/packages/core/src/parsers) | CSV、按会话聚合的 API 和 SQLite message 表。能确认的是采集器版本，三家客户端版本均未知 |

六组样本已分别通过 [quotern-core 0.2.2](https://registry.npmjs.org/quotern-core/-/quotern-core-0.2.2.tgz) 与当前采集器。复核旧包时先对照 npm 的 `dist.integrity` 核验 SHA-512。此次旧包为 `sha512-xaq0sVjY4qntz/YBFvAO7y8Bgv9Y69HiaQC146NrXYcjk5PRT57hJXya43UDT+0fS/tIRpKToEzWmxcbD2uCwA==`。将已编译的测试和 platform-fixtures 放到隔离目录，仅把测试中的 parser 导入改指该包的 `dist/parsers`，用 Node 测试入口执行。常规 `test:replay` 只运行当前采集器，离线执行，不下载或运行旧包。上游版本变更、网页文案匹配和历史字段回放分别核对，均不自动更新 `scripts/upstream-contracts.json` 的验证版本。

## 源码组合与配置

保留可构建的依赖闭包：CLI 构建要用 Dashboard dist，Dashboard 和 Desktop 都依赖 Core；同时需要根 workspace、TypeScript 配置、lockfile、脚本及实际引用的资源文件。精简源码后从干净目录重新安装并构建所保留入口，避免本机旧 dist 掩盖缺文件。

分发配置需要明确归属：

| 配置 | 核对入口 |
| --- | --- |
| 包名、npm 发布范围、repository / homepage | 根和各包 `package.json` |
| 应用标识、产品名称与打包配置 | `apps/desktop/src-tauri/tauri.conf.json` |
| 签名、更新与发布目标 | `apps/desktop/src-tauri/src/updates.rs`、`.github/workflows/release-desktop.yml`、[RELEASE.md](../RELEASE.md) |
| 网页下载地址 | `packages/dashboard/src/lib/downloads.ts` |
| 价格覆盖表默认地址 | `packages/core/src/pricing/baked-defaults.ts` |
| 静态资源路径 | `packages/dashboard/vite.config.ts`、环境变量示例 |

只记录所需环境变量和配置方式，实际凭据、签名证书、账号文件和运行日志由各自环境提供。源码分发保留 [LICENSE](../LICENSE) 与依赖、素材的来源说明。发布是独立操作，具体步骤见 [RELEASE.md](../RELEASE.md)。

## 文档与变更记录

维护注意事项描述当前规则，changelog 按版本记录已核实的变更；两者不能互相替代。核对一条发布描述时，同时检查关联提交的 diff、该版本 tag 中的实现，以及当前代码和测试，避免仅依据提交标题断言某项能力已经发布。

编写说明时包含适用条件、输入或故障场景、必须保持的结果、源码符号和测试入口。例如“扩大采集窗后同一记录只计一次”，应同时指向 `parsedFullRescan` 和范围扩展测试，而不只写“修复统计问题”。

当前源码的改动先写入 changeset；只有生成并核实版本后才进入相应版本的 changelog。纯文档改动无需新建发版 changeset。源码链接及测试名随重命名同步更新，数字、平台范围和运行命令每次变更都要重新核对。

## Quotern 命名与升级兼容

产品名称为 `Quotern`，CLI 命令及 npm 包名为 `quotern`。内部包使用无 scope 的 `quotern-core`、`quotern-dashboard` 和 `quotern-desktop`；根私有 workspace 为 `quotern-workspace`。构建、CI、Changesets 和源码 import 应使用这些名称。

新后台服务使用 macOS `dev.quotern.cli`、Windows `quotern` 计划任务和 Linux `quotern.service`。注册或停止时一并清理旧名称的自启项；Desktop 接管时也会清理新旧 macOS / Windows CLI 自启项。桌面 `appId` 为 `dev.quotern.desktop`，Windows NSIS GUID 保持原安装身份，便于升级。

统计仍保存在 `~/.quotern/`。设备身份路径的回退规则见[架构注意事项](./architecture-notes.md)。桌面配置目录在首选目录没有已有偏好而另一名称的目录存在偏好时回退到后者；旧标识也保留用于升级兼容及历史发布记录。浏览器存储和其他旧数据的迁移须分别核验。

源码、下载与发布目标统一为 `yuhengqin/Quotern`。Tauri 更新器读取 GitHub Release 中对应平台和架构的更新 JSON，私有仓库凭据由客户端环境提供；签名、兼容旧版的清单及平台验收见 [Desktop 统一构建与验收](../RELEASE.md#desktop-统一构建与验收)。

## 界面与文档用词

分享用量报告的内置背景与自定义图片使用同一内容布局，背景来源与内容配色分别传给预览和导出。自定义背景在本地选择 PNG / JPEG / WebP（原图不超过 20 MB、4000 万像素），按 2:3 裁剪并压缩为 1440 × 2160 JPEG（每张不超过 2 MB）；仅保存裁剪结果，不保留原文件路径或原图。

内置背景、自定义缩略图与「＋ 上传图片」统一放在背景选择栏。删除入口只显示在当前自定义背景的大预览右上角，桌面鼠标悬停或键盘聚焦时显示，触屏始终可见；确认删除后才更新图库。该入口位于预览内容之外，不进入下载或复制的图片。

图库最多三张。第四张完成裁剪后须明确选择替换对象，默认建议最久未使用的一张；新增、替换和删除都在持久化成功后更新图库。每次打开分享默认使用最新保存的自定义背景，手动选择旧图只更新使用时间。

背景图库由 Core 保存在 `dataDir/share-backgrounds/`（默认 `~/.quotern/share-backgrounds/`）：`index.json` 保存元数据及迁移收据，图片按内容哈希保存为独立二进制文件。浏览器走 HTTP，Desktop 走通用 local-api IPC，访问同一数据目录的所有端共享素材；当前选择属于各自分享会话。读写均使用独立跨进程文件锁，CLI observer 和 Desktop 并行使用时不会覆盖彼此的修改。打开分享或窗口重新获得焦点时自动读取最新图库，裁剪和上传期间暂停自动刷新；仅在读取失败或迁移未完成时显示对应重试入口。

首次在原浏览器、原地址打开分享时，会读取旧 IndexedDB `quotern-share-backgrounds`；Desktop 读取旧 userData 的 `share-backgrounds.json`。有空位时自动导入，按图片内容去重并保留时间，满额的图片显示待迁移提示，用户删除不需要的共享背景后可「重试迁移」。旧 IndexedDB / JSON 始终保留为备份；Core 记录已迁移图片的内容收据，重试或删除已导入图片后重新打开，不会重复导入或复活。旧源读取失败不影响已有共享图库。不同浏览器及不同 origin 的旧数据只能由对应浏览器和地址读取，需分别打开一次。备份新图库时复制整个 `share-backgrounds/`，不要只复制索引。

产品定位和介绍统一使用「Coding Agent」；界面标题、筛选、图表、分享和诊断中的简短称呼使用「Agent」，表示 Codex、Claude 等产品系列的用量来源类型，包含 CLI、IDE、Desktop 等形态，计数不代表运行中的 Agent 实例数。

订阅功能按语义使用「订阅来源」（服务或读取来源）、「订阅额度卡片」（展示）和「订阅卡片开关」（显示配置）。「平台」用于 Windows、macOS 等操作系统；「工具调用」、工具栏、迁移工具和开发工具链按原义表述。历史发布记录及参考项目介绍保留原文。技术描述中的 `Tool` / `Platform` 符号、`source`、IPC channel、接口字段和存储键按实际代码名称引用。
