#Requires -Version 5.1
<#
install-laptop.ps1 — 一键安装微信跨机转发的「发送端」（笔记本侧）。
一条命令（普通 PowerShell 即可，UAC 弹窗点“是”）：
  iex "& { $(irm 'https://raw.githubusercontent.com/YIMING-XINGXING/dsh-wechat-share/main/install-laptop.ps1') } -Endpoint 'http://<接收端IP>:13091/wxrelay/inbox' -Token 'YOUR_TOKEN'"

参数：
  -Endpoint  接收端（跑 DSH 的那台电脑）的中转地址，通常是 http://<它的TailscaleIP>:13091/wxrelay/inbox
  -Token     与接收端插件设置页里相同的访问令牌

做什么：下载预编译的 self-contained 分享目标包 → 写入 endpoint/token → 复制到
%LOCALAPPDATA%\DshWeChatShare → 设 Medium 完整性 → 注册 MSIX 分享目标 → 校验。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Endpoint,
    [Parameter(Mandatory=$true)][string]$Token,
    [string]$Version = 'v1.2.0',
    [string]$ReleaseZipUrl = ''
)

$ErrorActionPreference = 'Stop'
$repo = 'YIMING-XINGXING/dsh-wechat-share'
if (-not $ReleaseZipUrl) {
    $ReleaseZipUrl = "https://github.com/$repo/releases/download/$Version/wxshare-laptop-setup.zip"
}
function Log($m){ Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m) }

# 1) 管理员
$pr = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "需要管理员权限：右键开始菜单 → Windows PowerShell(管理员) 再跑这条命令。"
}
Log "管理员权限 OK"

# 2) 下载 + 解压
$work = Join-Path $env:TEMP ("wxshare-laptop-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$zip = Join-Path $work 'setup.zip'
Log "下载 $ReleaseZipUrl"
Invoke-WebRequest -Uri $ReleaseZipUrl -OutFile $zip -UseBasicParsing
Expand-Archive -LiteralPath $zip -DestinationPath $work -Force
$pkg = Get-ChildItem -LiteralPath $work -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'dist\WeChatShare.Stub.exe') } | Select-Object -First 1
if (-not $pkg) { throw "解压后找不到 dist\WeChatShare.Stub.exe" }
Log "解压完成：$($pkg.FullName)"

# 3) 校验 endpoint / token
if ($Endpoint -notmatch '^https?://.+/wxrelay/inbox$') { throw "Endpoint 格式不对，应形如 http://<IP>:13091/wxrelay/inbox" }
if ([string]::IsNullOrWhiteSpace($Token)) { throw "Token 不能为空" }

# 4) 写 relay.json（exe 同目录）
$relay = [ordered]@{ enabled = $true; endpoint = $Endpoint; token = $Token }
$relayPath = Join-Path $pkg.FullName 'dist\relay.json'
$relay | ConvertTo-Json | Set-Content -LiteralPath $relayPath -Encoding UTF8
Log "relay.json 已写入（endpoint=$Endpoint）"

# 5) 安装根 + 复制
$installRoot = Join-Path $env:LOCALAPPDATA 'DshWeChatShare'
$dist = Join-Path $installRoot 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
Copy-Item -LiteralPath (Join-Path $pkg.FullName 'dist\*') -Destination $dist -Recurse -Force
$exe = Join-Path $dist 'WeChatShare.Stub.exe'
if (-not (Test-Path $exe)) { throw "stub exe 缺失：$exe" }
Log "分享程序已复制到 $installRoot"

# 6) 完整性/权限
& icacls.exe $installRoot /setintegritylevel Medium /T 2>&1 | Out-Null
& icacls.exe $installRoot /grant "$($env:USERNAME):(OI)(CI)F" /T 2>&1 | Out-Null
Log "权限设置完成"

# 7) stage
$stage = Join-Path $installRoot 'stage'
if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -LiteralPath (Join-Path $pkg.FullName 'AppxManifest.xml') -Destination $stage
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'Assets') | Out-Null
Copy-Item -LiteralPath (Join-Path $pkg.FullName 'Assets\*') -Destination (Join-Path $stage 'Assets') -Force
Copy-Item -LiteralPath (Join-Path $dist '*') -Destination $stage -Recurse -Force
& icacls.exe $stage /setintegritylevel Medium /T 2>&1 | Out-Null

# 8) 开发者模式 + 注册
$dev = $null
try { $dev = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -ErrorAction Stop).AllowDevelopmentWithoutDevLicense } catch {}
$already = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction SilentlyContinue
if (-not $dev -and -not $already) {
    throw "开发者模式未开：设置 → 系统 → 开发者选项 → 打开「开发人员模式」后重跑。"
}
if ($already) {
    try {
        Add-AppxPackage -Register (Join-Path $stage 'AppxManifest.xml') -ExternalLocation $dist -ErrorAction Stop
        Log "原地重新注册成功"
    } catch {
        Remove-AppxPackage -Package $already.PackageFullName -ErrorAction SilentlyContinue
        Add-AppxPackage -Register (Join-Path $stage 'AppxManifest.xml') -ExternalLocation $dist
    }
} else {
    Add-AppxPackage -Register (Join-Path $stage 'AppxManifest.xml') -ExternalLocation $dist
}

# 9) 校验
$reg = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction SilentlyContinue
if (-not $reg -or $reg.Status -ne 'Ok') { throw "注册失败或状态不健康：$($reg.Status)" }
Log "完成：$($reg.PackageFullName) status=$($reg.Status)"
Log "现在去微信：选消息 → 合并转发 → 其他应用 → DSH Harness"
