param(
  [int]$Port = 3000,
  [string]$ShortcutName = 'AgentHub',
  [switch]$IncludeStopShortcut
)

$ErrorActionPreference = 'Stop'
chcp 65001 > $null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$StartScript = Join-Path $PSScriptRoot 'start-agenthub.ps1'
$StopScript = Join-Path $PSScriptRoot 'stop-agenthub.ps1'
$IconFile = Join-Path $PSScriptRoot 'agenthub.ico'
$DesktopDir = [Environment]::GetFolderPath('Desktop')
$PowerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

if (-not (Test-Path -LiteralPath $StartScript)) {
  throw "未找到启动脚本：$StartScript"
}
if (-not (Test-Path -LiteralPath $DesktopDir)) {
  throw "未找到桌面目录：$DesktopDir"
}

$wsh = New-Object -ComObject WScript.Shell

$launchPath = Join-Path $DesktopDir "$ShortcutName.lnk"
$shortcut = $wsh.CreateShortcut($launchPath)
$shortcut.TargetPath = $PowerShellExe
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$StartScript`" -Port $Port"
$shortcut.WorkingDirectory = $RepoRoot
$shortcut.WindowStyle = 7
$shortcut.Description = 'AgentHub — 多智能体编码编排工作台'
if (Test-Path -LiteralPath $IconFile) {
  $shortcut.IconLocation = "$IconFile,0"
}
$shortcut.Save()
Write-Output "[AgentHub] 已创建桌面快捷方式：$launchPath"

if ($IncludeStopShortcut) {
  $stopPath = Join-Path $DesktopDir "停止 $ShortcutName.lnk"
  $stopSc = $wsh.CreateShortcut($stopPath)
  $stopSc.TargetPath = $PowerShellExe
  $stopSc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$StopScript`" -Port $Port"
  $stopSc.WorkingDirectory = $RepoRoot
  $stopSc.WindowStyle = 7
  $stopSc.Description = '停止本地 AgentHub 后台服务'
  if (Test-Path -LiteralPath $IconFile) {
    $stopSc.IconLocation = "$IconFile,0"
  }
  $stopSc.Save()
  Write-Output "[AgentHub] 已创建停止快捷方式：$stopPath"
}
exit 0
