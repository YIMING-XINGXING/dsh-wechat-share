# dsh-wechat-share（微信直转）

把微信聊天记录转发进 DSH 会话。微信 PC「转发 → 其他应用」里的 **DSH Harness** 入口捕获合并转发的 ZIP，DSH 插件监视本地收件箱，GUI 浮层让你选择目标工作区与会话，ZIP 最终以**带文件附件的用户消息**形式到达该会话——agent 直接解压并阅读聊天记录（文本 + 图片）。

## 来源与 fork 说明

本仓库 fork 自 [Tuiltex-0216/dsh-wechat-share](https://github.com/Tuiltex-0216/dsh-wechat-share)（MIT，v1.0.0，commit `bde73f2`），在 upstream 之上做了本机适配与功能扩展（模型侧注入、聊天记录预览面板、设置页、过期清理等），作为独立项目继续维护。原作者版权按 MIT 保留在 `LICENSE`，本 fork 的改动部分署名 `YIMING-XINGXING`。上游仓库未提供 LICENSE 文件，MIT 仅由其 package.json 声明；本 fork 依 MIT 模板补全文并保留上游版权行。

## 功能

- **微信侧**：注册一个 MSIX 分享目标，显示名为 **DSH Harness**（刻意不含 微信/WeChat 子串——微信会把含这些子串的分享目标从列表里过滤掉），出现在微信 PC 的「其他应用」列表中。
- **捕获**：stub（C#/.NET 8，WinRT 激活）校验载荷（仅接受 ZIP），按魔数纠正媒体条目扩展名（微信经常把 PNG/HEIC 字节命名为 `.jpg`，接收端按扩展名读图会全部失败），然后把批次原子落盘到 `%APPDATA%\dsh-desktop\harness\wxshare\inbox\Ready\<batchId>\`（manifest + files）。
- **DSH 侧**（本插件）：收件箱监视器（fs.watch + 2 秒轮询兜底，DSH 启动时补扫——DSH 关闭期间转发的批次不丢）、七条 web 路由（`/wxshare/api/state|deliver|stage|dismiss|preview|media|config`）、`shell.overlay` 浮层：批次摘要 + 工作区→会话两级列表（真实会话标题取自投影缓存、空白会话隐藏、最近活跃优先）+ 投递/忽略按钮。
- **投递**：点「投递」后，ZIP 分块上传到工作区 `_微信转发/` 暂存目录，并把文件以引用卡片插进输入框（**不自动发送**），由用户决定何时发送。服务端 `/wxshare/api/deliver`（直接发 prompt）仍保留但前端已不再调用。任何一步失败，批次原样保留在 Ready 供重试（批次保留错误契约）。
- **生命周期**：投递/忽略的批次归档到 `inbox\Done\<yyyyMMdd>\`（附 `outcome.json` 记录结果）；TTL 清理（Ready 30 天、Done 7 天）。

## 跨机中转（1.2.0，实验功能，默认关闭）

主路径要求微信与 DSH 在同一台 Windows PC。若微信在笔记本、DSH 在台式机，可开启跨机中转：DSH 这台在插件设置页开启「跨机接收」并设好监听地址（通常是本机 Tailscale IP）、端口和访问令牌；另一台 PC 的分享目标程序在其 `relay.json` 里配同一令牌与目标地址。转发时该机把 ZIP 经 HTTP 送到 DSH 这台，落进同一收件箱，其余流程与本机转发完全一致。

- 默认关闭，不影响原有本机直转。改动配置需重启 DSH 生效。
- 令牌是凭据：不写日志、不回显明文、不进截图；留空时拒绝一切请求。
- 两台机器间需网络互通（如 Tailscale）；中转点就是跑 DSH 的那台，无需另租服务器。
- 上传失败不影响转发那台的本机收件箱——本机直转始终可用。
- 设计与测试细节见 `文档/dsh-wechat-share设计文档.md`「跨机中转」章节。

### 笔记本侧「一键安装」发送端

在微信所在的那台 PC 上装发送端（分享目标），一条 PowerShell 命令搞定：

```powershell
iex "& { $(irm 'https://raw.githubusercontent.com/YIMING-XINGXING/dsh-wechat-share/main/install-laptop.ps1') } -Endpoint 'http://<接收端IP>:13091/wxrelay/inbox' -Token '你在接收端插件设置页设的令牌'"
```

- `<接收端IP>` 填跑 DSH 那台电脑的 Tailscale IP（或局域网 IP），端口默认 13091；`-Token` 必须与接收端插件设置页里的访问令牌一致。
- 这条命令下载预编译的 self-contained 分享目标包（零 .NET 依赖），写入地址和令牌，注册成微信「转发 → 其他应用」里的 **DSH Harness** 入口。
- 前提：笔记本开启 Windows 开发者模式；命令中途弹一次 UAC，点「是」。
- 接收端（DSH 这台）还需在插件设置页开启「跨机接收」并重启 DSH。
- 预编译包作为 Release 附件发布（`wxshare-laptop-setup.zip`）；脚本支持 `-ReleaseZipUrl` 指向自有镜像。

## 环境要求

- Windows 10/11，**开启开发者模式**（本项目的构建机走无签名 dev-mode 注册路径；生产签名包需要补齐 AXCD 摘要公式，见 `packaging/` 内的说明）
- DSH Desktop（web profile；插件装入 profile 的 bundle 集合）
- 微信 PC（分享来源）

## 安装

```powershell
# 仓库根目录
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -DryRun   # 预览（默认，不改任何东西）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -Execute  # 真装
```

安装器做四件事：① 构建并注册分享目标 MSIX；② 把插件包复制到哈希钉死的 generation 目录（registry 树 + web 树双写）；③ 三层注册（desired.json + generation.json + 经 `dsh plugin install` 的 pnpm 链接）；④ 验证入口可解析。卸载：`scripts\uninstall.ps1 -Execute`（严格逆序，含分享目标注销）。

安装后重启 DSH Desktop。使用：微信里选中消息 → 合并转发 → 其他应用 → **DSH Harness** → 浮层里选会话 → 投递。

## 使用注意

- **DSH 没开时转发**：批次静默排队在收件箱，下次打开 DSH 时启动补扫认领、浮层弹出，什么都不丢。（自动唤醒 DSH 在分享目标的 mediumIL 沙箱内被操作系统禁止——边界实证与未来方案见 `docs/probe-host-open.md`。）
- **转发非 ZIP**：微信侧直接收到中文拒绝文案，收件箱零新增。
- **浮层会话列表**：只显示有过对话的会话（与 DSH 侧栏同规则），标题为真实会话标题。

## 仓库结构

| 路径 | 职责 |
|---|---|
| `index.js`、`client.js`、`lib/`、`locale/` | DSH 插件本体（host 路由 + 浮层客户端） |
| `package.json`（`dsh.bundle`）+ `cordis.patch.yml` | bundle 清单（可经 `dsh plugin add` 安装） |
| `stub/` | C#/.NET 8 Windows 分享目标（WinRT 激活 → 校验 → 扩展名纠正 → 原子落盘）+ xunit 测试 |
| `packaging/` | MSIX 清单、构建/注册脚本、签名工具链（dev-mode 路径） |
| `scripts/` | install.ps1 / uninstall.ps1（三层注册、支持 dry-run） |
| `test/` | 插件测试（node:test，103 用例，1 项需真实微信 ZIP 的集成测试默认跳过） |
| `docs/` | e2e 验证报告、宿主开窗探测（唤醒 OS 边界）、Context7 质量检查 |
| `assets/` | 市场卡片图标 + 截图（`screenshots.json` 声明） |

## 开发

```bash
node --test test/                     # 插件测试（Node ≥ 20；仓库实测 pinned Node 24）
dotnet test stub/tests/               # stub 测试（.NET 8，Windows）
pwsh scripts/install.ps1 -DryRun      # 安装器预检
```

设计决策与生产实证（包括 mediumIL 唤醒边界、微信占位目录禁写的 temp 副本回退、双 generation 树真相）都在 `docs/` 里。
