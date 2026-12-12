#Requires -Version 5.1
<#
register-sharetarget.ps1 —— 本机适配版分享目标注册（收编时新增，上游 make-msix.ps1 保留作溯源）。

【关键：安装位置必须在 DSH 工作区之外、且为纯 ASCII 路径】
2026-11-18 本机实测（决定性）：
  - 从带 Low 完整性标签的 DSH 工作区（中文路径）里起的 WeChatShare.Stub.exe，
    写收件箱一律 "Access to the path ... is denied"；
  - 同一份 exe 复制到 %LOCALAPPDATA%\DshWeChatShare（ASCII、Medium IL）就一切正常。
  根因：工作区目录被打上 "Mandatory Label\Low Mandatory Level:(NW)"，里面的 exe
  被标成 Low IL，Low IL 进程写不了 Medium IL 的 %APPDATA%\...\wxshare。这是 DSH 沙箱
  对工作区的低完整性保护，不是 bug。故安装根目录固定为 %LOCALAPPDATA%\DshWeChatShare。

与上游 make-msix.ps1 的差异：
  1. 安装根目录用 %LOCALAPPDATA%\DshWeChatShare（ASCII、工作区外）。
  2. .NET SDK 优先用用户级 %USERPROFILE%\.dotnet\dotnet.exe。
  3. 跳过 makeappx pack（.msix 只是存档，注册用不到），直接 -Register 注册。
  4. 拷贝到安装根后显式把完整性级别设为 Medium、并给当前用户完全控制，抵消继承来的 Low IL。
  5. DSH 图标缺失时用纯色占位图。

注册方式：开发者模式 sparse 包
    Add-AppxPackage -Register <stage>\AppxManifest.xml -ExternalLocation <dist>
前提：Windows 开发者模式已开启（需管理员）。

参数：
  -StubDist <路径>   已发布好的 stub 目录（含 WeChatShare.Stub.exe）。不给则现发布到安装根。
  -InstallRoot <路径> 安装根，默认 %LOCALAPPDATA%\DshWeChatShare。
  -IconPath <路径>   生成分享目标图标的源图（png）。不给则用占位图。
#>
[CmdletBinding()]
param(
    [string]$StubDist = '',
    [string]$InstallRoot = '',
    [string]$IconPath = '',
    [string]$WorkspaceRoot = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot           # 插件根
$packDir = $PSScriptRoot
$stubProj = Join-Path $repoRoot 'stub'
$assetSrc = Join-Path $packDir 'Assets'
if (-not $InstallRoot) { $InstallRoot = Join-Path $env:LOCALAPPDATA 'DshWeChatShare' }
$stageDir = Join-Path $InstallRoot 'stage'
$distDir = if ($StubDist) { $StubDist } else { Join-Path $InstallRoot 'dist' }
$logDir = Join-Path $packDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("register-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
function Log([string]$m) {
    $line = ("{0:O} {1}" -f [DateTimeOffset]::UtcNow, $m)
    Add-Content -Path $logFile -Value $line
    Write-Host $line
}

# 2026-11-18 修 D10：`-StubDist` 能指向 DSH 工作区内的 dist，而下面的完整性归正
# 只作用于 $InstallRoot —— 于是「工作区 Low IL」这个坑会被参数本身绕开：
# 注册照样成功、日志照样 OK，但 stub 起来写收件箱依旧 Access denied。
# 这里显式拦截：dist 落在 DSH 工作区里就拒绝，并说明原因。
if ($StubDist) {
    # 工作区根由调用方经 -WorkspaceRoot 传入，或多根用分号分隔；不再写死任何本机路径。
    $wsRoots = if ($WorkspaceRoot) { $WorkspaceRoot -split ';' } else { @() }
    foreach ($wsRoot in $wsRoots) {
        if ($StubDist.TrimEnd('\').StartsWith($wsRoot, [StringComparison]::OrdinalIgnoreCase)) {
            throw @"
-StubDist 指向了 DSH 工作区：$StubDist
工作区带 Low 完整性标签，从那里启动的 exe 会被打上 Low IL，写不了
%APPDATA%\dsh-desktop\harness\wxshare\inbox（表现为微信用了转发、DSH 侧永远收不到）。
请去掉 -StubDist，让脚本发布到安装根（$InstallRoot）—— 那是工作区之外的干净位置。
"@
        }
    }
}

# ── 0. 权限与开发者模式前置 ───────────────────────────────────────────────
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "需要管理员权限：注册稀疏 MSIX 分享目标由系统校验开发者模式。请从提权的 PowerShell（管理员）运行本脚本。"
}
$devKey = $null
try { $devKey = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -ErrorAction Stop).AllowDevelopmentWithoutDevLicense } catch {}
$already = $null
try { $already = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction Stop } catch {}
if (-not $devKey -and -not $already) {
    throw "Windows 开发者模式未开启，且当前没有已注册的分享目标。请先到 设置 → 系统 → 开发者选项 → 打开『开发人员模式』。"
}
# 2026-11-18 修 D12：这个注册表键在 Windows 11 25H2 上「写成功 ≠ 系统承认」
# （run-elevated.ps1 里正是靠写它来尝试开开发者模式）。原来预检只看键为真就放行，
# 于是 Add-AppxPackage 抛一个没有中文指引的裸错误码（0x80073CFF/0x800B0109 之类），
# 而脚本里本来写好的「去设置里打开开发人员模式」那句永远走不到。
# 现在：键为真但后续注册失败时，把这条已知原因明确写进日志与异常信息。
Log ("preflight (admin=yes devKey=$devKey registered=$([bool]$already) installRoot=$InstallRoot)")
if ($devKey -and -not $already) {
    Log "NOTE 注册表键 AllowDevelopmentWithoutDevLicense 存在，但 25H2 只认「设置里的开发人员模式」开关；"
    Log "NOTE 若下一步 Add-AppxPackage 报 0x80073CFF / 0x800B0109 等错误，就是开发者模式没真正打开。"
}

# ── 1. 定位 dotnet ────────────────────────────────────────────────────────
$dotnet = $null
foreach ($cand in @(
        (Join-Path $env:USERPROFILE '.dotnet\dotnet.exe'),
        'C:\Program Files\dotnet\dotnet.exe'
    )) {
    if (Test-Path -LiteralPath $cand) {
        $sdks = & $cand --list-sdks 2>$null
        if ($sdks -match '^8\.') { $dotnet = $cand; break }
    }
}
if (-not $dotnet) {
    $sys = Get-Command dotnet -ErrorAction SilentlyContinue
    if ($sys -and ((& $sys.Source --list-sdks 2>$null) -match '^8\.')) { $dotnet = $sys.Source }
}
if (-not $dotnet) { throw ".NET 8 SDK 未找到。先装 .NET 8 SDK。" }
Log "dotnet = $dotnet"

# ── 2. 发布 stub 到 ASCII 安装根（若未给已发布目录）────────────────────────
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$stubExe = Join-Path $distDir 'WeChatShare.Stub.exe'
if (-not (Test-Path -LiteralPath $stubExe)) {
    Log "publishing stub (self-contained win-x64) -> $distDir"
    # 2026-11-18 修 D11：原来无条件把代理写成 127.0.0.1:10808。代理端口不固定，
    # 一改端口就 NU1301 连接被拒、整个注册流程在装包之前中止，还得手改脚本。
    # 现在：先探已知端口，探到才设；探不到就保持原样走直连（restore 一般能直连成功）。
    $proxyPorts = @(10808, 10809, 7890, 7897, 2080)
    $picked = $null
    foreach ($port in $proxyPorts) {
        $c = New-Object System.Net.Sockets.TcpClient
        try {
            $ar = $c.BeginConnect('127.0.0.1', $port, $null, $null)
            if ($ar.AsyncWaitHandle.WaitOne(300)) { $c.EndConnect($ar); $picked = $port }
        } catch { } finally { $c.Close() }
        if ($picked) { break }
    }
    if ($picked) {
        $env:HTTPS_PROXY = "http://127.0.0.1:$picked"
        $env:HTTP_PROXY = "http://127.0.0.1:$picked"
        Log "proxy detected on port $picked; publishing through it"
    } else {
        Log "no local proxy detected on $($proxyPorts -join ',') ; publishing direct"
    }
    & $dotnet publish $stubProj -c Release -r win-x64 --self-contained true -o $distDir
    if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed ($LASTEXITCODE)" }
} else {
    Log "reuse existing stub dist: $distDir"
}
if (-not (Test-Path -LiteralPath $stubExe)) { throw "stub exe missing: $stubExe" }
Log ("stub ready: " + ((Get-ChildItem $distDir -Recurse -File | Measure-Object).Count) + " files")

# ── 3. 抵消继承的 Low 完整性标签：设为 Medium IL + 当前用户完全控制 ───────
# 万一 $distDir 是从工作区复制来的（继承了 Low IL），这一步把它拉回 Medium，
# 否则注册后 stub 仍写不了收件箱。
#
# 2026-11-18 修 D8：原来 `try { & icacls ... | Out-Null } catch {...}` 必然「成功」——
# 原生命令的非 0 退出码**不会**触发 PowerShell 的 try/catch（$ErrorActionPreference
# 管不到它），stderr 又被 Out-Null 丢掉。于是 icacls 失败时日志照样打印
# 「integrity set to Medium ...」，而 stub 仍是 Low IL、写收件箱依旧 Access denied，
# 排查时会被这行日志彻底带偏。现在显式核对 $LASTEXITCODE 并如实记录。
$icaclsOk = $true
& icacls.exe $InstallRoot /setintegritylevel Medium /T *> $null
if ($LASTEXITCODE -ne 0) {
    $icaclsOk = $false
    Log "WARN icacls setintegritylevel failed (exit=$LASTEXITCODE) on $InstallRoot"
}
& icacls.exe $InstallRoot /grant "$($env:USERNAME):(OI)(CI)F" /T *> $null
if ($LASTEXITCODE -ne 0) {
    $icaclsOk = $false
    Log "WARN icacls grant failed (exit=$LASTEXITCODE) on $InstallRoot"
}
if ($icaclsOk) { Log "integrity set to Medium + user full control on $InstallRoot (verified exit=0)" }
else {
    Log "WARN integrity/ACL NOT applied. 若 stub 随后报 Access denied 写不了收件箱，根因就在这里："
    Log "WARN   安装根必须位于 DSH 工作区之外（工作区带 Low 完整性标签），且当前用户需完全控制。"
}

# ── 4. 生成图标（若包内 Assets 缺失才生成）────────────────────────────────
$assetDir = Join-Path $InstallRoot 'Assets'
New-Item -ItemType Directory -Force -Path $assetDir | Out-Null
$needGen = -not ((Test-Path (Join-Path $assetSrc 'Square44x44Logo.png')) -and (Test-Path (Join-Path $assetSrc 'Square150x150Logo.png')))
if ($needGen) {
    $srcIcon = $IconPath
    if (-not $srcIcon -or -not (Test-Path -LiteralPath $srcIcon)) {
        Add-Type -AssemblyName System.Drawing
        $bmp = New-Object System.Drawing.Bitmap(150, 150)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.Clear([System.Drawing.Color]::FromArgb(255, 34, 197, 94))
        $g.Dispose()
        $srcIcon = Join-Path $env:TEMP ("wxshare-icon-{0}.png" -f ([guid]::NewGuid().ToString('N')))
        $bmp.Save($srcIcon, [System.Drawing.Imaging.ImageFormat]::Png)
        $bmp.Dispose()
    }
    & $stubExe --gen-assets $srcIcon $assetDir
    if ($LASTEXITCODE -ne 0) { throw "gen-assets failed ($LASTEXITCODE)" }
} else {
    Copy-Item (Join-Path $assetSrc '*') $assetDir -Force
}
Log "assets ready ($((Get-ChildItem $assetDir -File).Count) files)"

# ── 5. stage（manifest + Assets + stub 副本；exe 走 ExternalLocation）────────
if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
Copy-Item -LiteralPath (Join-Path $packDir 'AppxManifest.xml') -Destination $stageDir
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir 'Assets') | Out-Null
Copy-Item (Join-Path $assetDir '*') (Join-Path $stageDir 'Assets') -Force
Copy-Item (Join-Path $distDir '*') $stageDir -Recurse -Force
try { & icacls.exe $stageDir /setintegritylevel Medium /T 2>&1 | Out-Null } catch {}
Log "staged"

# ── 6. 注册 ───────────────────────────────────────────────────────────────
#
# 2026-11-18 修 D9：原来是「先 Remove 旧包、再 Add 新包」。一旦 Add 失败
# （开发者模式被系统关掉、stage 被占、OS 报错），唯一在用的注册已经被删掉了 ——
# 微信「转发→其他应用」里的 DSH Harness 条目整个消失，比升级前更差，且没有回滚。
#
# 改成两步走：
#   1) 先试**原地重新注册**（Add-AppxPackage -Register 对同一 Identity 会覆盖），
#      成功就完全不需要卸载；
#   2) 只有原地注册失败时，才「备份 → 卸载 → 安装 → 装失败就把旧包装回来」。
if ($already) {
    Log "attempting in-place re-register over $($already.PackageFullName)"
    $inPlaceOk = $false
    try {
        Add-AppxPackage -Register (Join-Path $stageDir 'AppxManifest.xml') -ExternalLocation $distDir -ErrorAction Stop
        $inPlaceOk = $true
        Log "in-place re-register succeeded (old package not removed)"
    } catch {
        Log ("in-place re-register failed: " + $_.Exception.Message)
    }
    if (-not $inPlaceOk) {
        # 回滚路径：记住旧包身份，卸载 → 安装，装失败就按旧清单重新注册回来。
        $oldFullName = $already.PackageFullName
        $oldStage = $already.InstallLocation
        $oldManifest = if ($oldStage) { Join-Path $oldStage 'AppxManifest.xml' } else { '' }
        Log "falling back to remove+add (old=$oldFullName, oldManifest=$oldManifest)"
        Remove-AppxPackage -Package $oldFullName -ErrorAction SilentlyContinue
        try {
            Add-AppxPackage -Register (Join-Path $stageDir 'AppxManifest.xml') -ExternalLocation $distDir -ErrorAction Stop
            Log "registered new package after remove+add"
        } catch {
            Log ("new registration FAILED: " + $_.Exception.Message)
            # 尽力把旧包装回去，避免「分享目标彻底消失」
            if ($oldManifest -and (Test-Path -LiteralPath $oldManifest)) {
                try {
                    Add-AppxPackage -Register $oldManifest -ErrorAction Stop
                    Log "ROLLED BACK: previous share target restored from $oldManifest"
                } catch {
                    Log ("rollback ALSO failed: " + $_.Exception.Message)
                }
            } else {
                Log "rollback skipped: previous manifest not found ($oldManifest)"
            }
            throw
        }
    }
} else {
    Add-AppxPackage -Register (Join-Path $stageDir 'AppxManifest.xml') -ExternalLocation $distDir
}
$registered = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction SilentlyContinue
if (-not $registered) { throw 'package registration did not stick' }
if ($registered.Status -ne 'Ok') { throw "registered package unhealthy: $($registered.Status)" }
Log "registered $($registered.PackageFullName) at $($registered.InstallLocation)"

# ── 7. 扩展校验 + 结果回执 ─────────────────────────────────────────────────
$mf = [IO.File]::ReadAllText((Join-Path $stageDir 'AppxManifest.xml'))
if ($mf -notmatch 'windows.shareTarget') { throw 'shareTarget extension missing' }
if ($mf -notmatch 'SupportsAnyFileType') { throw 'SupportsAnyFileType missing' }
$resultFile = Join-Path $logDir 'last-result.txt'
[IO.File]::WriteAllText($resultFile, "OK`n$($registered.PackageFullName)`n$($registered.Status)`next=$distDir`n")
Log "share target verified; AUMID=$($registered.PackageFamilyName)!Share.Hub"
Write-Output $registered.PackageFullName
