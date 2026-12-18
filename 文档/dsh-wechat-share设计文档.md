# dsh-wechat-share 设计文档

> 收编自 `Tuiltex-0216/dsh-wechat-share` v1.0.0（MIT，commit `bde73f2`，2026-11-18 收编）。
> 本文件记本机架构、数据契约、本机适配点与验收口径；上游原始文档见同目录 `README.md`、`docs/`。

## 目标

在 **Windows PC 版微信**里多选消息 →「合并转发」→「转发到其他应用」→ 选「DSH Harness」，
让这批聊天记录（文字 + 图片 + 文件）以 **ZIP 附件**形式进入 DSH 网页端的指定会话，
Agent 解压后读到完整原文。

- 主路径：**Windows 桌面微信 → 本机 DSH Web（3080）**。手机微信、语音/视频号/小程序不在范围。
- **跨机（1.2.0 起纳入范围）**：另一台 PC 的桌面微信经可选中转服务把 ZIP 送到这台 DSH。默认关闭，不影响主路径；详见「跨机中转」章节。
- 走微信官方「转发到其他应用」通道，不解密数据库、不 hook、不封号。

## 四段架构（跟 WorkBuddy 同一套思路：分享目标 + 收件箱）

```
① 微信 PC 多选 → 合并转发 → 其他应用 → 「DSH Harness」
        │（微信把记录打包成 ZIP，经系统分享通道交给分享目标）
        ▼
② 分享目标 stub（C#/.NET 8，WinRT 激活）
   - 只收 ZIP；按魔数纠正媒体扩展名（微信常把 PNG/HEIC 字节命名成 .jpg）
   - 原子落盘：先写 Staging，全部成功后 rename 发布到 Ready\<batchId>\
        ▼
③ 收件箱监视（DSH 插件宿主半边 index.js + lib/inbox.js）
   - fs.watch + 2 秒轮询兜底；DSH 未开时批次静默排队，启动时补扫
   - 三条 web 路由：GET /wxshare/api/state、POST /wxshare/api/deliver|dismiss
        ▼
④ 浮层投递（client.js，shell.overlay）
   - 列出待投递批次 + 工作区→会话两级列表
   - 选会话点「投递」→ 经宿主 fileUploads 流式上传（64KB 分片）→ 作为一条带附件用户消息入会话
```

## 跨机中转（1.2.0 新增，默认关闭）

### 解决什么

主路径要求微信与 DSH 在同一台 Windows PC。跨机办公时（微信在笔记本、DSH 在台式机），笔记本没有分享目标、无法直接投递。中转把另一台 PC 的微信转发 ZIP 送进这台 DSH 的收件箱，**复用后半程**（watcher → 浮层 → 投递），不改动主路径。

### 架构与数据流

```
另一台 PC 的微信 → 该机分享目标 stub（读 relay.json，enabled=true）
    │  HTTP POST /wxrelay/inbox?name=xxx.zip
    │  Authorization: Bearer <token>  +  application/octet-stream
    ▼
DSH 这台的插件内独立 http.Server（lib/relay.js，绑 relayHost:relayPort）
    │  token 校验（timingSafeEqual）→ 原子落 inbox/Staging\<uuid>.relay
    │  → 写 manifest.json（与 stub 同格式）→ rename 到 inbox/Ready\<uuid>
    ▼
现有 watcher 发现批次 → 浮层 → 选会话 → 投递（完全同本机转发）
```

- 中转是插件进程内的独立监听，**不是** DSH 自己的 web（3080 绑 127.0.0.1、官方禁 0.0.0.0）。端口地址自管，不撞那条红线。
- 两台机器之间要有能互通的网络（例：Tailscale）。中转点就是跑 DSH 的那台机器，不必另租服务器。

### 配置（两处，各自负责一半）

| 位置 | 谁读 | 字段 | 说明 |
| --- | --- | --- | --- |
| `~/.dsh/wxshare/config.json`（DSH 这台，插件设置页可改） | 插件 `lib/config.js` | `relayEnabled` / `relayHost` / `relayPort` / `relayToken` / `relayTokenSet` | 开启接收、监听地址端口、Bearer token。默认 false/0.0.0.0/13091/空。改完**需重启 DSH** |
| 另一台 PC 的 stub.exe 同目录 `relay.json` | C# `RelayConfig.cs` | `enabled` / `endpoint` / `token` | 开启上传、目标地址（`http://host:port/wxrelay/inbox`）、同一 token。缺文件/字段一律当关闭 |

- `relayToken` 是凭据：**不写日志、不回显明文、不进交付截图**。设置页回显只给 `relayTokenSet`（是否已配置）；提交时该字段留空表示保持原值。日志只记 token 是否配置。
- 空 token = 拒绝一切请求（接收端不启动 / 上传端当关闭），安全默认。

### 降级与边界

- 接收端启动失败（端口占用等）：只记日志，本机微信直转不受影响。
- 上传端：本地 commit 已成功后才上传；上传失败（含 token 错、网络不通）重试 3 次后放弃，**只记日志，本机收件箱完好**——转发在另一台本机仍可正常投递。
- 单请求体上限 25MB（微信文件上限 20MB + 余量），超限 413。
- 只接收 `application/octet-stream`；文件名经清洗（去路径、限长、避开 Windows 保留设备名），目录穿越一律拒。
- token 比较用 `timingSafeEqual` 防时序侧信道。

### 回归清单（新增，对应 test/relay.test.js）

| 条目 | 用例 |
| --- | --- |
| relay 配置默认全关/空 | `relay 配置默认全关/空` |
| relayEnabled 只认真值，安全默认 | `relayEnabled 只认真值` |
| relayPort 越界夹取 | `relayPort 越界被夹到 1-65535` |
| token 不回显明文 | `publicConfig 绝不回显 token` |
| 端到端：上传落 Ready 且 scanReady 认得 | `端到端：正确 token 上传 → 原子落 Ready → scanReady 读到完整批次` |
| 错误 token 被拒、不落盘 | `端到端：错误 token 被拒、不落盘` |
| 空 token 拒绝服务 | `端到端：token 为空时拒绝一切请求` |
| 非 octet-stream 被拒 415（审查修复） | `端到端：非 octet-stream 的 Content-Type 被拒 415` |
| 中断上传不产生未处理 rejection（审查修复-高危） | `端到端：中断上传不触发 unhandledRejection` |
| dsh 兼容范围覆盖 0.3.x（隔离验收回归） | `package.json 的 dsh 兼容范围覆盖 0.3.x` |

C# 侧 `dotnet test` 在本机沙箱跑不起来（设计文档既有坑），上传链路改用编译后的 stub `--selftest` 配 `relay.json` 做真机 E2E：正确 token 上传成功（字节数/内容一致）、错误 token 触发 3 次重试被拒且本地 commit 仍成功。

## 数据契约（最容易踩的地方）

- **收件箱根目录**：`%APPDATA%\dsh-desktop\harness\wxshare`
  - stub 侧写死在 `stub/InboxPaths.cs` 的 `Default()`；
  - 插件侧写死在 `index.js` 的 `defaultInboxRoot()`；
  - **两边必须逐字一致**。`cordis.patch.yml` 不传 `inboxRoot`，走默认（即上面这个路径）。
  - 若哪天某一边改了路径，症状是「微信侧转进来了、DSH 侧浮层永远不弹」。
- **批次目录**：`<root>\inbox\Ready\<batchId>\`，内含 `manifest.json` + 媒体文件。
- **manifest**：`{ batchId, createdAt, items:[{name,size,relativePath}] }`；插件校验
  batchId 必须等于目录名、每个 relativePath 不得越界、尺寸必须与磁盘一致，否则跳过该批次。

## 模型侧注入格式（对齐 WorkBuddy，2026-11-19 定）

`agent/pre-step` 把用户消息里引用的 `@_微信转发/*.zip` 展开成一个**独立的附件数据块**，
插在最后一条 user 消息之前。用户原文一个字不动，界面上仍是文件卡片。

层级是**嵌套**的（`wechat_chat_history` 在 `system-reminder` 里面）——写成兄弟标签
等于把附件甩出附加数据块，模型会当成两条独立信息。示意（示例数据为编造）：

```
<system-reminder data-role="additional-data">
The user has attached a WeChat chat-history zip via the WeChat share entry. …
<wechat_chat_history>
  <transcript file="聊天记录_YYYYMMDD_HHMMSS.zip" extracted_dir_path="…" messages="3"
              first_sender="·张三" first_message_at="2026年1月1日 09:00">
·张三
2026年1月1日 09:00
示例正文第一行

·李四
2026年1月1日 09:01
示例正文第二行
  </transcript>
  <media_files>
    <media name="示例图片.jpg" size="12345" mime="image/jpeg" path="…" />
  </media_files>
</wechat_chat_history>
</system-reminder>
```

三个属性（`messages` / `first_sender` / `first_message_at`）从正文现算，不是写死的。
说明文字是英文固定模板，逐字对齐 WorkBuddy 实测输出；改它等于和 WorkBuddy 分叉。

## 本机适配点（收编时相对上游的改动）

1. `package.json` 保 `upstream` 溯源字段；收编进 dsh-plugins 大仓库期间曾加 `private: true`、去 `repository`，本 fork 独立公开发布后已去掉 `private`、补回 `repository`；版本随 fork 升为 1.1.0。
2. `cordis.patch.yml` 的 `name` 保持裸包名 `dsh-wechat-share`（聚合包拼接的硬约束，见 `dsh-plugins-all/README.md`）。
3. **新增 `packaging/register-sharetarget.ps1`**：本机适配的分享目标注册脚本，替代上游 `make-msix.ps1` 的重型流程——
   - dotnet 用用户级 `%USERPROFILE%\.dotnet`；
   - makeappx 不再下 NuGet，用本机 Windows SDK（`10.0.26100.0\x64\makeappx.exe`）；
   - 跳过 `makeappx pack`（.msix 存档产物，注册不依赖它），直接 `Add-AppxPackage -Register`。
4. 上游 `packaging/make-msix.ps1` 原样保留，作溯源对照。

## 关键坑（实锤，不许绕过）

- **安装进的是 CLI 的 profile（`~/.dsh/profiles/web`），不是 `%APPDATA%\dsh-desktop\harness\profiles\web`。**
  上游 `scripts/install.ps1` 装的是后者（DSH Desktop 应用自己的 profile）。本机 3080 用的是 CLI profile，
  直接跑上游安装脚本会「装到别处」——这是收编不走上游 install.ps1 的根本原因。
- **注册分享目标必须管理员 + 开发者模式。** 稀疏 MSIX 的 `Add-AppxPackage -Register` 由系统校验开发者模式；
  非管理员写 `HKLM\...\AppModelUnlock` 会 `SecurityException`。本机为 Windows 11 25H2，旧版 AppModelUnlock 键单独写会被忽略，
  正确姿势是设置里的「开发人员模式」开关。
- **stub 跑在 mediumIL，不能拉起外部进程。** 所以「转发时自动唤醒 DSH」在这一组件里做不到；
  DSH 关着时靠「静默排队 + 启动补扫」。Web 端 3080 常驻，不依赖唤醒。
- **显示名不能含「微信/WeChat/Weixin」子串**（微信会把这类分享目标从列表过滤掉），且 `SupportedFileTypes`
  必须宽（`SupportsAnyFileType` + 多种 DataFormat），否则微信侧不显示入口。清单里已按此写好。
- **不改 3080 当前正在跑的实例去加载新代码。** 改代码后验收走隔离实例（别用 3080 端口），生效靠用户重启。

## 存储位置与数据生命周期（2026-11-18 明确「数据在哪、留多久」）

**分享目标程序：长期。** 装在 `%LOCALAPPDATA%\DshWeChatShare\`（exe 在 `dist\`，清单在 `stage\`）。
注册一次后常驻，重启/关机都在，出现在微信「转发到其他应用」列表里，直到手动卸载。
**必须在工作区之外**：DSH 的工作区目录带 Low 完整性标签，里面的 exe 会被打
Low IL，从它启动的进程写不了 Medium IL 的收件箱（实测症状：`Access to the path ... is denied`）。
卸载：`Get-AppxPackage DshDesktop.ShareTarget | Remove-AppxPackage`，再删该文件夹。

**转发进来的数据：临时，自动清理。** 全部落在
`%APPDATA%\dsh-desktop\harness\wxshare\inbox\`：
- `Ready\<批次id>\`：待投递的批次，30 天未处理自动删（`DEFAULT_READY_TTL_MS = 30 天`）。
- `Done\<日期>\<批次id>\`：投递/忽略后的归档，7 天后自动删（`DEFAULT_DONE_TTL_MS = 7 天`）。
- `logs\stub.log`：分享目标自身的运行日志。
这是隐藏目录（`%APPDATA%`），平时不用去翻——数据是过程件，不是给你手工管理的资产。

**投递后：** ZIP 以附件形式进入会话，DSH 把文件内容存进自己的内容寻址库
`~/.dsh/attachments/v1/`（哈希命名、跟所有会话上传的附件同一套，不面向手工浏览）。
聊天记录本身已作为对话内容留在了会话里，原始 ZIP 是副产物。

**结论**：你不用手动管这些文件；想清空随手清 `wxshare\inbox` 即可，残留也会按 TTL 自清。
若哪天希望「待投递的 ZIP 落在一个看得见的文件夹」，把 `cordis.patch.yml` 里加一行
`config.inboxRoot: D:/你的目录/wxshare` 即可（分享目标 stub 也读 `WXSHARE_ROOT` 环境变量），两边要一致。

## 会话标题与「新建对话」（2026-11-18 加）

**浮层列出的是工作区 → 会话两级单选，外加一行「＋ 新建对话」。**

- **新建对话**：选中后右侧出现工作区下拉，投递时宿主用该工作区路径 `cwd` 现建一个会话，
  再把本批 ZIP 投进去。不用先去网页端手动建空会话。
  后端走 `sessionController.create({ cwd })`（**不是** `createSession` —— 后者是内部
  commands 层的方法，不在服务面上，调它会得到 "createSession unavailable"）。

**标题读取（踩过一个大坑，2026-11-18）**

症状：浮层里所有会话都显示成一串十六进制（`deadbeefcafe`），完全分不清是哪个会话。

根因：上游把数据根目录写成了 `config.dshHome ?? DSH_HOME ?? %APPDATA%\dsh-desktop\harness`
—— 最后那个是**桌面版 DSH** 的目录。本机 3080 跑的是 **CLI 版**，数据根是 `~/.dsh`。
`DSH_HOME` 只由宿主注入给子进程（Agent 工具里能看到），DSH 服务自身启动时往往没有它，
于是回退命中桌面版目录；那个目录存在但没有 `storages\session_projcache`，每个会话都读不到
标题，全部退化成 `id.slice(-12)`。

实测证据：无 `DSH_HOME` 启动时 80 个会话 **0 个**有标题；修复后 **76 个**有标题。

修法：不猜路径，按「哪个目录里真有 `storages\session_projcache\sessions`」判定
（`resolveDshHome()`）。候选顺序：显式配置 → `DSH_HOME` → `~/.dsh` → 桌面版目录。

**缓存过期**：正缓存（已读到标题）与负缓存（文件不存在）都有 TTL。原来正缓存永不过期，
浮层第一次打开那一刻的标题与「最近活动时间」会冻结到进程重启——不只是显示旧名，还会让
默认选中的「最近活跃会话」停在旧的那个，容易把聊天记录投错地方。

## 已修缺陷清单（2026-11-18 体检，均带回归用例）

| 编号 | 缺陷 | 后果 | 修法 |
| --- | --- | --- | --- |
| D1 | 客户端统一 5 秒超时，服务端预算是 10 分钟 | 大 ZIP 超 5 秒就显示「投递失败」，实际已成功；再点一次投两遍 | 投递用 11 分钟超时，轮询保持 5 秒 |
| D2 | 投递成功后归档失败被误判成投递失败 | 会话已有记录、界面说失败 → 重复投递 | 归档失败只记日志，投递结果照实回成功 |
| D3 | `sweepMs` 是死参数，清扫只在 watch 事件时触发 | 长期没有新分享时，30 天/7 天 TTL 清理永不执行 | 加独立定期定时器 `startSweepTimer()` |
| D4 | 批次目录已消失但内存缓存还在 | 「忽略」报错、缓存不清、浮层无限弹回 | `state` 每次核对磁盘；`dismiss` 遇 ENOENT 摘掉缓存 |
| D8 | projcache 正缓存永不过期 | 标题与排序冻结 → 可能投错会话 | 正缓存加 10 秒 TTL |
| D11 | `items: []` 空批次能通过校验 | 永久占位、投递必失败、挡住后续批次 | `readBatch` 拒绝空 items |
| D12 | 文案按全部项计数，实际只投 zip | Agent 以为记录不全 | `buildPromptText` 按实际投递项计数 |

**第二批（2026-11-18 夜，优先修的两条 + 顺带）：**

| 编号 | 缺陷 | 后果 | 修法 |
| --- | --- | --- | --- |
| D5 | `sel` 一旦设置就再不复验 | 选中会话被删后，列表无任何选中项但「投递」按钮仍可点，点下去报技术错误、可能投错 | 每次 state 更新求交，失效即清空；pending 清空时也重置 |
| D9（客户端）| `sessions.list` 契约假设错（无 `getSnapshot`） | 空白会话不被隐藏、实时标题失效、running 恒 false | 按真实形状读数组，保留 `getSnapshot` 作兼容回退 |
| stub-D2 | `.wxnorm` 临时副本只在成功路径删 | 失败/崩溃后永久留完整 ZIP 副本，无人回收 | 新增 `InboxJanitor`：`finally` 清理 + 启动清扫 |
| stub-D3 | `Staging` 创建在 `try` 之外 | 创建失败时空目录残留 | 纳入 try，失败时一并删 |
| stub-D8 | 文件名无长度上限 | 超 255 字符抛 `PathTooLongException`，**整批失败** | 截断主干至 120 字符、保留扩展名 |
| stub-D9 | 不处理 Windows 保留设备名 | `CON.zip` 等让 `File.Create` 抛错，**整批失败** | 主干命中设备名时加 `_` 前缀 |

**实测证据（用真 ZIP 跑 `--selftest`）：**
- `CON.zip` → 落盘为 `_CON.zip`，exit=0（修复前会整批失败）
- 200 字符文件名 → 截断为 120 字符，exit=0
- 2 小时前的 `.wxnorm` 副本与 `.staging` 半成品被清；同时段新建的 `.wxnorm` 文件保留（未误删）
- Ready 里的真实批次与 Done 归档在清扫中**未被触碰**

**测试工程坑**：`stub/tests/*.csproj` 的 `TargetFramework` 必须与主工程一致。主工程因本机只装 26100 的 UAP 平台而抬到 26100 后，测试工程没跟着改，报 `NU1201 项目不兼容`，测试根本跑不起来。

**`dotnet test` 在本机跑不通**（`Win32Exception (5)`，testhost 打不开父进程句柄，DSH 沙箱所致）。
验证 stub 行为改用：发布到 ASCII 安装根 → 用 `Start-Process` 调 `--selftest`（`& exe` 调 GUI 子系统程序拿不到退出码）。
注意 `WXSHARE_ROOT` 要指向 **wxshare 根目录**（其下才有 `inbox/`），指向 inbox 本身会多套一层。

**第三批（2026-11-18 深夜，把剩下有后果的都收了）：**

| 编号 | 缺陷 | 后果 | 修法 |
| --- | --- | --- | --- |
| D1 | 投递/轮询共用一个 5 秒超时 | 大 ZIP 误报失败 → 重复投递 | 投递 11 分钟、轮询 5 秒，分档 |
| D3（客户端）| 成功后 1.5 秒无条件 `setState(null)` | 抹掉这期间新到的批次，卡片闪掉又弹、按钮点不动 | 只清 result，不清 state |
| D4 | 轮询失败完全静默 | 路由未挂载/403/超时都表现为「永远不弹」，与「今天没人转发」不可区分 | 连续失败 3 次写入 `pollError`，界面给可见提示 |
| D6 | 样式标签命中即 return | 改 CSS 后热重载不生效，必须整页刷新 | 比对并更新 `textContent` |
| D7 | 卸载后仍多排一次轮询 | 最多多活 2 秒的定时器，双实例还会覆盖 ref | 调度前检查 `alive` |
| D15 | 空 pending 时每 2 秒全量扫描 | 持续磁盘 IO + 坏批次每 2 秒刷一行日志 | 5 秒节流 + 同一跳过原因只记一次 |
| 疑虑-时区 | `updatedAt` 若为字符串，字符串与数字比较恒 false | `sel` 永不设置 → 浮层弹出但「投递」永久灰着且无提示 | `toEpochMs()` 统一折算数字/ISO 字符串/null |
| D14 | Manifest 声明了 Text/URI/Bitmap | UI 承诺能接纯文本/链接/单图，点下去必然失败 | 只声明 `StorageItems`（与 `ShareActivation.cs:51` 的强校验对齐）|
| D9（脚本）| 先 Remove 旧包再 Add 新包 | Add 失败则分享目标彻底消失，无回滚 | 先试原地重新注册；失败才卸载，且装失败自动把旧包装回 |
| D8（脚本）| `icacls` 失败被吞，日志仍报成功 | stub 仍是 Low IL、写收件箱失败，日志却显示正常，排查被带偏 | 显式核对 `$LASTEXITCODE` 并如实记录 |
| D10 | `-StubDist` 可指向工作区，绕过完整性归正 | 注册成功但 stub 写不了收件箱 | 显式拒绝指向 DSH 工作区的 `-StubDist` |
| D11 | 代理端口硬编码 10808 | 换端口就 `NU1301`，注册在装包前中止 | 先探常见端口，探不到走直连 |
| D12 | 预检信任 25H2 不认的注册表键 | 报裸错误码，脚本里写好的中文指引永远走不到 | 键存在但未注册时预置已知原因提示 |
| D13 | `-Wait` 是死参数；UAC 取消后无诊断 | 用户只看到红色异常，还丢了上次结果文件 | 参数生效；UAC 取消单独识别并说明当前注册状态 |

## 验收口径

1. `node --test test/*.test.js` 22 项全绿。
2. `node scripts/gen-aggregator.mjs --check` 通过（聚合包未漂移）。
3. `dsh --profile web --dump-config` 无 `skipping profile bundle`，且能看到 `dsh-wechat-share` 一行。
4. 重启后 `GET http://127.0.0.1:3080/plugin-console/state` 里 `dsh-wechat-share` 的 `fiberPhase: active`、`loadFailedCount: 0`。
5. 真机：微信多选 → 合并转发 → 其他应用 → DSH Harness → 浮层选会话 → 投递 → 会话里出现带 ZIP 附件的消息。

## 回滚

- 卸载分享目标：`Get-AppxPackage DshDesktop.ShareTarget | Remove-AppxPackage`。
- 卸载插件：从 `plugins.order.json` 删 `dsh-wechat-share` → `node scripts/gen-aggregator.mjs` → `dsh plugin --profile web install` → 重启。
- profile 配置备份见本次会话 `TEMP/profile-backup-*`。
