param(
  [int]$Port = 3000,
  [string]$HostAddr = '127.0.0.1',
  [switch]$Lan,
  [switch]$Rebuild,
  [switch]$NoBrowser,
  [switch]$Foreground,
  [switch]$NoPopup
)

$ErrorActionPreference = 'Stop'
chcp 65001 > $null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$LogsDir = Join-Path $RepoRoot 'logs'
$PidFile = if ($Port -eq 3000) {
  Join-Path $RepoRoot '.agenthub-server.pid'
} else {
  Join-Path $RepoRoot ".agenthub-server-$Port.pid"
}
$OutLog = Join-Path $LogsDir 'agenthub-server.log'
$ErrLog = Join-Path $LogsDir 'agenthub-server.err.log'
$BuildLog = Join-Path $LogsDir 'agenthub-build.log'

if ($Lan) {
  $HostAddr = '0.0.0.0'
}

$ProbeHost = if ($HostAddr -eq '0.0.0.0' -or $HostAddr -eq '::') { '127.0.0.1' } else { $HostAddr }
$ProbeUrl = "http://$ProbeHost`:$Port/api/auth/status"
$AppUrl = "http://$ProbeHost`:$Port"

function Show-ErrorNotice {
  param([string]$Title, [string]$Message)
  Write-Error $Message
  if (-not $NoPopup -and -not $Foreground) {
    try {
      Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
      [System.Windows.Forms.MessageBox]::Show(
        $Message,
        $Title,
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
      ) | Out-Null
    } catch {
      # Headless session without desktop UI
    }
  }
}

function Get-AgentHubAuthStatus {
  param([string]$Url)
  try {
    $res = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 2 -ErrorAction Stop
    if ($null -ne $res -and $null -ne $res.PSObject.Properties['enabled']) {
      return $res
    }
  } catch {
    return $null
  }
  return $null
}

function Test-AgentHubReady {
  param([string]$Url)
  return ($null -ne (Get-AgentHubAuthStatus -Url $Url))
}

function Get-ListeningPid {
  param([int]$TargetPort)
  try {
    $conn = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn) { return [int]$conn.OwningProcess }
  } catch {
    # Fallback ignored
  }
  return $null
}

function Open-AppWindow {
  param([string]$Url)
  $candidates = @(
    "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  foreach ($browser in $candidates) {
    if ($browser -and (Test-Path -LiteralPath $browser)) {
      Start-Process -FilePath $browser -ArgumentList @("--app=$Url", '--window-size=1440,900')
      return
    }
  }
  Start-Process $Url
}

function Invoke-LoggedStep {
  param([string]$Label, [string]$Command, [string]$LogPath)
  Write-Output "[AgentHub] $Label ..."
  New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'cmd.exe'
  $psi.Arguments = "/d /s /c $Command"
  $psi.WorkingDirectory = $RepoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = (-not $Foreground)
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if ($LogPath) {
    Set-Content -LiteralPath $LogPath -Value ($stdout + "`n" + $stderr) -Encoding UTF8
  }
  if ($proc.ExitCode -ne 0) {
    $tail = ($stderr + "`n" + $stdout).Trim()
    if ($tail.Length -gt 500) { $tail = $tail.Substring($tail.Length - 500) }
    throw "$Label 失败（退出码 $($proc.ExitCode)）。详情见 $LogPath`n`n$tail"
  }
}

try {
  # 1. Reuse already-running AgentHub instance only when host & auth mode match and -Rebuild was not requested
  $existingStatus = Get-AgentHubAuthStatus -Url $ProbeUrl
  if ($null -ne $existingStatus) {
    $wantAuth = (-not [string]::IsNullOrWhiteSpace($env:AGENTHUB_ACCESS_TOKEN)) -or (-not [string]::IsNullOrWhiteSpace($env:AGENTHUB_READONLY_TOKEN))
    $runningAuth = [bool]$existingStatus.enabled
    $recordedHost = $null
    if (Test-Path -LiteralPath $PidFile) {
      try {
        $prevMeta = Get-Content -LiteralPath $PidFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($prevMeta.port -eq $Port -and $prevMeta.host) { $recordedHost = [string]$prevMeta.host }
      } catch { }
    }
    $hostMismatch = ($null -ne $recordedHost -and $recordedHost -ne $HostAddr) -or ($Lan -and $recordedHost -ne '0.0.0.0')
    $authMismatch = ($wantAuth -ne $runningAuth)

    if ($Rebuild -or $hostMismatch -or $authMismatch) {
      Write-Output "[AgentHub] 检测到端口 $Port 存在配置不一致或待重建实例（Rebuild=$Rebuild, hostMismatch=$hostMismatch, authMismatch=$authMismatch），正在重启..."
      & (Join-Path $PSScriptRoot 'stop-agenthub.ps1') -Port $Port -Quiet
      Start-Sleep -Milliseconds 600
    } else {
      Write-Output "[AgentHub] 服务已在 $AppUrl 运行，直接复用并打开窗口。"
      if (-not $NoBrowser) { Open-AppWindow -Url $AppUrl }
      exit 0
    }
  }

  # 2. Guard against unrelated process occupying the port
  $occupiedPid = Get-ListeningPid -TargetPort $Port
  if ($occupiedPid) {
    $procName = (Get-Process -Id $occupiedPid -ErrorAction SilentlyContinue).ProcessName
    throw "端口 $Port 已被其他程序占用（PID: $occupiedPid, 进程: $procName）。请先释放端口，或使用 -Port 指定其他端口。"
  }

  # 3. Verify Node.js availability
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw "未找到 Node.js，请先安装 Node.js 20+ 并确保 node 在 PATH 中。"
  }
  $nodeExe = $nodeCmd.Source

  # 4. Ensure .env fallback, dependencies, Prisma client, SQLite schema (+ seed), and Next.js build
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.env')) -and [string]::IsNullOrWhiteSpace($env:DATABASE_URL)) {
    $env:DATABASE_URL = 'file:./dev.db'
  }
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules\next\dist\bin\next'))) {
    Invoke-LoggedStep -Label '安装项目依赖' -Command 'npm install --registry=https://registry.npmmirror.com' -LogPath $BuildLog
  }
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'src\generated\prisma'))) {
    Invoke-LoggedStep -Label '生成 Prisma Client' -Command 'npx prisma generate' -LogPath $BuildLog
  }
  $needsSeed = $false
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'dev.db'))) {
    Invoke-LoggedStep -Label '初始化本地 SQLite 数据库' -Command 'npx prisma db push' -LogPath $BuildLog
    $needsSeed = $true
  }
  if ($needsSeed -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'prisma\seed.ts'))) {
    try {
      Invoke-LoggedStep -Label '初始化预设智能体数据' -Command 'npx tsx prisma/seed.ts' -LogPath $BuildLog
    } catch {
      Write-Warning "预设智能体初始化跳过：$($_.Exception.Message)"
    }
  }
  if ($Rebuild -or -not (Test-Path -LiteralPath (Join-Path $RepoRoot '.next\BUILD_ID'))) {
    Invoke-LoggedStep -Label '构建生产版本 (npm run build)' -Command 'npm run build' -LogPath $BuildLog
  }

  $nextBin = Join-Path $RepoRoot 'node_modules\next\dist\bin\next'
  if (-not (Test-Path -LiteralPath $nextBin)) {
    throw "未找到 Next.js 启动入口：$nextBin"
  }

  if ($Lan -and -not $env:AGENTHUB_ACCESS_TOKEN) {
    Write-Warning '局域网模式（0.0.0.0）建议先设置 $env:AGENTHUB_ACCESS_TOKEN 以开启访问门禁。'
  }

  # 5. Foreground debug mode
  if ($Foreground) {
    Write-Output "[AgentHub] 前台启动中：$HostAddr`:$Port（Ctrl+C 停止）"
    Push-Location $RepoRoot
    try {
      & $nodeExe $nextBin start -H $HostAddr -p "$Port"
      exit $LASTEXITCODE
    } finally {
      Pop-Location
    }
  }

  # 6. Background silent launch via ShellExecute (bInheritHandles=FALSE) so the
  #    detached Next.js server never inherits caller stdout/stderr pipe handles.
  New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null
  $spawner = Join-Path $PSScriptRoot 'spawn-detached.mjs'
  if (-not (Test-Path -LiteralPath $spawner)) {
    throw "未找到后台启动器脚本：$spawner"
  }
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  $spawnProc = Start-Process `
    -FilePath $nodeExe `
    -ArgumentList @("`"$spawner`"", "`"$nextBin`"", $HostAddr, "$Port", "`"$OutLog`"", "`"$ErrLog`"", "`"$PidFile`"", "`"$RepoRoot`"") `
    -WorkingDirectory $RepoRoot `
    -WindowStyle Hidden `
    -PassThru
  $spawnDeadline = (Get-Date).AddSeconds(10)
  while (-not (Test-Path -LiteralPath $PidFile) -and (Get-Date) -lt $spawnDeadline) {
    if ($spawnProc.HasExited -and $spawnProc.ExitCode -ne 0) {
      throw "后台启动 AgentHub 失败（启动器退出码 $($spawnProc.ExitCode)）。"
    }
    Start-Sleep -Milliseconds 100
  }
  if (-not (Test-Path -LiteralPath $PidFile)) {
    throw "后台启动 AgentHub 超时（未生成 PID 文件：$PidFile）。"
  }
  $meta = Get-Content -LiteralPath $PidFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $serverPid = [int]$meta.pid

  # 7. Wait until /api/auth/status responds
  $deadline = (Get-Date).AddSeconds(30)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    if ($null -eq (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
      $errTail = if (Test-Path -LiteralPath $ErrLog) { (Get-Content -LiteralPath $ErrLog -Tail 20) -join "`n" } else { '' }
      Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
      throw "AgentHub 服务提前退出（PID $serverPid）。详情见 $ErrLog`n`n$errTail"
    }
    if (Test-AgentHubReady -Url $ProbeUrl) {
      $ready = $true
      break
    }
    Start-Sleep -Milliseconds 350
  }

  if (-not $ready) {
    throw "AgentHub 启动超时（30 秒内未响应 $ProbeUrl）。请查看日志：$ErrLog"
  }

  Write-Output "[AgentHub] 已启动（PID $serverPid）：$AppUrl"
  if (-not $NoBrowser) {
    Open-AppWindow -Url $AppUrl
  }
  exit 0
} catch {
  Show-ErrorNotice -Title 'AgentHub 启动失败' -Message $_.Exception.Message
  exit 1
}
