# 提权后执行：开开发者模式 + 注册分享目标。由 elevate-register.ps1 用 UAC 拉起。
$ErrorActionPreference = 'Continue'
$packDir = $PSScriptRoot
$logDir = Join-Path $packDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$resultFile = Join-Path $logDir 'last-result.txt'
function Done([string]$text) { [IO.File]::WriteAllText($resultFile, $text); Write-Host $text }

# 1) 开开发者模式（本机 25H2 只认设置开关，但先写注册表试一次；写成功不代表系统承认）
try {
    $key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -Path $key -Name 'AllowDevelopmentWithoutDevLicense' -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty -Path $key -Name 'AllowAllTrustedApps' -Value 1 -PropertyType DWord -Force -ErrorAction SilentlyContinue | Out-Null
    Write-Host "[elevated] dev-mode registry set: AllowDevelopmentWithoutDevLicense=$((Get-ItemProperty $key).AllowDevelopmentWithoutDevLicense)"
} catch {
    Write-Host "[elevated] dev-mode registry write failed: $($_.Exception.Message)"
}

# 2) 跑注册（其前置会重新读该键；若系统仍不认，Add-AppxPackage 会抛错，结果落到 FAILED）
$reg = Join-Path $packDir 'register-sharetarget.ps1'
try {
    $out = & pwsh.exe -NoProfile -ExecutionPolicy Bypass -File $reg 2>&1 | Out-String
    Write-Host $out
} catch {
    Write-Host "[elevated] register threw: $($_.Exception.Message)"
}

# 3) 独立核验
$pkg = Get-AppxPackage -Name 'DshDesktop.ShareTarget' -ErrorAction SilentlyContinue
if ($pkg -and $pkg.Status -eq 'Ok') {
    Done "OK`n$($pkg.PackageFullName)`n$($pkg.Status)`n"
} else {
    Done "FAILED`n$(if($pkg){"status=$($pkg.Status)"}else{"not registered"})`n"
}
