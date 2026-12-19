# ClipRead Stage 1 Part 4 - integration test driver (ASCII only)
# 1) copies product js/css into app/tests/reader (test webRoot)
# 2) runs deterministic unit tests (node)
# 3) launches host --readertest (real Edge App Mode, testMode)
# 4) drives clipboard content via event markers from the test page
# 5) blackhole scenario: temporary dead system proxy (HKCU), always restored
# 6) asserts collected events, writes part4-report.json
#
# NOTE: this driver never touches Win32 clipboard write APIs; it only uses the
# Set-Clipboard cmdlet (external "user" role), matching the product iron law.
$ErrorActionPreference = "Stop"

$appDir   = Split-Path -Parent $PSScriptRoot
$repo     = Split-Path -Parent $appDir
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"
$helper   = Join-Path $repo "tests\clip-locker.ps1"
$pageRoot = Join-Path $appDir "tests\reader"
$outDir   = Join-Path $env:TEMP "clipread-part4"

# ---------- 1. copy product assets into test webRoot ----------
New-Item -ItemType Directory (Join-Path $pageRoot "js")  -Force | Out-Null
New-Item -ItemType Directory (Join-Path $pageRoot "css") -Force | Out-Null
Copy-Item (Join-Path $appDir "web\js\rpc.js")     (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\reader.js")  (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\import.js")  (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\normalize.js") (Join-Path $pageRoot "js") -Force
Copy-Item (Join-Path $appDir "web\js\app.js")     (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\css\app.css")   (Join-Path $pageRoot "css") -Force

# ---------- 2. unit tests ----------
Write-Output "=== 2. deterministic unit tests (node) ==="
& node (Join-Path $appDir "tests\test-reader.js")
$unitOk = ($LASTEXITCODE -eq 0)
Write-Output "unit exit code: $LASTEXITCODE"

# ---------- 3. proxy helpers (blackhole without admin) ----------
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinINetP4 {
  [DllImport("wininet.dll", SetLastError = true)]
  public static extern bool InternetSetOption(IntPtr h, int opt, IntPtr buf, int len);
}
"@
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class P4Keys {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@

# Send a genuine Space key press to the ClipRead Edge window so the focused start
# button receives a real user gesture (speechSynthesis requires user activation).
function Send-StartSpace {
  $hwnd = [IntPtr]::Zero
  $procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
           Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }
  foreach ($pr in $procs) {
    $gp = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue
    if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) { $hwnd = $gp.MainWindowHandle; break }
  }
  if ($hwnd -eq [IntPtr]::Zero) { Write-Output "start-key: no Edge window found"; return $false }
  $fg = [P4Keys]::GetForegroundWindow()
  $pidFg = 0; $tidFg = [P4Keys]::GetWindowThreadProcessId($fg, [ref]$pidFg)
  $tidCur = [P4Keys]::GetCurrentThreadId()
  [P4Keys]::AttachThreadInput($tidCur, $tidFg, $true) | Out-Null
  try {
    [P4Keys]::SetForegroundWindow($hwnd) | Out-Null
  } finally {
    [P4Keys]::AttachThreadInput($tidCur, $tidFg, $false) | Out-Null
  }
  Start-Sleep -Milliseconds 150
  [P4Keys]::keybd_event(0x20, 0x39, 0, [UIntPtr]::Zero)      # VK_SPACE down
  Start-Sleep -Milliseconds 60
  [P4Keys]::keybd_event(0x20, 0x39, 2, [UIntPtr]::Zero)      # VK_SPACE up
  Write-Output "start-key: space sent to hwnd=$hwnd"
  return $true
}

$ikey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings"
$origEnable = $null
$origServer = $null
$origOverride = $null
try { $origEnable = (Get-ItemProperty -Path $ikey -Name ProxyEnable -ErrorAction SilentlyContinue).ProxyEnable } catch {}
try { $origServer = (Get-ItemProperty -Path $ikey -Name ProxyServer -ErrorAction SilentlyContinue).ProxyServer } catch {}
try { $origOverride = (Get-ItemProperty -Path $ikey -Name ProxyOverride -ErrorAction SilentlyContinue).ProxyOverride } catch {}
Write-Output "original proxy: enable=$origEnable server=$origServer override=$origOverride"

function Update-ProxyNotify {
  [WinINetP4]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
  [WinINetP4]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
}
function Set-DeadProxy {
  Set-ItemProperty -Path $ikey -Name ProxyServer -Value "10.255.255.1:8080"
  # keep loopback (host WS/HTTP) OUT of the dead proxy, otherwise the page loses its host
  Set-ItemProperty -Path $ikey -Name ProxyOverride -Value "<local>;127.0.0.1;localhost"
  Set-ItemProperty -Path $ikey -Name ProxyEnable -Value 1
  Update-ProxyNotify
  Write-Output "proxy -> dead (10.255.255.1:8080, bypass local)"
}
function Restore-Proxy {
  if ($null -ne $origServer) {
    Set-ItemProperty -Path $ikey -Name ProxyServer -Value $origServer
  }
  if ($null -ne $origOverride) {
    Set-ItemProperty -Path $ikey -Name ProxyOverride -Value $origOverride
  }
  $en = 0
  if ($origEnable -eq 1) { $en = 1 }
  Set-ItemProperty -Path $ikey -Name ProxyEnable -Value $en
  Update-ProxyNotify
  Write-Output "proxy restored (enable=$en)"
}

# ---------- 4. texts ----------
$runId = [guid]::NewGuid().ToString("N").Substring(0, 8)
function New-Sentences($prefix, $n) {
  $sb = ""
  for ($i = 1; $i -le $n; $i++) {
    # "!" is a sentence delimiter understood by reader.js splitSentences (ASCII-safe)
    $sb += ("Long text {0} sentence number {1:D2}! " -f $prefix, $i)
  }
  return $sb.Trim()
}
# unique per-run token prevents clipboard dedupe suppression across repeated runs
$textA  = "LONGA- $runId " + (New-Sentences "A" 20)
$textB  = "LONGB- $runId " + (New-Sentences "B" 15)
$textE  = "LONGE- $runId " + (New-Sentences "E" 12)
$textBH = "BH- $runId Black hole test sentence one! Black hole test sentence two!"
# 2026-12 requirement
$textOver = "OVER- $runId " + ("C" * 22985)
# 2026-12 UI refresh (S10 settings): exact char counts so limit checks are
# deterministic against the configured limit (6,000 > 5,000 rejected;
# 3,000 < 5,000 accepted). runId keeps them unique across runs (dedupe).
$textOver2 = "OVER2-$runId " + ("D" * 5985)   # exactly 6,000 chars
$textMid   = "MID-$runId "   + ("E" * 2987)   # exactly 3,000 chars
$textBig   = "BIG-$runId "   + ("F" * 7987)   # exactly 8,000 chars
# 2026-12 autoImport (S11): short unique texts; fixture asserts AIA-/AIC- prefixes
$textAiA = "AIA-$runId off-window clipboard text A"
$textAiB = "AIB-$runId off-window clipboard text B"
$textAiC = "AIC-$runId on-window clipboard text C"
# Stage A (S13): filter samples; fixture asserts MANUAL-/AUTO- prefixes, and that
# Markdown/URL markers are stripped while plain words remain.
$textStageAManual = "MANUAL-$runId **bold** text https://example.com/manual"
$textStageAAuto   = "AUTO-$runId **bold** https://example.com/auto"
# C 鎵?S15锛氶攣鍐?鏆傚仠鎺ㄩ€佷笌鎵嬪姩瀵煎叆鏂囨湰
$textStageCLock   = "CLCK-$runId locked auto broadcast text"
$textStageCPaused = "CPAU-$runId paused auto broadcast text"
$textStageCManual = "CMAN-$runId manual import text"
$textStageCEnd    = "CEND2-$runId natural end broadcast accepted"
# Phase 5 (S18): AutoAppend integration pushes
$textS18B = "S18B-$runId append B one! B two!"
$textS18C = "S18C-$runId append C one!"
$textS18D = "S18D-$runId stop inflight B one!"
$textS18E = "S18E-$runId clear inflight B one!"
$textS18F = "S18F-$runId manual play inflight B one!"

# ---------- 5. launch host --readertest ----------
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory $outDir -Force | Out-Null
$stdout = Join-Path $outDir "host-stdout.txt"
$stderr = Join-Path $outDir "host-stderr.txt"
$eventsPath = Join-Path $outDir "gesture-events.jsonl"

$proc = $null
try {
  Write-Output "=== 5. launching host --readertest ==="
  # PowerShell 5.1 Start-Process -PassThru does not expose ExitCode on this host,
  # so launch through .NET Process (redirects are small enough to read at exit).
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $pageRoot + '" "' + $outDir + '" --readertest'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  # Drain stdout/stderr IMMEDIATELY and asynchronously (see r2/run.ps1): logLine()
  # printf()s into the redirected pipe; if nobody reads it the ~4KB pipe buffer
  # fills and the host wedges inside printf/fflush (process never exits).
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  # ---------- 6. marker-driven clipboard/proxy actions ----------
  # S11 privacy evidence (design 2.1.1): read cumulative CLIP_READ counters from
  # host.log (testMode-only lines; content-free: path + n). 0 = no line yet.
  $hostLog = Join-Path $outDir "host.log"
  function Get-ClipReadN($kind) {
    $pat = "CLIP_READ path=$kind n="
    $last = 0
    if (Test-Path $hostLog) {
      foreach ($ln in (Get-Content $hostLog -Encoding UTF8 -ErrorAction SilentlyContinue)) {
        $i = $ln.IndexOf($pat)
        if ($i -ge 0) {
          $rest = $ln.Substring($i + $pat.Length)
          $num = ""
          foreach ($ch in $rest.ToCharArray()) {
            if ([char]::IsDigit($ch)) { $num += $ch } else { break }
          }
          if ($num) { $last = [int]$num }
        }
      }
    }
    return $last
  }
  $script:snapAuto1 = -1
  $script:snapAuto2 = -1
  $script:snapMan1  = -1
  $script:snapMan2  = -1
  # Windows clipboard can be briefly held by another process; retry with backoff
  # so a transient lock cannot abort the whole run.
  function Push-Clipboard($text) {
    for ($i = 0; $i -lt 20; $i++) {
      try {
        Set-Clipboard -Value $text
        if ($i -gt 0) { Write-Output "Set-Clipboard succeeded on attempt $($i + 1)" }
        return $true
      } catch {
        Start-Sleep -Milliseconds 100
      }
    }
    Write-Output "Set-Clipboard FAILED after 20 attempts"
    return $false
  }
  $actions = @{
    "start-ready"     = {
      for ($k = 0; $k -lt 8; $k++) {
        $sent = Send-StartSpace
        if (-not $sent) { Start-Sleep -Milliseconds 500; continue }
        Start-Sleep -Milliseconds 1500
        $started = $false
        if (Test-Path $eventsPath) {
          $started = [bool](Select-String -Path $eventsPath -Pattern '"scenario":"boot-ready"' -Quiet -ErrorAction SilentlyContinue)
        }
        if ($started) { break }
      }
    }
    "need-text-1"     = { $null = Push-Clipboard $textA }
    "need-text-2"     = { $null = Push-Clipboard $textB }
    "need-text-3"     = { $null = Push-Clipboard $textE }
    "bh-arm"          = { $null = Push-Clipboard $textBH; Start-Sleep -Milliseconds 500; Set-DeadProxy }
    "bh-restore-arm"  = { Restore-Proxy }
    "over-limit-arm"  = {
      # Use the external clipboard helper (outside app/): Set-Clipboard on a 23k
      # text can keep the clipboard locked/busy while the host reads, making the
      # update race-dependent. The helper writes the text and posts an update
      # while holding the clipboard briefly; the host's retry bridge then reads
      # the completed text deterministically (same mechanism as clip gate C2).
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textOver -HoldMs 30 2>&1
      Write-Output ("over-limit helper: " + ($out -join " "))
    }
    "settings-over-arm" = {
      # S10: 6,000-char text must be rejected as a whole under the new
      # 5,000 limit (host re-reads config.json at each check).
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textOver2 -HoldMs 30 2>&1
      Write-Output ("settings-over helper: " + ($out -join " "))
    }
    "settings-mid-arm"  = {
      # S10: 3,000-char text is within the 5,000 limit -> delivered, clears
      # the over state.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textMid -HoldMs 30 2>&1
      Write-Output ("settings-mid helper: " + ($out -join " "))
    }
    "settings-big-arm"  = {
      # S10: limit raised back to 20,000 first (page saved it), so this
      # 8,000-char text must be delivered and become the current text.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textBig -HoldMs 30 2>&1
      Write-Output ("settings-big helper: " + ($out -join " "))
    }
    "autoimport-off"    = {
      # S11: snapshot CLIP_READ counters before any S11 push, then push A
      # while autoImport=false (host must not read the clipboard at all).
      $script:snapAuto1 = Get-ClipReadN "auto"
      $script:snapMan1  = Get-ClipReadN "manual"
      Write-Output ("S11 snapshot@off: auto=" + $script:snapAuto1 + " manual=" + $script:snapMan1)
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textAiA -HoldMs 30 2>&1
      Write-Output ("autoimport A helper: " + ($out -join " "))
    }
    "autoimport-manual" = {
      # S11: fixture has just imported A via the button (manual path); push B
      # while the gate is still off (second negative evidence window).
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textAiB -HoldMs 30 2>&1
      Write-Output ("autoimport B helper: " + ($out -join " "))
    }
    "autoimport-on"     = {
      # S11: off-window fully settled (A pushed, manual import, B pushed all
      # done); snapshot again -- must equal snap1 -- then push C after re-enable.
      $script:snapAuto2 = Get-ClipReadN "auto"
      $script:snapMan2  = Get-ClipReadN "manual"
      Write-Output ("S11 snapshot@on: auto=" + $script:snapAuto2 + " manual=" + $script:snapMan2)
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textAiC -HoldMs 30 2>&1
      Write-Output ("autoimport C helper: " + ($out -join " "))
    }
    "stagea-manual-arm" = {
      # S13: autoImport is off -> host ignores the update; the fixture then
      # clicks Import so clip.read (manual delivery) fetches this filtered text.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textStageAManual -HoldMs 30 2>&1
      Write-Output ("stagea manual helper: " + ($out -join " "))
    }
    "stagea-push-both-arm" = {
      # S13: autoImport back on, both filters on -> automatic broadcast path.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textStageAAuto -HoldMs 30 2>&1
      Write-Output ("stagea auto helper: " + ($out -join " "))
    }
    "stagec-lock-arm" = {
      # S15: AutoLock on + playing -> this auto broadcast must be discarded.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textStageCLock -HoldMs 30 2>&1
      Write-Output ("stagec lock helper: " + ($out -join " "))
    }
    "stagec-over-arm" = {
      # S15: AutoLock on + playing + oversized text -> discarded before tooLong handling.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textOver -HoldMs 30 2>&1
      Write-Output ("stagec over helper: " + ($out -join " "))
    }
    "stagec-paused-arm" = {
      # S15: AutoLock on + paused -> also discarded.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textStageCPaused -HoldMs 30 2>&1
      Write-Output ("stagec paused helper: " + ($out -join " "))
    }
    "stagec-end-arm" = {
      # S15: task ended naturally -> this broadcast must be accepted (lock released).
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textStageCEnd -HoldMs 30 2>&1
      Write-Output ("stagec end helper: " + ($out -join " "))
    }
    "stagec-manual-arm" = {
      # S15: locked manual import -> targeted delivery must be exempt and hand over A->B.
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textStageCManual -HoldMs 30 2>&1
      Write-Output ("stagec manual helper: " + ($out -join " "))
    }
    "s18-push-b" = {
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textS18B -HoldMs 30 2>&1
      Write-Output ("s18 B helper: " + ($out -join " "))
    }
    "s18-push-c" = {
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textS18C -HoldMs 30 2>&1
      Write-Output ("s18 C helper: " + ($out -join " "))
    }
    "s18-push-d" = {
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textS18D -HoldMs 30 2>&1
      Write-Output ("s18 D helper: " + ($out -join " "))
    }
    "s18-push-e" = {
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textS18E -HoldMs 30 2>&1
      Write-Output ("s18 E helper: " + ($out -join " "))
    }
    "s18-push-f" = {
      $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper -Action hold -Text $textS18F -HoldMs 30 2>&1
      Write-Output ("s18 F helper: " + ($out -join " "))
    }
  }
  $done = @{}
  $deadline = (Get-Date).AddSeconds(540)
  while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
    if (Test-Path $eventsPath) {
      foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
        if (-not $ln.Trim()) { continue }
        $sc = $null
        try { $sc = ($ln | ConvertFrom-Json).scenario } catch { continue }
        if ($sc -and $actions.ContainsKey($sc) -and -not $done.ContainsKey($sc)) {
          $done[$sc] = $true
          Write-Output "action: $sc"
          try { & $actions[$sc] }
          catch { Write-Output "action $sc threw: $($_.Exception.Message)" }
        }
      }
    }
    Start-Sleep -Milliseconds 250
  }

  # ---------- 7. wait for host exit ----------
  if (-not $proc.WaitForExit(180000)) {
    Write-Output "TIMEOUT: host did not exit; killing"
    try { Stop-Process -Id $proc.Id -Force } catch {}
    Start-Sleep -Seconds 1
    $proc.WaitForExit(10000) | Out-Null
  }
  $exitCode = $proc.ExitCode
  Set-Content -Path $stdout -Value $stdoutTask.Result -Encoding UTF8
  Set-Content -Path $stderr -Value $stderrTask.Result -Encoding UTF8
  Write-Output "host exit code: $exitCode"
}
finally {
  Restore-Proxy
  if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
}

# ---------- 8. parse events + assertions ----------
$events = @()
if (Test-Path $eventsPath) {
  foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
    if (-not $ln.Trim()) { continue }
    try { $events += ($ln | ConvertFrom-Json) } catch {}
  }
}
Write-Output "events collected: $($events.Count)"
function Get-Ev($scenario) {
  $events | Where-Object { $_.scenario -eq $scenario } | Select-Object -Last 1
}
# Chinese needle via char codes (ASCII-only script): "network unavailable"
$needleNet = [string][char]0x7F51 + [char]0x7EDC + [char]0x4E0D + [char]0x53EF + [char]0x7528
# UI language may be en (config.uiLang) - accept the English wording too
$needleNetEn = "Network unavailable"

$checks = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
  [void]$checks.Add([pscustomobject]@{ name = $name; ok = $ok; detail = [string]$detail })
  if ($ok) { Write-Output ("PASS: " + $name) }
  else     { Write-Output ("FAIL: " + $name + " -- " + $detail) }
}

$ev = Get-Ev "boot-ready"
Check "boot: page ready (ws connected + reader)" ($ev -and $ev.connected -eq $true -and $ev.hasReader -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-config-race"
Check "S13 race: stale config.get cannot roll back a switch clicked before it resolved" `
  ($ev -and $ev.held -eq $true -and $ev.staleFalse -eq $true -and `
   $ev.clickedBefore -eq $true -and $ev.hostSavedBefore -eq $true -and `
   $ev.loaded -eq $true -and $ev.stateKept -eq $true -and $ev.uiKept -eq $true -and `
   $ev.hostKept -eq $true -and $ev.restoredOff -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "no-autoplay-baseline"
Check "no autoplay: zero speak before first click" ($ev -and [int]$ev.speakCalls -eq 0) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "text-arrived-1"
Check "clipboard input: text delivered to page" ($ev -and $ev.got -eq $true) ($ev | ConvertTo-Json -Compress)
Check "S1 status bar: char count matches text length + ETA format" `
  ($ev -and $ev.countOk -eq $true -and $ev.etaOk -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "cold-start-first-click"
Check "S1 cold-start first click -> onstart" ($ev -and $ev.onstart -eq $true -and [int]$ev.speakDelta -eq 1 -and $ev.state -eq "playing") ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "clipboard-replace-stops"
Check "S2 clipboard replace stops old reading" ($ev -and $ev.got -eq $true -and $ev.stopped -eq $true) ($ev | ConvertTo-Json -Compress)
Check "S2 stale callback observed (old rev)" ($ev -and [int]$ev.staleDelta -ge 1) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "replace-click-starts"
Check "S2 new task click -> onstart" ($ev -and $ev.onstart -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "pause-resume-no-double"
Check "S3a pause/resume: no duplicate speak/onstart" ($ev -and $ev.paused -eq $true -and $ev.resumed -eq $true -and [int]$ev.speakDelta -eq 0 -and [int]$ev.onstartDelta -eq 0) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "pause-resume-in-window"
Check "S3b pause/resume in 100ms window: speak=1 onstart=1" ($ev -and $ev.onstart -eq $true -and [int]$ev.speakDelta -eq 1 -and [int]$ev.onstartDelta -eq 1) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "play-50ms-stop"
Check "S4 play->50ms->stop: no restart/submit" ($ev -and [int]$ev.speakDelta -eq 0 -and [int]$ev.onstartDelta -eq 0 -and $ev.state -eq "idle") ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "play-storm-x5"
Check "S5 rapid x5 play: only last task submits and starts" ($ev -and [int]$ev.speakDelta -eq 1 -and [int]$ev.onstartDelta -eq 1) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "long-text-continuous"
Check "S6 long text: 12 sentences continuous" ($ev -and $ev.done -eq $true -and [int]$ev.speakDelta -eq 12 -and [int]$ev.onendDelta -eq 12 -and [int]$ev.onerrorDelta -eq 0) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "bh-voice"
Check "S7 online voice selected before blackhole" ($ev -and $ev.hadOnline -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "blackhole-error"
Check "S7 blackhole -> onerror state" ($ev -and $ev.err -eq $true -and [int]$ev.onerrorDelta -ge 1) ($ev | ConvertTo-Json -Compress)
Check "S7 UI shows network unavailable" ($ev -and (([string]$ev.uiText).Contains($needleNet) -or ([string]$ev.uiText).Contains($needleNetEn))) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "blackhole-recovered"
Check "S7 network restored -> click -> onstart" ($ev -and $ev.onstart -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "params-rate"
Check "S8 rate applied + persisted" ($ev -and [double]$ev.uiRate -eq 1.5 -and [double]$ev.savedRate -eq 1.5) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "params-voice"
$voiceOk = $false
if ($ev -and $ev.selected) { $voiceOk = ([string]$ev.savedURI -eq [string]$ev.selected) }
Check "S8 voice applied + persisted" ($ev -and $voiceOk) ($ev | ConvertTo-Json -Compress)

$evOl = Get-Ev "over-limit"
Check "S9 over-limit: 23000-char clipboard rejected -> status 23,000/20,000 + over 3,000, text unchanged" `
  ($evOl -and $evOl.shown -eq $true -and $evOl.countOk -eq $true -and $evOl.overOk -eq $true -and `
   $evOl.hintOk -eq $true -and $evOl.etaHidden -eq $true -and $evOl.textUnchanged -eq $true) `
  ($evOl | ConvertTo-Json -Compress)

# ---- S10: settings dialog (2026-12 UI refresh) ----
$ev = Get-Ev "settings-dialog"
Check "S10 dialog: prefill 20,000, invalid inputs blocked, Esc discards, at-limit ETA format + linked" `
  ($ev -and $ev.opened -eq $true -and $ev.prefill -eq "20000" -and $ev.etaFmt -eq $true -and `
   $ev.invalidErr -eq $true -and $ev.invalidErr2 -eq $true -and $ev.invalidBlocked -eq $true -and `
   $ev.escClosed -eq $true -and $ev.escKept -eq $true -and `
   $ev.reopenPrefill -eq "20000" -and $ev.etaLinked -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-dialog"
Check "S10 save 5,000: persisted to config + denominator switched + dialog closed" `
  ($ev -and $ev.closedAfterSave -eq $true -and $ev.denom5k -eq $true -and $ev.saved5k -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-over"
Check "S10 over-limit at 5,000: 6,000-char input rejected as whole (6,000/5,000 + over 1,000, text kept)" `
  ($ev -and $ev.shown -eq $true -and $ev.state -eq "over" -and $ev.overOk -eq $true -and `
   $ev.textUnchanged -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-mid"
Check "S10 valid 3,000-char text under new limit delivered + over state cleared" `
  ($ev -and $ev.ok -eq $true -and $ev.countOk -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-big"
Check "S10 raise to 20,000 + 8,000-char text delivered (count 8,000/20,000)" `
  ($ev -and $ev.raiseDenomOk -eq $true -and $ev.bigOk -eq $true -and $ev.countOk -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-lower"
Check "S10 lower limit to 5,000: 8,000 text kept, reading disabled, over-edit hint" `
  ($ev -and $ev.state -eq "over" -and $ev.hintOk -eq $true -and $ev.playDisabled -eq $true -and `
   $ev.countOk -eq $true -and [int]$ev.textLen -eq 8000) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-edit"
Check "S10 edit back within limit: over cleared, reading re-enabled, text applied" `
  ($ev -and $ev.state -eq "normal" -and $ev.playEnabled -eq $true -and $ev.countOk -eq $true -and `
   $ev.textOk -eq $true -and $ev.overCleared -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "settings-restore"
Check "S10 restore 20,000: status normal, reading enabled, persisted" `
  ($ev -and $ev.state -eq "normal" -and $ev.countOk -eq $true -and $ev.playEnabled -eq $true -and `
   $ev.saved -eq $true) ($ev | ConvertTo-Json -Compress)

# ---- S11: auto-import gate (Stage 2 autoImport; Stage A moved to main window) ----
$ev = Get-Ev "autoimport-off"
Check "S11 off: main switch prefill on, toggled off, persisted, no dialog switch" `
  ($ev -and $ev.mainSwitchVisible -eq $true -and $ev.prefillOn -eq $true -and `
   $ev.notInDialog -eq $true -and $ev.toggledOff -eq $true -and `
   $ev.savedOff -eq $true -and $ev.stateOff -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "autoimport-manual"
Check "S11 off: push A not delivered; manual import button delivers A" `
  ($ev -and $ev.aNotDelivered -eq $true -and $ev.manualDelivered -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "autoimport-still-off"
Check "S11 off: push B not delivered, text stays A" `
  ($ev -and $ev.bNotDelivered -eq $true) ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "autoimport-on"
Check "S11 on: reopen shows off, toggled on, persisted, state on" `
  ($ev -and $ev.reopenOff -eq $true -and $ev.savedOn -eq $true -and $ev.stateOn -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "autoimport-done"
Check "S11 on: push C auto-delivered" `
  ($ev -and $ev.cDelivered -eq $true) ($ev | ConvertTo-Json -Compress)

# ---- S13: Stage A main-window text-processing switches + filters ----
$ev = Get-Ev "stagea-layout"
Check "S13 layout: 3 switches in main window, filters default off, basic-clean note has no switch" `
  ($ev -and $ev.panelVisible -eq $true -and $ev.threeSwitches -eq $true -and `
   $ev.notInSettings -eq $true -and $ev.defaults -eq $true -and `
   $ev.basicNoteNoSwitch -eq $true -and $ev.cfgDefaults -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-off-paste-drop"
Check "S13 autoImport off: paste/drop still work; basic cleanup always on; raw drop unchanged when filters off" `
  ($ev -and $ev.autoOffClicked -eq $true -and $ev.basicCleanAlways -eq $true -and `
   $ev.dropRawUnchanged -eq $true -and $ev.stillAutoOff -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-filters-on"
Check "S13 filters persist independently; paste/drop filtered while autoImport stays off" `
  ($ev -and $ev.mdOnly -eq $true -and $ev.mdOnlyFiltered -eq $true -and $ev.both -eq $true -and `
   $ev.pasteFiltered -eq $true -and $ev.dropFiltered -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-manual"
Check "S13 manual import filtered with autoImport off; textarea/state synced" `
  ($ev -and $ev.delivered -eq $true -and $ev.filtered -eq $true -and `
   $ev.syncTextarea -eq $true -and $ev.autoStillOff -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-auto"
Check "S13 auto broadcast filtered; textarea, count, and reading text all synced" `
  ($ev -and $ev.autoOnAgain -eq $true -and $ev.delivered -eq $true -and `
   $ev.filtered -eq $true -and $ev.textareaSync -eq $true -and `
   $ev.countSync -eq $true -and $ev.readingSync -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-restore"
Check "S13 restore: filters toggled off and persisted; autoImport remains on" `
  ($ev -and $ev.mdOff -eq $true -and $ev.urlsOff -eq $true -and $ev.persisted -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-label-clicks"
Check "S13 label clicks: all 3 labels toggle state/UI/Host with one single-field save each" `
  ($ev -and $ev.mdOn -eq $true -and $ev.urlsOn -eq $true -and `
   $ev.autoOff -eq $true -and $ev.autoOnAgain -eq $true -and `
   $ev.mdOff -eq $true -and $ev.urlsOff -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-merge"
Check "S13 config merge: saving maxInputChars keeps filters; toggling filters keeps maxInputChars" `
  ($ev -and $ev.filtersOnBase -eq $true -and $ev.maxSavedKeepsFilters -eq $true -and `
   $ev.filterChangeKeepsMax -eq $true -and $ev.secondFilterKeepsMax -eq $true -and `
   $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagea-live-unchanged"
Check "S13 live: toggling filters while playing leaves text, textarea and reader task unchanged" `
  ($ev -and $ev.textSet -eq $true -and $ev.playing -eq $true -and `
   $ev.mdOn -eq $true -and $ev.urlsOn -eq $true -and `
   $ev.textUnchanged -eq $true -and $ev.readerUnchanged -eq $true -and `
   $ev.persisted -eq $true -and $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

# ---- S15: C 鎵?AutoLock 涓㈠純闂?/ 鏆傚仠閿佸畾 / 鎵嬪姩瀵煎叆浜ゆ帴 / Paste 鏇挎崲 ----
$ev = Get-Ev "stagec-lock"
Check "S15 AutoLock playing: auto broadcast discarded (event observed, text/task/discard count)" `
  ($ev -and $ev.lockOn -eq $true -and $ev.lockEventOk -eq $true -and `
   $ev.runIdOk -eq $true -and $ev.lockTextSame -eq $true -and `
   $ev.lockTaskSame -eq $true -and $ev.lockDiscard -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-over"
Check "S15 locked oversized broadcast: discarded before tooLong, no over-limit state" `
  ($ev -and $ev.overEventOk -eq $true -and $ev.overIsolationOk -eq $true -and `
   $ev.overTextSame -eq $true -and $ev.overNotSet -eq $true -and `
   $ev.overDiscard -eq $true -and $ev.overTaskSame -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-paused"
Check "S15 AutoLock paused: auto broadcast discarded; paused token preserved" `
  ($ev -and $ev.pausedEventOk -eq $true -and $ev.pausedReady -eq $true -and `
   $ev.pausedStill -eq $true -and $ev.pausedTextSame -eq $true -and `
   $ev.pausedTaskSame -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-manual"
Check "S15 locked manual import: delivered; old task inactive; new task locked" `
  ($ev -and $ev.manualEventOk -eq $true -and $ev.manualDelivered -eq $true -and `
   $ev.manualOldInactive -eq $true -and $ev.manualNewLocked -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-paste"
Check "S15 locked paste: text replaced, task cleared, reading stopped, no autoplay" `
  ($ev -and $ev.pasteReplaced -eq $true -and $ev.pasteTaskCleared -eq $true -and `
   $ev.pasteStopped -eq $true -and $ev.pasteNoSpeak -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-drop"
Check "S15 locked drop: text replaced, old task terminated, no autoplay" `
  ($ev -and $ev.dropWasPlaying -eq $true -and $ev.dropReplaced -eq $true -and `
   $ev.dropTaskCleared -eq $true -and $ev.dropStopped -eq $true -and `
   $ev.dropNoSpeak -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-end"
Check "S15 natural end: lock released; subsequent auto broadcast accepted" `
  ($ev -and $ev.endReached -eq $true -and $ev.endEventOk -eq $true -and `
   $ev.endAccepted -eq $true -and $ev.endNoTask -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "stagec-restore"
Check "S15 restore: AutoLock and timely voice off and persisted" `
  ($ev -and $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

# ---- S17 (Phase 1): autoAppend / clearAfterRead config + UI ----
$ev = Get-Ev "phase1-layout"
Check "S17 layout: autoAppend main switch, clearAfterRead in dialog, defaults off" `
  ($ev -and $ev.mainSwitch -eq $true -and $ev.lockSwitch -eq $true -and `
   $ev.clearInDialog -eq $true -and $ev.clearNotInPanel -eq $true -and `
   $ev.defaults -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "phase1-append-on"
Check "S17 mutex: enabling autoAppend disables autoLock and persists both" `
  ($ev -and $ev.appendOn -eq $true -and $ev.appendUi -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "phase1-lock-on"
Check "S17 mutex: enabling autoLock disables autoAppend and persists both" `
  ($ev -and $ev.lockOn -eq $true -and $ev.lockUi -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "phase1-clear"
Check "S17 clearAfterRead: dialog switch persists independently" `
  ($ev -and $ev.clearSaved -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "phase1-restore"
Check "S17 restore: autoAppend/autoLock/clearAfterRead off and persisted" `
  ($ev -and $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

# ---- S18 (Phase 5): AutoAppend integration ----
$ev = Get-Ev "s18-fifo"
Check "S18 FIFO: observed A->B->C, both via append, queue drained" `
  ($ev -and $ev.fifoAPlay -eq $true -and $ev.bQueued -eq $true -and `
   $ev.bStarted -eq $true -and $ev.cQueued -eq $true -and $ev.cStarted -eq $true -and `
   $ev.fifoSeq -eq "A,B,C" -and $ev.fifoSeqOk -eq $true -and `
   $ev.fifoBOrigin -eq $true -and $ev.fifoCOrigin -eq $true -and `
   $ev.fifoBQueueAfter -eq $true -and $ev.fifoCQueueAfter -eq $true -and `
   $ev.fifoQueueEmpty -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s18-stop-inflight"
Check "S18 Stop during B acquire: session cleared, late held not committed" `
  ($ev -and $ev.stopHeld -eq $true -and $ev.stopCleared -eq $true -and `
   $ev.stopLateNotCommitted -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s18-clear-inflight"
Check "S18 Clear during B acquire: text/session cleared, late held not committed" `
  ($ev -and $ev.clearHeld -eq $true -and $ev.clearNow -eq $true -and `
   $ev.clearLateNotCommitted -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s18-play-inflight"
Check "S18 manual Play during B acquire: same-session queue kept, B late not committed" `
  ($ev -and $ev.playHeld -eq $true -and $ev.playManual -eq $true -and `
   $ev.playQueueKept -eq $true -and $ev.playSessionKept -eq $true -and `
   $ev.playLateNotCommitted -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s18-clear-after-read"
Check "S18 clearAfterRead: natural end + empty queue + no edit -> text cleared" `
  ($ev -and $ev.carPlay -eq $true -and $ev.carEnded -eq $true -and `
   $ev.carCleared -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s18-restore"
Check "S18 restore: autoAppend/clearAfterRead off, text/session empty" `
  ($ev -and $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s18-hold-cleanup"
Check "S18 hold cleanup: no unresolved acquire stub left behind" `
  ($ev -and $ev.holdCleanupOk -eq $true -and $ev.holdEntered -eq $true) `
  ($ev | ConvertTo-Json -Compress)

# ---- S19 (UI-2B/UI-2C): settings transaction state machine ----
$ev = Get-Ev "s19-1"
Check "S19-1 main switch failure: rollback + R-F1 feedback shown (zh or en)" `
  ($ev -and $ev.baselineOff -eq $true -and $ev.rolledBack -eq $true -and `
   $ev.uiRolledBack -eq $true -and $ev.fbShown -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s19-2"
Check "S19-2 settings mutex: five switches disabled while open, enabled after close" `
  ($ev -and $ev.open -eq $true -and $ev.disabledAll -eq $true -and `
   $ev.closed -eq $true -and $ev.enabledAll -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s19-3"
Check "S19-3 language transaction: draft only -> Save switches/persists -> Cancel keeps" `
  ($ev -and $ev.ctlFound -eq $true -and $ev.stateUnchanged -eq $true -and `
   $ev.skeletonKept -eq $true -and $ev.dialogOpen -eq $true -and `
   $ev.langSwitched -eq $true -and $ev.skeletonRebuilt -eq $true -and `
   $ev.persisted -eq $true -and $ev.cancelKeeps -eq $true -and $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s19-4"
Check "S19-4 dual language entry: header button persists, blocked while dialog open" `
  ($ev -and $ev.clicked -eq $true -and $ev.built -eq $true -and `
   $ev.oneSingleSet -eq $true -and $ev.persisted -eq $true -and `
   $ev.guarded -eq $true -and $ev.noSetWhileOpen -eq $true -and $ev.restored -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "s19-5"
Check "S19-5 rapid clicks: exactly 3 single-field sets, state/config/UI consistent" `
  ($ev -and $ev.baselineOff -eq $true -and [int]$ev.setCount -eq 3 -and `
   $ev.eachSingle -eq $true -and $ev.stateMatchesCfg -eq $true -and `
   $ev.uiMatches -eq $true -and $ev.restoredOff -eq $true) `
  ($ev | ConvertTo-Json -Compress)

# Host-side privacy evidence (design 2.1.1): CLIP_READ counters from host.log.
$finalAuto = Get-ClipReadN "auto"
$finalMan  = Get-ClipReadN "manual"
Check "S11 host: zero auto clipboard reads across off window (A+B pushes)" `
  ($script:snapAuto1 -ge 0 -and $script:snapAuto2 -eq $script:snapAuto1) `
  ("snap1=" + $script:snapAuto1 + " snap2=" + $script:snapAuto2 + " final=" + $finalAuto)
Check "S11 host: auto reads resumed after re-enable (C push)" `
  ($script:snapAuto2 -ge 0 -and $finalAuto -gt $script:snapAuto2) `
  ("snap2=" + $script:snapAuto2 + " final=" + $finalAuto)
Check "S11 host: exactly one manual read in S11 off window; S13 and S15 add exactly one each" `
  ($script:snapMan1 -ge 0 -and $script:snapMan2 -eq ($script:snapMan1 + 1) -and `
   $finalMan -eq ($script:snapMan2 + 2)) `
  ("man1=" + $script:snapMan1 + " man2=" + $script:snapMan2 + " final=" + $finalMan + " (+S13 +S15)")

$ev = Get-Ev "done"
Check "session completed (test.done)" ($ev -ne $null) ""

# ---------- 9. process cleanup ----------
Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# ---------- 10. write report ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = "FAIL"
if ($unitOk -and $pass -eq $total -and $exitCode -eq 0) { $overall = "PASS" }

$report = [pscustomobject]@{
  stage    = "1-part4"
  overall  = $overall
  unitOk   = $unitOk
  exitCode = $exitCode
  pass     = $pass
  total    = $total
  checks   = $checks
}
$report | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $outDir "part4-report.json") -Encoding UTF8
Write-Output ""
Write-Output ("PART4 OVERALL: " + $overall + " (unit=" + $unitOk + ", checks " + $pass + "/" + $total + ", exit=" + $exitCode + ")")

if ($overall -ne "PASS") { exit 5 }
exit 0
