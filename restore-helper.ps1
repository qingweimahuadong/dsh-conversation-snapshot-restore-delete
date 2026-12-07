param([Parameter(Mandatory=$true)][string]$ArgsFile)

$ErrorActionPreference = 'Stop'

try {
  Add-Type -Namespace Win32 -Name ConsoleWindow -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'@
  $consoleHandle = [Win32.ConsoleWindow]::GetConsoleWindow()
  if ($consoleHandle -ne [IntPtr]::Zero) { [void][Win32.ConsoleWindow]::ShowWindow($consoleHandle, 0) }
} catch { }

$cfg = Get-Content -LiteralPath $ArgsFile -Raw -Encoding UTF8 | ConvertFrom-Json
$log = $cfg.logPath
$progressPath = Join-Path (Split-Path -Parent $cfg.planPath) 'restore-progress.json'

function Write-Log([string]$m) {
  try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('o') + ' ' + $m) -Encoding UTF8 } catch { }
}

function Write-ProgressState([string]$phase, [int]$percent, [int]$done, [int]$total, [string]$current) {
  try {
    $payload = [ordered]@{
      phase = $phase
      percent = $percent
      done = $done
      total = $total
      current = $current
      updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    $json = $payload | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($progressPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

function Show-LaunchFailed([string]$why) {
  Write-Log ('launch failed: ' + $why)
  Write-ProgressState 'launch-failed' 100 0 0 'auto start failed'
  try { (New-Object -ComObject WScript.Shell).Popup('Restore finished, but DSH could not start automatically. Please open it manually.', 0, 'DSH Restore', 48) | Out-Null } catch { }
}

try {
  Set-Content -LiteralPath $cfg.armedPath -Value '1' -Encoding UTF8
  Write-Log 'armed'
  Write-ProgressState 'starting' 3 0 0 ''

  $progressScript = Join-Path $PSScriptRoot 'restore-progress.ps1'
  if (Test-Path -LiteralPath $progressScript) {
    try {
      $progressArgs = '-NoProfile -ExecutionPolicy Bypass -File "{0}" "{1}"' -f $progressScript, $progressPath
      Start-Process -FilePath 'powershell.exe' -ArgumentList $progressArgs -WindowStyle Normal | Out-Null
      Write-Log 'progress window started'
    } catch {
      Write-Log ('progress window failed: ' + $_.Exception.Message)
    }
  } else {
    Write-Log 'progress script missing'
  }

  Start-Sleep -Milliseconds 1500
  foreach ($p in @($cfg.mainPid, $cfg.hostPid)) {
    if ($p -and [int]$p -gt 0) {
      try { Stop-Process -Id ([int]$p) -Force -ErrorAction Stop; Write-Log ('killed ' + $p) }
      catch { Write-Log ('kill skip ' + $p) }
    }
  }

  Start-Sleep -Milliseconds 2000
  $env:ELECTRON_RUN_AS_NODE = '1'
  Write-ProgressState 'restoring' 5 0 0 ''
  try {
    $runnerArgs = '"{0}" "{1}"' -f $cfg.runner, $cfg.planPath
    Start-Process -FilePath $cfg.exe -ArgumentList $runnerArgs -Wait -WindowStyle Hidden
    Write-Log 'runner finished'
  } catch {
    Write-Log ('runner failed: ' + $_.Exception.Message)
  }
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

  Write-ProgressState 'finishing' 95 0 0 ''
  Start-Sleep -Milliseconds 800

  $exeName = [System.IO.Path]::GetFileNameWithoutExtension($cfg.exe)
  $existing = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue)
  if ($existing.Count -gt 0) {
    Write-Log ('already running: ' + (($existing | ForEach-Object { $_.Id }) -join ','))
    Start-Sleep -Milliseconds 1200
    Write-ProgressState 'already-running' 100 0 0 ''
  } else {
    try {
      $launched = Start-Process -FilePath $cfg.exe -WorkingDirectory (Split-Path -Parent $cfg.exe) -PassThru
      Write-Log ('launch requested pid ' + $launched.Id)
    } catch {
      Show-LaunchFailed $_.Exception.Message
    }

    if ($null -ne $launched) {
      $deadline = (Get-Date).AddSeconds(25)
      $found = @()
      while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $found = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue)
        if ($found.Count -gt 0) { break }
      }
      if ($found.Count -eq 0) {
        Show-LaunchFailed 'not detected within 25s'
      } else {
        Write-Log ('dsh detected: ' + (($found | ForEach-Object { $_.Id }) -join ','))
        Start-Sleep -Milliseconds 5000
        $still = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue)
        if ($still.Count -eq 0) {
          Show-LaunchFailed 'exited after launch'
        } else {
          Write-Log ('relaunched pid ' + (($still | ForEach-Object { $_.Id }) -join ','))
          Write-ProgressState 'complete' 100 0 0 ''
        }
      }
    }
  }
} catch {
  Write-Log ('fatal: ' + $_.Exception.Message)
  Write-ProgressState 'failed' 100 0 0 'restore failed'
  try { Start-Process -FilePath $cfg.exe } catch { }
}
