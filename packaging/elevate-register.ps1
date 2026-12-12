# 非提权启动器：用 UAC 拉起 run-elevated.ps1（开开发者模式 + 注册分享目标），
# 然后回读结果文件并独立核验。提权进程 stdout 拿不到，故靠 last-result.txt。
#
# 2026-11-18 修 D13：
#   1) 原来 `param([switch]$Wait = $true)` 是个死参数 —— 下面 Start-Process 的
#      -Wait 写死，传 -Wait:$false 毫无作用，误导调用者。现在真的按参数走。
#   2) 原来第 8 行「先删 last-result.txt」发生在 Start-Process 之前，而
#      `-Verb RunAs` 在用户点「否」时会抛错，脚本立刻中止 —— 结果是：
#      上一次的结果被删了、新的没产生、两条兜底诊断分支也走不到，用户只看到一段红色异常。
#      现在：UAC 取消单独识别并给出明确提示，且不再提前删掉旧结果。
param([switch]$Wait = $true)
$ErrorActionPreference = 'Stop'
$packDir = $PSScriptRoot
$runner = Join-Path $packDir 'run-elevated.ps1'
$resultFile = Join-Path $packDir 'logs\last-result.txt'

# 记录本次启动前的旧结果，便于 UAC 取消时区分「旧结果」与「新结果」
$prevResult = if (Test-Path $resultFile) { (Get-Item $resultFile).LastWriteTime } else { $null }

$pwsh = (Get-Command pwsh.exe -ErrorAction SilentlyContinue).Source
if (-not $pwsh) { $pwsh = 'pwsh.exe' }
Write-Output "拉起提权进程（请在 UAC 弹窗点『是』）: $runner"
try {
    $spArgs = @{
        FilePath = $pwsh
        ArgumentList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$runner`"")
        Verb = 'RunAs'
        PassThru = $true
    }
    if ($Wait) { $spArgs.Wait = $true }
    $p = Start-Process @spArgs
} catch {
    # UAC 被取消 / 拒绝时 Start-Process -Verb RunAs 抛 Win32Exception(1223)。
    $msg = $_.Exception.Message
    $isCancel = $msg -match '1223|cancel|取消|用户帐户控制|操作已被取消'
    Write-Output ""
    Write-Output "提权未完成：$msg"
    if ($isCancel) {
        Write-Output "→ 这是 UAC 弹窗被点了『否』或直接关掉。需要点『是』才能注册分享目标。"
    }
    if ($prevResult) {
        Write-Output "→ 上一次的注册结果仍在（$($prevResult.ToString('yyyy-MM-dd HH:mm:ss'))），并非本次失败。"
    }
    $pkgNow = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction SilentlyContinue
    if ($pkgNow) { Write-Output "→ 当前分享目标仍处于注册状态：$($pkgNow.PackageFullName) Status=$($pkgNow.Status)" }
    else { Write-Output "→ 当前没有已注册的分享目标。" }
    exit 1
}

if ($Wait) { Write-Output "提权进程退出码 = $($p.ExitCode)" }
else { Write-Output "已发起（未等待）：pid=$($p.Id)" }

# 结果文件只有在本次确实产生了新内容时才算数
$fresh = (Test-Path $resultFile) -and ((-not $prevResult) -or ((Get-Item $resultFile).LastWriteTime -gt $prevResult))
if ($fresh) {
    Write-Output "=== last-result.txt ==="
    Get-Content $resultFile
} else {
    Write-Output "本次未产生新的结果文件；读最近 register-*.log："
    $latest = Get-ChildItem (Join-Path $packDir 'logs') -Filter 'register-*.log' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($latest) { Get-Content $latest.FullName -Tail 25 }
    else { Write-Output "（没有 register-*.log，说明提权进程可能根本没跑起来）" }
}
Write-Output "=== 独立核验 ==="
$pkg = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction SilentlyContinue
if ($pkg) { Write-Output "REGISTERED: $($pkg.PackageFullName) Status=$($pkg.Status)" } else { Write-Output "NOT REGISTERED" }
