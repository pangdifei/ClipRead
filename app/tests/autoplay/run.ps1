# ClipRead Stage 2 2.1 - autoplay feasibility experiment driver (ASCII only)
#
# What it answers: can a clipboard event (WM_CLIPBOARDUPDATE, NOT a user gesture)
# trigger speechSynthesis.speak() successfully in real Edge without any
# --autoplay-policy flag?
#
# Scenario timeline (page reports markers via test.event, driver reacts):
#   boot   -> push AP-A   (cold start, zero gesture; expect NOT started)
#   unlock1 (REAL human click) -> push AP-B after ~1.2s (inside transient window)
#   B done -> push AP-F   (independent second submit, must be a fresh utterance)
#   F done -> wait until unlock1+60s -> push AP-C (sticky-vs-transient discriminator)
#   C done -> page reloads itself (activation reset)
#   boot2  -> push AP-D   (post-reload, zero gesture; expect NOT started)
#   unlock2 (REAL human click, page then window.blur()) -> push AP-E1 (focus lost)
#   E1 done -> minimize Edge window -> push E2 (visibility=hidden)
#   E2 done -> restore Edge window -> page sends done -> host exits
#
# Judgment rules (frozen by user):
#   - Speech verdict comes ONLY from utterance events (onstart/onend/onerror).
#     speak() submitted with no event within 6s = NO_EVENT = NOT success.
#   - navigator.userActivation is recorded as a mechanism probe only, never as
#     permission evidence.
#   - E1/E2 (background behavior) are reported separately, never folded into
#     the H1/H2/H3 verdict.
#   - If B fails, F and C remain diagnostic data only.
#
# Clipboard writes: Set-Clipboard from this driver (outside app/); ClipRead never
# writes the clipboard. No product file (app/web, app/host) is modified.
$ErrorActionPreference = "Stop"

$pageRoot = $PSScriptRoot
$appDir   = Split-Path -Parent (Split-Path -Parent $pageRoot)   # ...\app
$repo     = Split-Path -Parent $appDir                          # ...\ClipRead
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"
$outDir   = Join-Path $env:TEMP "clipread-autoplay"
$evidence = Join-Path $pageRoot "evidence"

# ---------- win32 helpers (E2 minimize/restore, E1 focus steal) ----------
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ApWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
"@
# E1 needs a genuine "visible but unfocused" state. Page-side window.blur() was
# proven ineffective on this --app window (run 3: hasFocus stayed true at speak),
# so the driver steals foreground with AttachThreadInput (verified in isolation:
# steal + restore both reliable from this background process).
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ApFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
$SW_MINIMIZE = 6
$SW_RESTORE  = 9

function Find-EdgeHwnd {
  $procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
           Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }
  foreach ($pr in $procs) {
    $gp = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue
    if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) { return $gp.MainWindowHandle }
  }
  return [IntPtr]::Zero
}

# Unattended unlock: send a genuine Space key to the ClipRead Edge window so the
# focused unlock button receives a trusted user gesture (retries until the page
# reports the corresponding unlock marker).
function Send-UnlockKey([string]$marker) {
  for ($k = 0; $k -lt 8; $k++) {
    $edge = Find-EdgeHwnd
    if ($edge -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 400; continue }
    $fg = [ApFocus]::GetForegroundWindow()
    $pidFg = 0
    $tidFg = [ApFocus]::GetWindowThreadProcessId($fg, [ref]$pidFg)
    $tidCur = [ApFocus]::GetCurrentThreadId()
    [void][ApFocus]::AttachThreadInput($tidCur, $tidFg, $true)
    [void][ApFocus]::SetForegroundWindow($edge)
    [void][ApFocus]::AttachThreadInput($tidCur, $tidFg, $false)
    Start-Sleep -Milliseconds 150
    [ApFocus]::keybd_event(0x20, 0x39, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [ApFocus]::keybd_event(0x20, 0x39, 2, [UIntPtr]::Zero)
    for ($w = 0; $w -lt 10; $w++) {
      Start-Sleep -Milliseconds 100
      if (Test-Path $eventsPath) {
        $hit = [bool](Select-String -Path $eventsPath -Pattern ('"scenario":"' + $marker + '"') -Quiet -ErrorAction SilentlyContinue)
        if ($hit) { return $true }
      }
    }
  }
  return $false
}

# ---------- 1. stage product rpc.js for the test page ----------
New-Item -ItemType Directory (Join-Path $pageRoot "js") -Force | Out-Null
Copy-Item (Join-Path $appDir "web\js\rpc.js") (Join-Path $pageRoot "js") -Force

# ---------- 2. texts (unique per run: clipboard dedupe must not hide a push) ----------
$runId = [guid]::NewGuid().ToString("N").Substring(0, 8)
$tA  = "AP-A $runId cold baseline no gesture!"
$tB  = "AP-B $runId right after unlock click!"
$tF  = "AP-F $runId independent second submit!"
$tC  = "AP-C $runId sixty seconds after unlock!"
$tD  = "AP-D $runId after reload no gesture!"
$tE1 = "AP-E1 $runId focus lost blur!"
$tE2 = "AP-E2 $runId window minimized!"

# ---------- 3. launch host --cliptest ----------
# preflight: a residual Edge on the ClipRead test profile would lock it / skew results
$residual = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
              Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' })
if ($residual.Count -gt 0) {
  Write-Output "preflight: killing $($residual.Count) residual profile Edge process(es)"
  $residual | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }
  Start-Sleep -Seconds 2
}

if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory $outDir -Force | Out-Null
$stdout = Join-Path $outDir "host-stdout.txt"
$stderr = Join-Path $outDir "host-stderr.txt"
$eventsPath = Join-Path $outDir "gesture-events.jsonl"

$proc = $null
try {
  Write-Output "=== launching host --cliptest (runId=$runId) ==="
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $pageRoot + '" "' + $outDir + '" --cliptest'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  # Drain stdout/stderr IMMEDIATELY and asynchronously (see r2/run.ps1): logLine()
  # printf()s into the redirected pipe; if nobody reads it the ~4KB pipe buffer
  # fills and the host wedges inside printf/fflush (process never exits).
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  function Push-Clipboard($text) {
    for ($i = 0; $i -lt 20; $i++) {
      try { Set-Clipboard -Value $text; return $true }
      catch { Start-Sleep -Milliseconds 100 }
    }
    Write-Output "Set-Clipboard FAILED for '$($text.Substring(0,5))...'"
    return $false
  }

  $unlock1T = 0            # page-clock ms of the unlock1 click
  $edgeHwnd = [IntPtr]::Zero
  $minOk = $false
  $script:holder = $null   # E1 focus-holder form (closed in E2 action)
  $script:out = @()

  $actions = @{
    "unlock1-ready" = {
      $r = Send-UnlockKey "unlock1"
      Write-Output ("action: unlock1-ready key accepted=" + $r)
    }
    "unlock2-ready" = {
      $r = Send-UnlockKey "unlock2"
      Write-Output ("action: unlock2-ready key accepted=" + $r)
    }
    "boot" = {
      Write-Output "action: boot -> push A (no gesture baseline)"
      Push-Clipboard $tA
    }
    "unlock1" = {
      # $unlock1T already captured by the loop before dispatch
      Write-Output "action: unlock1 (t=$unlock1T) -> push B in 1.2s"
      Start-Sleep -Milliseconds 1200
      Push-Clipboard $tB
    }
    "B" = {
      Write-Output "action: B done -> push F (independent submit)"
      Push-Clipboard $tF
    }
    "F" = {
      $waitMs = ($unlock1T + 60000) - [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
      Write-Output "action: F done -> wait ${waitMs}ms then push C"
      if ($waitMs -gt 0) { Start-Sleep -Milliseconds $waitMs }
      Push-Clipboard $tC
    }
    "boot2" = {
      Write-Output "action: boot2 -> push D (post-reload no gesture)"
      Push-Clipboard $tD
    }
    "unlock2" = {
      # E1 = visible-but-unfocused. Page-side blur() is unreliable (run 3), so the
      # driver shows a small holder window (240x60, cannot fully occlude Edge ->
      # Edge stays visibility=visible) and steals foreground from Edge's thread.
      Write-Output "action: unlock2 -> show holder, steal focus, then push E1"
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -AssemblyName System.Drawing
      $f = New-Object System.Windows.Forms.Form
      $f.FormBorderStyle = 'FixedToolWindow'
      $f.StartPosition = 'Manual'
      $f.Location = New-Object System.Drawing.Point(10, 10)
      $f.Size = New-Object System.Drawing.Size(240, 60)
      $f.Text = 'clipread-e1-focus-holder'
      [void]$f.Show()
      $script:holder = $f
      Start-Sleep -Milliseconds 300

      $stolen = $false
      for ($try = 0; $try -lt 2 -and -not $stolen; $try++) {
        $edge = Find-EdgeHwnd
        if ($edge -ne [IntPtr]::Zero) {
          $pidE = [uint32]0
          $tidE = [ApFocus]::GetWindowThreadProcessId($edge, [ref]$pidE)
          $tidM = [ApFocus]::GetCurrentThreadId()
          [void][ApFocus]::AttachThreadInput($tidE, $tidM, $true)
          [void][ApFocus]::SetForegroundWindow($f.Handle)
          [void][ApFocus]::AttachThreadInput($tidE, $tidM, $false)
          Start-Sleep -Milliseconds 400
          $stolen = ([ApFocus]::GetForegroundWindow() -ne $edge)
        }
        if (-not $stolen) { Start-Sleep -Milliseconds 400 }
      }
      Write-Output "action: focus steal ok=$stolen (Edge must no longer be foreground)"
      Start-Sleep -Milliseconds 600
      Push-Clipboard $tE1
    }
    "E1" = {
      $script:edgeHwnd = Find-EdgeHwnd
      if ($script:edgeHwnd -ne [IntPtr]::Zero) {
        [void][ApWin]::ShowWindow($script:edgeHwnd, $SW_MINIMIZE)
        $script:minOk = $true
        Write-Output "action: E1 done -> Edge minimized (hwnd=$($script:edgeHwnd))"
      } else {
        Write-Output "action: E1 done -> Edge hwnd NOT FOUND, E2 will run un-minimized"
      }
      Start-Sleep -Milliseconds 800
      Push-Clipboard $tE2
    }
    "E2" = {
      if ($script:minOk -and $script:edgeHwnd -ne [IntPtr]::Zero) {
        [void][ApWin]::ShowWindow($script:edgeHwnd, $SW_RESTORE)
        Write-Output "action: E2 done -> Edge restored"
      }
      if ($script:holder) {
        try { $script:holder.Close() } catch {}
        $script:holder = $null
        Write-Output "action: focus holder closed"
      }
    }
  }

  $done = @{}
  $deadline = (Get-Date).AddSeconds(420)
  while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
    if (Test-Path $eventsPath) {
      foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
        if (-not $ln.Trim()) { continue }
        $ev = $null
        try { $ev = ($ln | ConvertFrom-Json) } catch { continue }
        $sc = $ev.scenario
        if (-not $sc -or $done.ContainsKey($sc)) { continue }
        $done[$sc] = $true
        Write-Output "event: $sc"
        if ($sc -eq "unlock1") { $unlock1T = [int64]$ev.t }
        if ($sc -eq "fatal")   { Write-Output ("  FATAL: " + ($ev | ConvertTo-Json -Compress)) }
        if ($actions.ContainsKey($sc)) {
          try { & $actions[$sc] }
          catch { Write-Output "action $sc threw: $($_.Exception.Message)" }
        }
      }
    }
    # keep the E1 focus-holder responsive (no message pump in PS otherwise)
    if ($script:holder) { try { [System.Windows.Forms.Application]::DoEvents() } catch {} }
    Start-Sleep -Milliseconds 250
  }

  # ---------- 4. wait for host exit ----------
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
  if ($proc -and -not $proc.HasExited) { try { Stop-Process -Id $proc.Id -Force } catch {} }
}

# ---------- 5. parse events ----------
$events = @()
if (Test-Path $eventsPath) {
  foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
    if (-not $ln.Trim()) { continue }
    try { $events += ($ln | ConvertFrom-Json) } catch {}
  }
}
Write-Output "events collected: $($events.Count)"
function Get-Ev($scenario) { $events | Where-Object { $_.scenario -eq $scenario } | Select-Object -Last 1 }
# "started" = permission granted = onstart fired (utterance-event iron rule).
# onstart-noend still counts as started (speech began); it is kept visible in the
# outcome string as an anomaly, never silently treated as success completion.
function Started($r) { $r -and $r.terminal -and ($r.terminal.outcome -like "onstart*") }

$evBoot  = Get-Ev "boot"
$evA     = Get-Ev "A"
$evU1    = Get-Ev "unlock1"
$evB     = Get-Ev "B"
$evF     = Get-Ev "F"
$evC     = Get-Ev "C"
$evBoot2 = Get-Ev "boot2"
$evD     = Get-Ev "D"
$evU2    = Get-Ev "unlock2"
$evE1    = Get-Ev "E1"
$evE2    = Get-Ev "E2"
$evDone  = Get-Ev "done"
$evFatal = Get-Ev "fatal"

$checks = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
  [void]$checks.Add([pscustomobject]@{ name = $name; ok = [bool]$ok; detail = [string]$detail })
  if ($ok) { Write-Output ("PASS: " + $name) }
  else     { Write-Output ("FAIL: " + $name + " -- " + $detail) }
}

# --- data integrity checks (verdict is computed separately below) ---

Check "boot: connected, zero activation before A" `
  ($evBoot -and $evBoot.connected -eq $true -and $evBoot.probes.hasBeenActive -eq $false) `
  ($evBoot | ConvertTo-Json -Compress -Depth 5)

$okA = $evA -and $evA.terminal -and
       ($evA.terminal.outcome -eq "NO_EVENT" -or $evA.terminal.outcome -eq "onerror:not-allowed")
Check "A baseline: no-gesture speak NOT started (not-allowed/NO_EVENT)" $okA `
  ("outcome=" + $(if ($evA -and $evA.terminal) { $evA.terminal.outcome } else { "missing" }))

$ordU1 = $evU1 -and $evA -and $evA.terminal -and ([int64]$evU1.t -gt [int64]$evA.terminal.t)
Check "ordering: unlock1 click after A terminal" $ordU1 `
  ("unlock1.t=$($evU1.t) A.terminal.t=$($evA.terminal.t)")

$gapB = if ($evB -and $evU1) { [int64]$evB.speakT - [int64]$evU1.t } else { -1 }
$okB = (Started $evB) -and $evB.speakDelta -eq 1 -and $gapB -ge 0 -and $gapB -lt 5000
Check "B: started within 5s of gesture, single submit" $okB `
  ("outcome=$(if($evB -and $evB.terminal){$evB.terminal.outcome}else{'missing'}) gapMs=$gapB speakDelta=$(if($evB){$evB.speakDelta}else{'?'})")

$okF = (Started $evF) -and $evF.speakDelta -eq 1 -and $evB -and $evB.terminal -and
       ([int64]$evF.speakT -gt [int64]$evB.terminal.t)
$gapF = if ($evF -and $evU1) { [int64]$evF.speakT - [int64]$evU1.t } else { -1 }
Check "F: independent submit after B terminal, single speak" $okF `
  ("outcome=$(if($evF -and $evF.terminal){$evF.terminal.outcome}else{'missing'}) gapMs=$gapF speakT=$(if($evF){$evF.speakT}else{'?'}) B.terminal.t=$($evB.terminal.t)")

$gapC = if ($evC -and $evU1) { [int64]$evC.speakT - [int64]$evU1.t } else { -1 }
$okC = (Started $evC) -and $evC.speakDelta -eq 1 -and $gapC -ge 59000
Check "C: pushed >=59s after unlock1, single submit" $okC `
  ("outcome=$(if($evC -and $evC.terminal){$evC.terminal.outcome}else{'missing'}) gapMs=$gapC speakDelta=$(if($evC){$evC.speakDelta}else{'?'})")

# boot2/D: post-reload baseline. Original expectation (activation resets on reload)
# was FALSIFIED in run 2: boot2 already showed hasBeenActive=true while the window was
# UNFOCUSED, and the operator confirmed ZERO clicks after the reload. Activation
# persists across reload -- a genuine finding, not contamination. Integrity only here;
# the H verdict never depends on boot2/D.
$okBoot2 = $evBoot2 -and $evBoot2.connected -eq $true -and $evBoot2.probes
Check "boot2: connected after reload, probes recorded (zero-activation expectation falsified)" $okBoot2 `
  ($evBoot2 | ConvertTo-Json -Compress -Depth 5)

$okD = $evD -and $evD.terminal -and $evD.speakDelta -eq 1 -and $evD.probesAtSpeak
Check "D: post-reload baseline recorded (see report for falsified expectation)" $okD `
  ("outcome=$(if($evD -and $evD.terminal){$evD.terminal.outcome}else{'missing'}) hasBeenActive=$(if($evD){$evD.probesAtSpeak.hasBeenActive}else{'?'})")

$ordU2 = $evU2 -and $evD -and $evD.terminal -and ([int64]$evU2.t -gt [int64]$evD.terminal.t)
Check "ordering: unlock2 click after D terminal" $ordU2 `
  ("unlock2.t=$($evU2.t) D.terminal.t=$($evD.terminal.t)")

$okE1 = $evE1 -and $evE1.terminal -and $evE1.speakDelta -eq 1 -and
        $evE1.probesAtSpeak.hasFocus -eq $false
Check "E1: focus actually lost at speak time (hasFocus=false), terminal recorded" $okE1 `
  ("outcome=$(if($evE1 -and $evE1.terminal){$evE1.terminal.outcome}else{'missing'}) hasFocus=$(if($evE1){$evE1.probesAtSpeak.hasFocus}else{'?'}) visibility=$(if($evE1){$evE1.probesAtSpeak.visibility}else{'?'})")

$okE2 = $evE2 -and $evE2.terminal -and $evE2.speakDelta -eq 1 -and
        $evE2.probesAtSpeak.visibility -eq "hidden" -and
        $evE2.probesAtSpeak.hasFocus -eq $false
Check "E2: window minimized at speak time (visibility=hidden), terminal recorded" $okE2 `
  ("outcome=$(if($evE2 -and $evE2.terminal){$evE2.terminal.outcome}else{'missing'}) visibility=$(if($evE2){$evE2.probesAtSpeak.visibility}else{'?'}) hasFocus=$(if($evE2){$evE2.probesAtSpeak.hasFocus}else{'?'})")

$doneDetail = "missing"
if ($evDone) { $doneDetail = ($evDone | ConvertTo-Json -Compress) }
if ($evFatal) { $doneDetail += " fatal=" + ($evFatal | ConvertTo-Json -Compress) }
Check "session completed: done reported, not aborted" `
  ($evDone -and $evDone.aborted -eq $false -and -not $evFatal) `
  $doneDetail

# --- Edge launch args: no autoplay privilege ---
$launchLine = ""
if (Test-Path $stdout) {
  $launchLine = (Select-String -Path $stdout -Pattern "EDGE_LAUNCH" | Select-Object -First 1).Line
}
Check "Edge launched WITHOUT autoplay-policy flag" `
  ($launchLine -and ($launchLine -notmatch "autoplay-policy")) `
  ($(if ($launchLine) { $launchLine } else { "EDGE_LAUNCH line not found in host stdout" }))

# --- cleanup ---
Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# ---------- 6. verdict (separate from checks; E never folded in) ----------
$verdict = ""
$verdictWhy = ""
if (-not $okA) {
  $verdict = "INVALID"
  $verdictWhy = "baseline A did not behave as expected (environment invalid)"
} elseif (-not (Started $evB)) {
  $verdict = "H3"
  $evTxt = if ($evB -and $evB.terminal) { $evB.terminal.outcome } else { "missing" }
  $verdictWhy = "B not started after gesture ($evTxt) -> clipboard-triggered speech blocked even with prior gesture"
} elseif (Started $evC) {
  $verdict = "H1"
  $verdictWhy = "B and C (60s later) both started -> sticky activation, gesture unlocks page lifetime"
} else {
  $verdict = "H2"
  $evTxt = if ($evC -and $evC.terminal) { $evC.terminal.outcome } else { "missing" }
  $verdictWhy = "B started but C ($evTxt) at +60s did not -> transient activation only, ~5s window"
}
$evidenceNote = ""
if (-not (Started $evB)) {
  $evidenceNote = "B failed -> F and C are diagnostic data only (per frozen rule), not success-path evidence."
}

$e1 = if ($evE1 -and $evE1.terminal) { $evE1.terminal.outcome } else { "missing" }
$e2 = if ($evE2 -and $evE2.terminal) { $evE2.terminal.outcome } else { "missing" }
Write-Output ""
Write-Output ("VERDICT: " + $verdict + " -- " + $verdictWhy)
if ($evidenceNote) { Write-Output ("NOTE: " + $evidenceNote) }
Write-Output ("E1 (focus lost, visibility=$(if($evE1){$evE1.probesAtSpeak.visibility}else{'?'})): " + $e1)
Write-Output ("E2 (minimized,   visibility=$(if($evE2){$evE2.probesAtSpeak.visibility}else{'?'})): " + $e2)
Write-Output ("H-probes: B isActive=$(if($evB){$evB.probesAtSpeak.isActive}else{'?'}) hasBeenActive=$(if($evB){$evB.probesAtSpeak.hasBeenActive}else{'?'})" +
              " | C isActive=$(if($evC){$evC.probesAtSpeak.isActive}else{'?'}) hasBeenActive=$(if($evC){$evC.probesAtSpeak.hasBeenActive}else{'?'})")

# ---------- 7. report ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = if ($pass -eq $total -and $exitCode -eq 0) { "PASS" } else { "FAIL" }

$report = [pscustomobject]@{
  stage    = "2.1"
  runId    = $runId
  overall  = $overall
  exitCode = $exitCode
  pass     = $pass
  total    = $total
  verdict  = $verdict
  verdictWhy = $verdictWhy
  evidenceNote = $evidenceNote
  e1Outcome = $e1
  e2Outcome = $e2
  edgeLaunch = $launchLine
  unlock1T  = $unlock1T
  gapBms    = $gapB
  gapFms    = $gapF
  gapCms    = $gapC
  checks    = $checks
  records   = @($evA, $evB, $evF, $evC, $evD, $evE1, $evE2 | Where-Object { $_ })
}
$report | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $outDir "autoplay-report.json") -Encoding UTF8

# ---------- 8. archive evidence (raw JSONL + host output + report) ----------
New-Item -ItemType Directory $evidence -Force | Out-Null
foreach ($f in @("gesture-events.jsonl", "host-stdout.txt", "host-stderr.txt", "autoplay-report.json")) {
  $src = Join-Path $outDir $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $evidence $f) -Force }
}

# ---------- 9. remove staged product copy (single source of truth stays in app/web) ----------
Remove-Item (Join-Path $pageRoot "js") -Recurse -Force -ErrorAction SilentlyContinue

Write-Output ""
Write-Output ("AUTOPLAY OVERALL: " + $overall + " (checks " + $pass + "/" + $total + ", exit=" + $exitCode + ", verdict=" + $verdict + ")")
if ($overall -ne "PASS") { exit 5 }
exit 0
