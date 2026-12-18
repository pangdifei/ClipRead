# ClipRead B2-B5 specialized gate driver (ASCII only)
#
# Scope: test infrastructure only.
#   1) stage the page + product js/css into a unique temp webRoot (never the repo)
#   2) launch host --readertest with that webRoot
#   3) wait for the suite start marker, inject a real gesture, wait for test.done
#   4) assert the suite-specific checks, archive raw artifacts under a unique runId
#   5) never delete another run's evidence
#
# No product file is modified. Serial execution is required: Edge profile cleanup
# is profile-wide, not runId-scoped.
param(
  [ValidateSet("b2", "b3", "b4", "b5")]
  [string]$Suite = "b2"
)
$ErrorActionPreference = "Stop"

$pageRoot = $PSScriptRoot
$appDir   = Split-Path -Parent (Split-Path -Parent $pageRoot)   # ...\app
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"

# Unique per run: never delete or overwrite another run's evidence/events.
$runId    = (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ([guid]::NewGuid().ToString("N").Substring(0, 8))
$outDir   = Join-Path $env:TEMP ("clipread-autolock-" + $runId)
$webRoot  = Join-Path $outDir "web"
$evidence = Join-Path $outDir "evidence"

$isB3        = ($Suite -eq "b3")
$isB4        = ($Suite -eq "b4")
$isB5        = ($Suite -eq "b5")
$pageFile    = if ($isB5) { "b5.html" } elseif ($isB4) { "b4.html" } elseif ($isB3) { "b3.html" } else { "index.html" }
$startReady  = if ($isB5) { "b5-start-ready" } elseif ($isB4) { "b4-start-ready" } elseif ($isB3) { "b3-start-ready" } else { "b2-start-ready" }
$startClick  = if ($isB5) { "b5-start-click" } elseif ($isB4) { "b4-start-click" } elseif ($isB3) { "b3-start-click" } else { "b2-start-click" }
$doneMarker  = if ($isB5) { "b5-done" } elseif ($isB4) { "b4-done" } elseif ($isB3) { "b3-done" } else { "b2-done" }
$stageName   = if ($isB5) { "2B-autolock-B5" } elseif ($isB4) { "2B-autolock-B4" } elseif ($isB3) { "2B-autolock-B3" } else { "2B-autolock-B2" }
$reportName  = if ($isB5) { "autolock-b5-report.json" } elseif ($isB4) { "autolock-b4-report.json" } elseif ($isB3) { "autolock-b3-report.json" } else { "autolock-b2-report.json" }

if (-not (Test-Path $exe)) {
  # Do not exit early: the run still produces a standardized failure report.
  Write-Output "WARN: host binary not found: $exe (build first)"
}

# ---------- 0. win32 helper: real gesture for the start button ----------
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class B2Win {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

function Find-EdgeHwnd {
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
             Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' })
  foreach ($pr in $procs) {
    $gp = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue
    if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) { return $gp.MainWindowHandle }
  }
  return [IntPtr]::Zero
}

function Send-StartSpace {
  $hwnd = Find-EdgeHwnd
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  $fg = [B2Win]::GetForegroundWindow()
  $pidFg = 0
  $tidFg = [B2Win]::GetWindowThreadProcessId($fg, [ref]$pidFg)
  $tidCur = [B2Win]::GetCurrentThreadId()
  [void][B2Win]::AttachThreadInput($tidCur, $tidFg, $true)
  [void][B2Win]::ShowWindow($hwnd, 9)
  try { [void][B2Win]::SetForegroundWindow($hwnd) }
  finally { [void][B2Win]::AttachThreadInput($tidCur, $tidFg, $false) }
  Start-Sleep -Milliseconds 150
  [B2Win]::keybd_event(0x20, 0x39, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [B2Win]::keybd_event(0x20, 0x39, 2, [UIntPtr]::Zero)
  return $true
}

function Send-StartClick {
  $hwnd = Find-EdgeHwnd
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  [void][B2Win]::ShowWindow($hwnd, 9)
  try { [void][B2Win]::SetForegroundWindow($hwnd) } catch {}
  Start-Sleep -Milliseconds 150
  $r = New-Object B2Win+RECT
  if (-not [B2Win]::GetWindowRect($hwnd, [ref]$r)) { return $false }
  $x = [int](($r.Left + $r.Right) / 2)
  $y = [int](($r.Top + $r.Bottom) / 2)
  [void][B2Win]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 60
  [B2Win]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [B2Win]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  return $true
}

function Test-Marker([string]$marker) {
  if (-not (Test-Path $eventsPath)) { return $false }
  return [bool](Select-String -Path $eventsPath -Pattern ('"scenario":"' + $marker + '"') -Quiet -ErrorAction SilentlyContinue)
}

# ---------- 1. preflight: residual Edge on the ClipRead test profile ----------
$residual = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
              Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' })
if ($residual.Count -gt 0) {
  Write-Output "preflight: killing $($residual.Count) residual profile Edge process(es)"
  $residual | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }
  Start-Sleep -Seconds 2
}

$stdout = Join-Path $outDir "host-stdout.txt"
$stderr = Join-Path $outDir "host-stderr.txt"
$eventsPath = Join-Path $outDir "gesture-events.jsonl"

$proc = $null
$stdoutTask = $null
$stderrTask = $null
$exitCode = $null
$hostExitConfirmed = $false
$launchError = $null

try {
  # ---------- 2. stage page + product assets into this run's temp webRoot ----------
  New-Item -ItemType Directory $outDir -Force | Out-Null
  New-Item -ItemType Directory (Join-Path $webRoot "js")  -Force | Out-Null
  New-Item -ItemType Directory (Join-Path $webRoot "css") -Force | Out-Null
  Copy-Item (Join-Path $pageRoot $pageFile)        (Join-Path $webRoot "index.html") -Force
  Copy-Item (Join-Path $appDir "web\js\rpc.js")       (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\reader.js")    (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\import.js")    (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\normalize.js") (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\app.js")       (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\css\app.css")     (Join-Path $webRoot "css") -Force

  # ---------- 3. launch host --readertest ----------
  Write-Output ("=== launching host --readertest (AUTOLOCK-" + $Suite.ToUpper() + " gate, run " + $runId + ") ===")
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $webRoot + '" "' + $outDir + '" --readertest'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  # Real gesture for the suite start button.
  $readyDeadline = (Get-Date).AddSeconds(20)
  while (-not $proc.HasExited -and (Get-Date) -lt $readyDeadline -and -not (Test-Marker $startReady)) {
    Start-Sleep -Milliseconds 100
  }
  if (Test-Marker $startReady) {
    for ($k = 0; $k -lt 15; $k++) {
      if (Test-Marker $startClick) { break }
      $sentKey = Send-StartSpace
      if (-not (Test-Marker $startClick)) { $sentClick = Send-StartClick } else { $sentClick = $false }
      Write-Output ("start attempt " + ($k + 1) + ": key=" + $sentKey + " click=" + $sentClick)
      Start-Sleep -Milliseconds 400
    }
  }

  $deadline = (Get-Date).AddSeconds(60)
  while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
  }
  if (-not $proc.HasExited) {
    Write-Output "TIMEOUT: host did not exit within 60s; killing"
    try { Stop-Process -Id $proc.Id -Force } catch {}
    Start-Sleep -Seconds 1
    $proc.WaitForExit(10000) | Out-Null
    if (-not $proc.HasExited) { $proc.WaitForExit(20000) | Out-Null }
  }
  if ($proc.HasExited) {
    $exitCode = $proc.ExitCode
    $hostExitConfirmed = $true
  } else {
    Write-Output "TIMEOUT: host still alive after kill; exit code not confirmed"
  }
  if ($stdoutTask) { Set-Content -Path $stdout -Value $stdoutTask.Result -Encoding UTF8 }
  if ($stderrTask) { Set-Content -Path $stderr -Value $stderrTask.Result -Encoding UTF8 }
  Write-Output ("host exit code: " + $(if ($hostExitConfirmed) { $exitCode } else { "unconfirmed" }))
}
catch {
  $launchError = $_.Exception.Message
  Write-Output ("ERROR: launch/staging failed: " + $launchError)
}
finally {
  if ($proc -and -not $proc.HasExited) {
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
  }
}

# ---------- 4. parse events ----------
$events = @()
if (Test-Path $eventsPath) {
  foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
    if (-not $ln.Trim()) { continue }
    try { $events += ($ln | ConvertFrom-Json) } catch {}
  }
}
Write-Output "events collected: $($events.Count)"
function Get-Ev($scenario) { $events | Where-Object { $_.scenario -eq $scenario } | Select-Object -Last 1 }

# ---------- 5. checks ----------
$checks = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
  [void]$checks.Add([pscustomobject]@{ name = $name; ok = [bool]$ok; detail = [string]$detail })
  if ($ok) { Write-Output ("PASS: " + $name) }
  else     { Write-Output ("FAIL: " + $name + " -- " + $detail) }
}

$evBoot = Get-Ev "autolock-boot"
$evDone = Get-Ev $doneMarker
$evFatal = Get-Ev "fatal"
$evStartClick = Get-Ev $startClick
$evStartFail = Get-Ev "b2-start-fail"
$evA = Get-Ev "b2-a"
$evB = Get-Ev "b2-b"
$evC = Get-Ev "b2-c"
$evD = Get-Ev "b2-d"
$evP = Get-Ev "b3-p"
$evR = Get-Ev "b3-r"
$evS = Get-Ev "b3-s"
$ev4P1 = Get-Ev "b4-p1"
$ev4P2 = Get-Ev "b4-p2"
$ev4P3 = Get-Ev "b4-p3"
$ev4P4 = Get-Ev "b4-p4"
$ev4P5 = Get-Ev "b4-p5"
$ev4P6 = Get-Ev "b4-p6"
$ev4P7 = Get-Ev "b4-p7"
$ev5A = Get-Ev "b5-a"
$ev5B = Get-Ev "b5-b"
$ev5C = Get-Ev "b5-c"
$ev5D = Get-Ev "b5-d"

Check "staging/launch completed without exception" `
  (-not $launchError) `
  ("launchError=" + $(if ($launchError) { $launchError } else { "none" }))

Check "boot: product chain loaded, host connected, state+reader probes present" `
  ($evBoot -and $evBoot.ok -eq $true -and $evBoot.connected -eq $true -and `
   $evBoot.hasState -eq $true -and $evBoot.hasReader -eq $true -and `
   $evBoot.currentTaskToken -eq $false -and $evBoot.pendingRead -eq $false) `
  ($(if ($evBoot) { $evBoot | ConvertTo-Json -Compress } else { "missing" }))

Check "start: real gesture click received (source recorded), no start failure" `
  ($evStartClick -and -not $evStartFail -and [string]$evStartClick.source -ne "") `
  ("click=" + $(if ($evStartClick) { "yes" } else { "missing" }) +
   " source=" + $(if ($evStartClick) { [string]$evStartClick.source } else { "" }) +
   " fail=" + $(if ($evStartFail) { ($evStartFail | ConvertTo-Json -Compress) } else { "none" }))

if ($isB5) {
  Check "B5-A real Stop: owner===token held=true releases once and clears owner" `
    ($ev5A -and $ev5A.ok -eq $true -and $ev5A.tokenInactive -eq $true -and `
     $ev5A.tokenNull -eq $true -and $ev5A.ownerNull -eq $true -and `
     $ev5A.held -eq $false -and $ev5A.stopDelta -eq 1 -and $ev5A.releaseDelta -eq 1 -and `
     $ev5A.voluntaryRelease -eq $true -and $ev5A.postEndSpeakDelta -eq 0) `
    ($(if ($ev5A) { $ev5A | ConvertTo-Json -Compress } else { "missing" }))

  Check "B5-B owner===token held=false: zero release, owner cleared" `
    ($ev5B -and $ev5B.ok -eq $true -and $ev5B.tokenInactive -eq $true -and `
     $ev5B.tokenNull -eq $true -and $ev5B.ownerNull -eq $true -and `
     $ev5B.held -eq $false -and $ev5B.stopDelta -eq 1 -and $ev5B.releaseDelta -eq 0) `
    ($(if ($ev5B) { $ev5B | ConvertTo-Json -Compress } else { "missing" }))

  Check "B5-C stale owner A != current B: B terminated, A not released, owner cleared" `
    ($ev5C -and $ev5C.ok -eq $true -and $ev5C.connOk -eq $true -and `
     $ev5C.bInactive -eq $true -and $ev5C.tokenNull -eq $true -and `
     $ev5C.ownerNull -eq $true -and $ev5C.aInactive -eq $true -and `
     $ev5C.held -eq $false -and $ev5C.stopDelta -eq 1 -and `
     $ev5C.releaseDelta -eq 0 -and $ev5C.acquireDelta -eq 0) `
    ($(if ($ev5C) { $ev5C | ConvertTo-Json -Compress } else { "missing" }))

  Check "B5-D finish with owner!=token: owner preserved, zero release" `
    ($ev5D -and $ev5D.ok -eq $true -and $ev5D.bInactive -eq $true -and `
     $ev5D.tokenNull -eq $true -and $ev5D.ownerPreserved -eq $true -and `
     $ev5D.aInactive -eq $true -and $ev5D.stopDelta -eq 1 -and $ev5D.releaseDelta -eq 0) `
    ($(if ($ev5D) { $ev5D | ConvertTo-Json -Compress } else { "missing" }))

  Check "session completed: b5-done reported, no fatal" `
    ($evDone -and -not $evFatal) `
    ("done=" + $(if ($evDone) { "yes" } else { "missing" }) +
     " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))
}
elseif ($isB4) {
  Check "B4-P1 real preemption: A terminates, one ack, zero voluntary, B gets E+1" `
    ($ev4P1 -and $ev4P1.ok -eq $true -and $ev4P1.tokenEnded -eq $true -and `
     $ev4P1.ackCaptured -eq $true -and $ev4P1.tokenNull -eq $true -and `
     $ev4P1.ownerNull -eq $true -and $ev4P1.aHeld -eq $false -and `
     $ev4P1.stopDelta -eq 1 -and $ev4P1.ackDelta -eq 1 -and `
     $ev4P1.voluntaryDelta -eq 0 -and $ev4P1.postEndSpeakDelta -eq 0 -and `
     $ev4P1.bHeld -eq $true -and $ev4P1.bEpoch -eq ($ev4P1.preemptEpoch + 1)) `
    ($(if ($ev4P1) { $ev4P1 | ConvertTo-Json -Compress } else { "missing" }))

  Check "B4-P2 duplicate preempting: no extra ack/stop/release" `
    ($ev4P2 -and $ev4P2.ok -eq $true -and $ev4P2.ackDelta -eq 0 -and `
     $ev4P2.stopDelta -eq 0 -and $ev4P2.voluntaryDelta -eq 0) `
    ($(if ($ev4P2) { $ev4P2 | ConvertTo-Json -Compress } else { "missing" }))

  Check "B4-P4 late old-epoch ack: idempotent, B still holder" `
    ($ev4P4 -and $ev4P4.ok -eq $true -and $ev4P4.lateAckOk -eq $true -and `
     $ev4P4.bStillHolder -eq $true -and $ev4P4.ackDelta -eq 1) `
    ($(if ($ev4P4) { $ev4P4 | ConvertTo-Json -Compress } else { "missing" }))

  Check "B4-P5 old-epoch preempting: fenced, no ack/stop/release" `
    ($ev4P5 -and $ev4P5.ok -eq $true -and $ev4P5.ackDelta -eq 0 -and `
     $ev4P5.stopDelta -eq 0 -and $ev4P5.voluntaryDelta -eq 0) `
    ($(if ($ev4P5) { $ev4P5 | ConvertTo-Json -Compress } else { "missing" }))

  Check "B4-P6 non-holder preempting (current epoch): no-op, no ack/stop/release" `
    ($ev4P6 -and $ev4P6.ok -eq $true -and $ev4P6.ackDelta -eq 0 -and `
     $ev4P6.stopDelta -eq 0 -and $ev4P6.voluntaryDelta -eq 0 -and `
     $ev4P6.releaseDelta -eq 0 -and `
     $ev4P6.injectedEpoch -eq $ev4P6.leaseEpoch) `
    ($(if ($ev4P6) { $ev4P6 | ConvertTo-Json -Compress } else { "missing" }))

  Check "B4-P7 preempting during in-flight acquire: no stop/ack/speak; late response safe" `
    ($ev4P7 -and $ev4P7.ok -eq $true -and $ev4P7.pendingReached -eq $true -and `
     $ev4P7.noAck -eq $true -and $ev4P7.noStop -eq $true -and `
     $ev4P7.noVoluntary -eq $true -and $ev4P7.noSpeak -eq $true -and `
     $ev4P7.tokenInactive -eq $true -and $ev4P7.tokenNull -eq $true -and `
     $ev4P7.ownerNull -eq $true -and $ev4P7.held -eq $false -and `
     $ev4P7.acquireDelta -eq 1 -and $ev4P7.releaseDelta -eq 0 -and `
     $ev4P7.speakDelta -eq 0 -and $ev4P7.pendingRead -eq $true -and `
     $ev4P7.injectedEpoch -eq $ev4P7.leaseEpoch) `
    ($(if ($ev4P7) { $ev4P7 | ConvertTo-Json -Compress } else { "missing" }))

  Check "B4-P3 diagnostic recorded (dead preNew; no PASS/FAIL)" `
    ($ev4P3 -and $ev4P3.diagnostic -eq $true) `
    ($(if ($ev4P3) { $ev4P3 | ConvertTo-Json -Compress } else { "missing" }))

  Check "session completed: b4-done reported, no fatal" `
    ($evDone -and -not $evFatal) `
    ("done=" + $(if ($evDone) { "yes" } else { "missing" }) +
     " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))
}
elseif ($isB3) {
  Check "B3-P pending timely-off: late grant returned, one stop, no speak, autoLock kept" `
    ($evP -and $evP.ok -eq $true -and $evP.pendingReached -eq $true -and `
     $evP.toggledOff -eq $true -and $evP.tokenEnded -eq $true -and `
     $evP.acquireDelta -eq 1 -and $evP.releaseDelta -eq 1 -and $evP.stopDelta -eq 1 -and `
     $evP.speakDelta -eq 0 -and $evP.tokenNull -eq $true -and $evP.ownerNull -eq $true -and `
     $evP.held -eq $false -and $evP.autoLock -eq $true) `
    ($(if ($evP) { $evP | ConvertTo-Json -Compress } else { "missing" }))

  Check "B3-R playing timely-off: one release, one stop, no new speak, autoLock kept" `
    ($evR -and $evR.ok -eq $true -and $evR.startFailed -eq $false -and `
     $evR.toggledOff -eq $true -and $evR.tokenEnded -eq $true -and `
     $evR.releaseDelta -eq 1 -and $evR.stopDelta -eq 1 -and $evR.speakDelta -eq 0 -and `
     $evR.tokenNull -eq $true -and $evR.ownerNull -eq $true -and `
     $evR.held -eq $false -and $evR.autoLock -eq $true) `
    ($(if ($evR) { $evR | ConvertTo-Json -Compress } else { "missing" }))

  Check "B3-S paused timely-off: pause timer inert, one release/stop, no speak" `
    ($evS -and $evS.ok -eq $true -and $evS.startFailed -eq $false -and `
     $evS.pausedReached -eq $true -and $evS.toggledOff -eq $true -and `
     $evS.tokenEnded -eq $true -and $evS.releaseDelta -eq 1 -and $evS.stopDelta -eq 1 -and `
     $evS.cancelDelta -eq 1 -and $evS.speakDelta -eq 0 -and `
     $evS.tokenNull -eq $true -and $evS.ownerNull -eq $true -and `
     $evS.held -eq $false -and $evS.autoLock -eq $true) `
    ($(if ($evS) { $evS | ConvertTo-Json -Compress } else { "missing" }))

  Check "session completed: b3-done reported, no fatal" `
    ($evDone -and -not $evFatal) `
    ("done=" + $(if ($evDone) { "yes" } else { "missing" }) +
     " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))
}
else {
  Check "B2-A held task disconnect: one stop, zero release/acquire/speak, owner+token null" `
    ($evA -and $evA.ok -eq $true -and $evA.stopDelta -eq 1 -and $evA.releaseDelta -eq 0 -and `
     $evA.acquireDelta -eq 0 -and $evA.speakDelta -eq 0 -and $evA.ownerNull -eq $true -and `
     $evA.tokenNull -eq $true -and $evA.tokenInactive -eq $true -and $evA.held -eq $false) `
    ($(if ($evA) { $evA | ConvertTo-Json -Compress } else { "missing" }))

  Check "B2-B no task + stale owner: one stop, zero release, owner cleared" `
    ($evB -and $evB.ok -eq $true -and $evB.stopDelta -eq 1 -and $evB.releaseDelta -eq 0 -and `
     $evB.acquireDelta -eq 0 -and $evB.ownerNull -eq $true -and $evB.tokenNull -eq $true -and `
     $evB.held -eq $false -and $evB.ghostInactive -eq $true) `
    ($(if ($evB) { $evB | ConvertTo-Json -Compress } else { "missing" }))

  Check "B2-C stale owner A != current B: B inactive, A not released, owner cleared" `
    ($evC -and $evC.ok -eq $true -and $evC.stopDelta -eq 1 -and $evC.releaseDelta -eq 0 -and `
     $evC.acquireDelta -eq 0 -and $evC.currentBNull -eq $true -and $evC.bInactive -eq $true -and `
     $evC.ownerNull -eq $true -and $evC.aInactive -eq $true) `
    ($(if ($evC) { $evC | ConvertTo-Json -Compress } else { "missing" }))

  Check "B2-D denial-wait: pendingRead preserved, reconnect no acquire, one stop" `
    ($evD -and $evD.ok -eq $true -and $evD.denialReached -eq $true -and `
     $evD.pendingReadKept -eq $true -and $evD.stopDelta -eq 1 -and $evD.releaseDelta -eq 0 -and `
     $evD.acquireDelta -eq 0 -and $evD.speakDelta -eq 0 -and $evD.syncDelta -ge 1 -and `
     $evD.syncDoneDelta -ge 1 -and $evD.ownerNull -eq $true -and `
     $evD.tokenNull -eq $true -and $evD.held -eq $false) `
    ($(if ($evD) { $evD | ConvertTo-Json -Compress } else { "missing" }))

  Check "session completed: b2-done reported, no fatal" `
    ($evDone -and -not $evFatal) `
    ("done=" + $(if ($evDone) { "yes" } else { "missing" }) +
     " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))
}

Check "host exit confirmed and code 0" `
  ($hostExitConfirmed -and $exitCode -eq 0) `
  ("confirmed=" + $hostExitConfirmed + " exitCode=" + $(if ($hostExitConfirmed) { $exitCode } else { "unconfirmed" }))

Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# Host-side secondary evidence.
$hostLog = Join-Path $outDir "host.log"
if (Test-Path $hostLog) {
  $logLines = @(Get-Content $hostLog -Encoding UTF8)
  if ($isB5) {
    $volRevoke = @($logLines | Where-Object { $_ -match 'LEASE_REVOKE .*reason=voluntary$' }).Count
    Check "host log: ownership Stop released the lease" ($volRevoke -ge 1) "LEASE_REVOKE voluntary=$volRevoke"
  } elseif ($isB4) {
    $preempt = @($logLines | Where-Object { $_ -match 'LEASE_PREEMPT ' }).Count
    $grants = @($logLines | Where-Object { $_ -match 'LEASE_GRANT ' }).Count
    Check "host log: preemption and handover recorded" ($preempt -ge 1 -and $grants -ge 2) `
      ("LEASE_PREEMPT=$preempt LEASE_GRANT=$grants")
  } elseif ($isB3) {
    $volRevoke = @($logLines | Where-Object { $_ -match 'LEASE_REVOKE .*reason=voluntary$' }).Count
    Check "host log: timely-off released a held lease" ($volRevoke -ge 1) "LEASE_REVOKE voluntary=$volRevoke"
  } else {
    $discRevoke = @($logLines | Where-Object { $_ -match 'LEASE_REVOKE .*reason=disconnected$' }).Count
    Check "host log: disconnect revoked the holder lease" ($discRevoke -ge 1) "LEASE_REVOKE disconnected=$discRevoke"
  }
}

# ---------- 6. archive evidence (outside repo, same runId) ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = if ($pass -eq $total -and $hostExitConfirmed -and $exitCode -eq 0) { "PASS" } else { "FAIL" }

$records = @()
foreach ($rec in @($evBoot, $evStartClick, $evStartFail, $evA, $evB, $evC, $evD,
                  $evP, $evR, $evS, $ev4P1, $ev4P2, $ev4P3, $ev4P4, $ev4P5, $ev4P6, $ev4P7,
                  $ev5A, $ev5B, $ev5C, $ev5D, $evDone, $evFatal)) {
  if ($rec) { $records += $rec }
}

$report = [pscustomobject]@{
  stage             = $stageName
  runId             = $runId
  overall           = $overall
  launchError       = $launchError
  hostExitConfirmed = $hostExitConfirmed
  exitCode          = $exitCode
  pass              = $pass
  total             = $total
  outDir            = $outDir
  webRoot           = $webRoot
  checks            = $checks
  records           = $records
}
$report | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $outDir $reportName) -Encoding UTF8

New-Item -ItemType Directory $evidence -Force | Out-Null
foreach ($f in @("gesture-events.jsonl", "host-stdout.txt", "host-stderr.txt",
                 "host.log", $reportName)) {
  $src = Join-Path $outDir $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $evidence $f) -Force }
}

Write-Output ""
Write-Output ("RUN ID: " + $runId)
Write-Output ("EVIDENCE: " + $evidence)
Write-Output ("AUTOLOCK-" + $Suite.ToUpper() + " OVERALL: " + $overall + " (checks " + $pass + "/" + $total + ", exit=" + $(if ($hostExitConfirmed) { $exitCode } else { "unconfirmed" }) + ")")
if ($overall -ne "PASS") { exit 5 }
exit 0
