# quotern-desktop

## 1.1.3

### Patch Changes

- 6accb7d: 首次导入跨多天的大量历史会话时，用量汇总更快，后台刷新期间仍可查看已有统计。
- 18ed5cd: macOS 未安装 Git 时，采集会话和预览会话交接仍可正常使用，系统不会再提示安装开发工具。
- 416a65f: 在 macOS 上关闭主窗口后，从 Finder 或程序坞再次打开 Quotern 会恢复用量面板。
- 36968b7: macOS 安装包现在正确标明需要 macOS 13.5 或更高版本，较旧系统会在打开应用时提示版本要求。
- 1be3e80: 会话搜索会等中文输入完成后再筛选。定价页会记住显示币种，在手动价格编辑器中切换模型会保留当前草稿，恢复默认价后也可以撤销。
- 更新依赖至 quotern-core 0.2.2。

## 1.1.2

### Patch Changes

- 44290f7: 修复安装包在无人值守构建环境中提前退出的问题。
- 6b92bd7: 修复 macOS 安装包中图像解码组件缺少签名的问题。

## 1.1.1

### Patch Changes

- 0d86307: 修复刷新或切换日期范围后，图表仍显示旧的每日用量、项目或费用的问题。
- 05c21be: Cursor 切换账户期间，Quotern 会跳过旧登录返回的用量，并在后续同步中读取当前账户。
- aaca294: 切换日期时保留已选 Agent，读取失败可直接重试。读数和分享卡片即时更新，刷新期间可以继续操作。关闭设置后仍可回来查看备份恢复结果。
- 9aef713: 切换额度面板快捷键时，保存成功后只有新组合键可以打开面板。若系统未能确认释放旧键，设置页会提示如何让其他应用使用它。保存失败时继续使用原设置。
- 8121d00: Windows 安装版可从 Electron 就地升级为 Tauri，保留原安装目录、登录启动设置和本地数据。Tauri 安装版通过签名校验后安装后续更新。修复大备份、旧设置文件损坏时启动、Cursor 用量采集、Codex 额度历史归属以及桌面端账号操作的迁移问题。

  桌面端锁屏时暂停自动切号和额度窗口启动。退出应用或安装更新会等待已开始的备份恢复写完。

- Updated dependencies [7c52e1e]
- Updated dependencies [05c21be]
- Updated dependencies [9039f9f]
  - quotern-core@0.2.1
  - quotern-i18n@0.2.1

按版本记录与当前维护范围相关的变更；现行使用方式和限制见[本包 README](./README.md)。

## 1.1.0

### 新增与改进

- 外观设置新增 16 套样式和可选装饰动画。主窗口与托盘同步所选样式、主题模式和强调色。
- 托盘提供紧凑额度摘要和可录制的全局快捷键。额度与厂商服务状态提醒可批量显示和关闭，支持定位到对应窗口或服务；Windows 通知支持查看详情和暂缓。
- 主窗口额度卡可调整顺序，选择重点窗口，切换倒计时与日期，并查看耗尽预测、Codex 重置卡到期时间和所关注的服务。订阅设置支持按已验证账号配置提醒。
- 支持 Gemini CLI 额度和 Muse Code 用量及额度。可用已监控的 Claude Code / Codex 配置打开终端，为后续启动设置默认账号，并按需启用经过身份与额度核验的 Claude 自动换号。Claude Extra Usage 与 Anthropic Console 账单可分别连接。
- 会话列表支持分页、关联层级、任务时长排序和 CSV 导出。详情汇总模型用量与分档费率，可打开项目目录、复制命令或从受支持的本机 CLI 恢复会话，包括 Antigravity CLI。
- 新增性能分析，按 Agent、模型和项目查看首字时间及估算输出速度，可从样本回到对应会话。桌面热力图支持按 Agent 查看。
- 价格页可筛选会话使用的型号、设置自定义参考价和更新历史估算。内置价格运行时从 models.dev 与 LiteLLM 同厂商直连数据更新，可查看来源、核实时间和沿用状态。
- 新增可校验的本地备份与恢复。Codex 重置次数可以查看到期明细，受支持的旧 Claude Code 日志可在预览后补录用量。
- Windows 两类桌宠使用一致的原生右键操作，可切换角色、调整大小、隐藏和恢复。大肥鱼提供更大的尺寸选项。

### 修复

- 会话和性能查询移入独立进程，重用有效历史结果，减少大范围查询对窗口的影响。Windows 运行时归属检查改为异步执行。
- 修复 Windows 桌宠置顶恢复、通知名称与图标、会话路径复制及会话恢复时环境变量继承的问题。
- 补齐 Windows 便携包的桌宠动画资源，设置中可正常播放大肥鱼预览。
- 修复配置目录使用系统路径别名时无法显示启动默认账号或自动换号的问题。
- 修复会话搜索光标跳转和中文输入法组字期间误查，保留筛选、父子会话导航及页码。
- 补齐 Codex 独立上下文压缩用量及已发布的长上下文分档价格，保留低于一美分的非零费用。

### 依赖

- `quotern-core@0.2.0`
- `quotern-i18n@0.2.0`

## 1.0.0

### 发布与安装

- Windows x64 与 ARM64 均提供独立安装版和便携版，文件名包含系统、架构与版本。
- Windows 安装向导支持选择安装目录、当前用户或所有用户，默认创建桌面图标并在安装结束后打开应用；安装器支持中文、英语、日语和韩语。
- macOS Apple Silicon 与 Intel 分别提供 DMG 和 ZIP，默认采用 ad-hoc 签名、跳过公证并使用手动更新；保留 Developer ID 正式签名和公证模式。
- 统一验证各平台的产物、架构、版本、更新清单和文件哈希，并验证不含 `.git` 的源码归档能够独立安装依赖与构建。

## 0.1.13

### Patch Changes

- 主面板和托盘新增 Copilot 套餐剩余额度、内联建议与重置时间，按本机登录账号匹配，避免多账号混用。
- 新增 MiniMax Code、WPS 灵犀（WPS Comate）用量采集；MiniMax 额度卡支持新版桌面客户端 / mcode CLI。
- 修复 ZCode 额度卡在智谱账号下不显示，并区分国内 / 国际账号；Codex 额度失败时显示原因和重试，未使用 ChatGPT 订阅时隐藏卡片。
- 修复静默启动后再打开不显示窗口，以及原生崩溃后进程卡死无法重新打开。
- 修复 Windows 便携版自动更新后变成普通安装版：便携版只提示新版本，引导到发行版页面手动下载。
- 修复 OpenCode 2.0 新用量、CodeBuddy 整轮 token，以及休眠后缺失日期不显示。
- WorkBuddy 改用官方品牌图标。
- Updated dependencies
  - quotern-core@0.1.13

## 0.1.12

### Patch Changes

- 概览卡下方展示本机订阅额度卡片，可在设置中选择显示哪些渠道（默认开启；为空的渠道仍自动隐藏）；套餐档位与重置/到期时间展示更清晰。
- 概览卡副文案展示请求数与缓存命中率。
- 修复 Desktop 同步 DSH 时 worker 100% CPU 卡死；同步 worker 内置 5 分钟硬看门狗，卡死后自动重启。
- 支持 CodeBuddy 扩展与新版 Cline SDK 用量；修复新版 ZCode 不记 token、以及 zcode 总 Token 少算 reasoning。
- 修复 Hermes 用量日期、JSONL 半截行丢失，以及 Codex 账本补齐迁库后被删历史文件的用量。
- 修复 Windows 上 Claude Code `notify.cmd: command not found`。
- Updated dependencies
  - quotern-core@0.1.12

## 0.1.11

### Patch Changes

- macOS 菜单栏托盘默认同时显示今日 Token 和金额，随数据同步更新；可在「应用设置」中选择仅 Token、仅金额或两者，也可关闭显示。
- 新增 AutoClaw 用量采集与项目归属；修复 WorkBuddy 项目归属，并对仍有旧 unknown 项目记录的数据执行一次重扫。
- AutoClaw 在「工具与模型用量」等统计图标处改用官方品牌图标。
- 修复 Cursor App 与 Cursor CLI 登录了不同账号时，本地用量和额度卡停止更新的问题。
- 修复设置面板「关于」等标签页内容被裁切、无法滚动到底的问题。
- 修复对本机已安装或应用内附带的 Codex、Claude、Grok CLI 订阅额度采集不完整的问题。
- Updated dependencies
  - quotern-core@0.1.11

## 0.1.10

### Patch Changes

- 新增 Command Code、QwenWork 用量采集与面板展示。
- macOS 托盘增加本机订阅/额度卡片：Codex、DeepSeek 余额、MiniMax Code、OpenCode Go、TRAE；WorkBuddy 卡片在官方额度接口确认前不会向外发送凭据。ZCode 可从 OpenCode `auth.json` 读取备用凭据。
- 统一托盘与主面板的卡片汇总、工具筛选和趋势比较口径。
- 修复 Token 趋势「详细」视图缓存过大时把输入画成 0；修复未勾选复选框在深色模式几乎不可见，以及白底徽章上 DeepSeek Harness 图标变空白。
- Updated dependencies
  - quotern-core@0.1.10

## 0.1.9

### Patch Changes

- 发现新版本后自动下载并尝试重启安装，不再弹窗确认，也不再提供跳过版本；重启失败或超时后恢复本地服务，可在工具栏或设置中一键「更新并重启」。
- 主题切换收敛为单个按钮，在「跟随系统 → 亮色 → 暗色」间循环；支持跟随系统并实时响应外观变化，手动选择的亮/暗主题会持久化。
- 新增 GPT-6 Astra 的官方 Token 定价，并补上缓存读取与缓存写入单价；命中缓存的输入 Token 不再按 0 计费。
- 修复后台同步完成时覆盖较新配置的问题，并避免保存配置时回退最近同步时间。
- 修复把面板时间范围从 7 天扩大到 30 / 90 天后 Token、费用和会话数被重复计算的问题；Desktop 同步进程也会在主进程清空 cursor 后丢弃自己的缓存。
- 修复 macOS 托盘弹窗在后台空同步后仍显示过期「最近同步」时间的问题。
- 修复 macOS 托盘用量弹窗：小时趋势最左侧横坐标被裁切；30 / 90 天范围下每日趋势横坐标被裁切或互相重叠。
- 修复同步和更新提示的关闭按钮被窗口拖拽区域遮挡、无法手动关闭的问题。
- Updated dependencies
  - quotern-core@0.1.9

## 0.1.8

### Patch Changes

- 新增 DeepSeek Harness（dsh）用量采集：读取本地 `~/.dsh` 会话，按消息增量统计 token、模型与项目。
- 修复自动更新：下载时在面板显示进度；安装后未能自动重启时恢复本地服务，并提供「重启并更新」按钮手动重试。
- 定价表补充 Claude Fable 5.1 与 Gemini 3.8 Flash，费用统计按最新价格计算。
- 修复项目分布把工作目录编码路径（如 `%2FUsers%2F...`）直接当标题展示的问题。
- Updated dependencies
  - quotern-core@0.1.8

## 0.1.7

### Patch Changes

- 修复 Desktop、CLI 与 Web 面板每日趋势费用刻度被裁切，较大金额现在可完整显示。
- 降低桌面端后台同步时的主进程卡顿：解析改到独立进程，空轮询不再全量扫描，定价改为启动时拉取一次。
- 新增开机静默启动：开机自启时仅显示托盘、不弹主窗口。
- 托盘驻留时隐藏即销毁主窗口，按需重建，降低内存占用。
- 统一 Desktop 与 Web 的设置弹窗样式。
- 手动同步后弹出成功或失败 Toast。
- Updated dependencies
  - quotern-core@0.1.7

## 0.1.6

### Patch Changes

- 用量页时间范围刷新后仍保留上次选择。
- 筛选栏补充 GitHub 仓库入口。
- 同步 core 的定价表增量更新与模型匹配增强。
- Updated dependencies
  - quotern-core@0.1.6

## 0.1.5

### Patch Changes

- 启动即独占 runtime：停掉 CLI（含自启）并强制抢占 `tud.pid`。
- 心跳 watchdog 监控 runtime；丢失 ownership 或 runtime 掉线时自动 recover。
- `config.json` 损坏可自动恢复；IPC / Dashboard 对 `LOCAL_RUNTIME_NOT_READY` 重试并提示「本地服务正在恢复」。
- Updated dependencies
  - quotern-core@0.1.5

## 0.1.4

### Patch Changes

- Codex / Every Code 将 unknown 模型用量并入同期主导已知模型；聚合费用按 8 位小数累加，避免分桶先四舍五入到分。
- 定价覆盖层落盘缓存，启动复用上次成功拉取的表，刷新后重建聚合缓存。
- 自动更新禁止降级；看板刷新 overlay 不再给卡片染色。
- Updated dependencies
  - quotern-core@0.1.4

## 0.1.3

### Patch Changes

- Updated dependencies
  - quotern-core@0.1.3

## 0.1.2

### Patch Changes

- 本地采集窗口扩到 90 天。
- Updated dependencies
  - quotern-core@0.1.2

## 0.1.1

### Patch Changes

- 修复刷新及一批 beta 阶段积累的问题，提升桌面端稳定性。
- 升级内部依赖至 `quotern-core@0.1.1`，整理后发布 `0.1.1` 正式版。

## 0.1.1-beta.13

### Patch Changes

- Updated dependencies
  - quotern-core@0.1.1-beta.9

## 0.1.1-beta.11

### Patch Changes

- fix: allow the macOS updater to close windows and relaunch after installation
- fix: restore the local runtime and close-to-tray behavior if installation fails

## 0.1.1-beta.10

### Minor Changes

- feat: automatically restart and install downloaded updates
- feat: show a one-time success toast after an update completes

## 0.1.1-beta.9

### Minor Changes

- feat: show downloaded auto updates in an actionable toast and check for updates on startup
- chore: upgrade HeroUI to 3.2.4

## 0.1.1-beta.8

### Patch Changes

- test: publish a signed macOS update to verify the in-app auto-update flow

## 0.1.1-beta.7

### Minor Changes

- feat: add signed GitHub Releases auto-update flow for macOS and Windows

## 0.1.1-beta.6

### Patch Changes

- fix: some bugs
- Updated dependencies
  - quotern-core@0.1.1-beta.8

## 0.1.1-beta.5

### Patch Changes

- fix: some bugs
- Updated dependencies
  - quotern-core@0.1.1-beta.7

## 0.1.1-beta.4

### Patch Changes

- fix: reefresh
- Updated dependencies
  - quotern-core@0.1.1-beta.6

## 0.1.1-beta.3

### Patch Changes

- Updated dependencies
  - quotern-core@0.1.1-beta.5

## 0.1.1-beta.2

### Patch Changes

- chore: update
- Updated dependencies
  - quotern-core@0.1.1-beta.4

## 0.1.1-beta.1

### Patch Changes

- fix: some bugs
- Updated dependencies
  - quotern-core@0.1.1-beta.3

## 0.1.1-beta.0

### Patch Changes

- fix: some bugs
- Updated dependencies
  - quotern-core@0.1.1-beta.2
