param(
  [int]$Port = 3000,
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
chcp 65001 > $null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$PidFile = if ($Port -eq 3000) {
  Join-Path $RepoRoot '.agenthub-server.pid'
} else {
  Join-Path $RepoRoot ".agenthub-server-$Port.pid"
}

function Write-Info {
  param([string]$Text)
  if (-not $Quiet) { Write-Output $Text }
}

function Stop-NodeTreeByPid {
  param([int]$TargetPid)
  $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  if ($proc.ProcessName -ne 'node') {
    Write-Info "[AgentHub] 跳过 PID $TargetPid（当前进程为 $($proc.ProcessName)，非 node，避免误杀）。"
    return $false
  }
  & taskkill.exe /PID $TargetPid /T /F 2>$null | Out-Null
  Start-Sleep -Milliseconds 300
  return $true
}

$stopped = $false

# 1. Prefer PID recorded by start-agenthub.ps1 (verify recorded port matches $Port)
if (Test-Path -LiteralPath $PidFile) {
  try {
    $meta = Get-Content -LiteralPath $PidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $recordedPort = if ($null -ne $meta.port) { [int]$meta.port } else { $Port }
    if ($meta.pid -and $recordedPort -eq $Port) {
      $stopped = Stop-NodeTreeByPid -TargetPid ([int]$meta.pid)
      Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    }
  } catch {
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  }
}

# 2. Fallback: if port is still served by AgentHub node process, terminate it
if (-not $stopped) {
  $isAgentHub = $false
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/auth/status" -Method Get -TimeoutSec 2 -ErrorAction Stop
    if ($null -ne $res -and $null -ne $res.PSObject.Properties['enabled']) {
      $isAgentHub = $true
    }
  } catch {
    $isAgentHub = $false
  }

  if ($isAgentHub) {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn -and $conn.OwningProcess) {
      $stopped = Stop-NodeTreeByPid -TargetPid ([int]$conn.OwningProcess)
    }
  }
}

if ($stopped) {
  Write-Info "[AgentHub] 已停止后台服务（端口 $Port）。"
} else {
  Write-Info "[AgentHub] 未检测到运行中的 AgentHub 服务（端口 $Port）。"
}
exit 0
