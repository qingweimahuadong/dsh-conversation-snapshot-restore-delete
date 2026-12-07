param([Parameter(Mandatory=$true)][string]$StateFile)

$ErrorActionPreference = 'SilentlyContinue'
try { $host.UI.RawUI.WindowTitle = 'DSH 还原进度' } catch { }
try { [Console]::CursorVisible = $false } catch { }

$width = 78
try { $width = [Math]::Max(72, [Console]::WindowWidth - 1) } catch { }

function Write-Line([string]$text) {
  if ($null -eq $text) { $text = '' }
  if ($text.Length -gt $width) { $text = $text.Substring(0, $width - 3) + '...' }
  Write-Host ($text.PadRight($width))
}

try { Clear-Host } catch { }
$started = Get-Date

while ($true) {
  $state = $null
  try {
    if (Test-Path -LiteralPath $StateFile) {
      $raw = [System.IO.File]::ReadAllText($StateFile, [System.Text.Encoding]::UTF8)
      if ($raw.Trim() -ne '') { $state = $raw | ConvertFrom-Json }
    }
  } catch { }

  $percent = 1
  $label = '正在准备…'
  $hold = 1500
  $current = ''
  if ($null -ne $state) {
    $current = [string]$state.current
    switch ([string]$state.phase) {
      'starting' { $percent = 3; $label = '正在关闭 DSH…' }
      'restoring' {
        $total = [int]$state.total
        $done = [int]$state.done
        if ($total -gt 0) { $percent = 5 + [int](88 * $done / $total) } else { $percent = 8 }
        $label = "正在恢复文件 $done / $total"
      }
      'finishing' { $percent = 95; $label = '正在启动 DSH…' }
      'complete' { $percent = 100; $label = '完成，DSH 正在打开' }
      'already-running' { $percent = 100; $label = 'DSH 已在运行，请重启它以加载还原后的数据'; $hold = 5000 }
      'launch-failed' { $percent = 100; $label = '还原完成，但 DSH 自动启动失败'; $hold = 5000 }
      'failed' { $percent = 100; $label = '还原失败'; $hold = 4000 }
      default { $percent = 1; $label = '正在准备…' }
    }
  }

  if ($percent -lt 0) { $percent = 0 }
  if ($percent -gt 100) { $percent = 100 }
  $filled = [int][Math]::Floor($percent * 36 / 100)
  $bar = ('#' * $filled) + ('-' * (36 - $filled))

  try { [Console]::SetCursorPosition(0, 0) } catch { }
  Write-Line 'DSH 备份还原'
  Write-Line ("[{0}] {1,3}%" -f $bar, $percent)
  Write-Line $label
  if ($current -ne '') { Write-Line ('当前: ' + $current) } else { Write-Line '' }
  Write-Line ''

  if ($percent -ge 100) {
    Start-Sleep -Milliseconds $hold
    break
  }
  if (((Get-Date) - $started).TotalMinutes -gt 15) {
    Write-Line '还原时间过长，请查看 restore.log'
    Start-Sleep -Milliseconds 3000
    break
  }
  Start-Sleep -Milliseconds 250
}

try { [Console]::CursorVisible = $true } catch { }
