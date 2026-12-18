# ClipRead B2-B6 specialized gate driver (ASCII only)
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
  [ValidateSet("b2", "b3", "b4", "b5", "b6")]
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
$isB6        = ($Suite -eq "b6")
$pageFile    = if ($isB6) { "b6.html" } elseif ($isB5) { "b5.html" } elseif ($isB4) { "b4.html" } elseif ($isB3) { "b3.html" } else { "index.html" }
$startReady  = if ($isB6) { "b6-start-ready" } elseif ($isB5) { "b5-start-ready" } elseif ($isB4) { "b4-start-ready" } elseif ($isB3) { "b3-start-ready" } else { "b2-start-ready" }
$startClick  = if ($isB6) { "b6-start-click" } elseif ($isB5) { "b5-start-click" } elseif ($isB4) { "b4-start-click" } elseif ($isB3) { "b3-start-click" } else { "b2-start-click" }
$doneMarker  = if ($isB6) { "b6-done" } elseif ($isB5) { "b5-done" } elseif ($isB4) { "b4-done" } elseif ($isB3) { "b3-done" } else { "b2-done" }
$stageName   = if ($isB6) { "2B-autolock-B6" } elseif ($isB5) { "2B-autolock-B5" } elseif ($isB4) { "2B-autolock-B4" } elseif ($isB3) { "2B-autolock-B3" } else { "2B-autolock-B2" }
$reportName  = if ($isB6) { "autolock-b6-report.json" } elseif ($isB5) { "autolock-b5-report.json" } elseif ($isB4) { "autolock-b4-report.json" } elseif ($isB3) { "autolock-b3-report.json" } else { "autolock-b2-report.json" }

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
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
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
  if (-not [B2Win]::SetCursorPos($x, $y)) { return $false }
  Start-Sleep -Milliseconds 60
  [B2Win]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [B2Win]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  return $true
}

# Click the CENTER OF THE EDGE CLIENT AREA (content viewport), not the desktop
# screen center. ClientToScreen maps client coordinates to screen coordinates.
function Send-ViewportCenterClick {
  $hwnd = Find-EdgeHwnd
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  [void][B2Win]::ShowWindow($hwnd, 9)
  try { [void][B2Win]::SetForegroundWindow($hwnd) } catch {}
  Start-Sleep -Milliseconds 150
  $r = New-Object B2Win+RECT
  if (-not [B2Win]::GetClientRect($hwnd, [ref]$r)) { return $false }
  $w = $r.Right - $r.Left
  $h = $r.Bottom - $r.Top
  if ($w -le 0 -or $h -le 0) { return $false }
  $pt = New-Object B2Win+POINT
  $pt.X = [int]($w / 2)
  $pt.Y = [int]($h / 2)
  if (-not [B2Win]::ClientToScreen($hwnd, [ref]$pt)) { return $false }
  if (-not [B2Win]::SetCursorPos($pt.X, $pt.Y)) { return $false }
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

function Read-EventFile {
  $out = @()
  if (Test-Path $eventsPath) {
    foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
      if (-not $ln.Trim()) { continue }
      try { $out += ($ln | ConvertFrom-Json) } catch {}
    }
  }
  return $out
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
$b6DriveError = $null
$b6ClipWrites = New-Object System.Collections.ArrayList
$advanceEvidence = New-Object System.Collections.ArrayList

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

  if ($isB6) {
    # B6: event-driven phase driving. Serial, whole-page reload per phase,
    # clipboard writes triggered by page requests, advance by Space with one
    # viewport-center click fallback.
    $phaseOrder = @("ab", "c", "d", "e", "f", "emanual", "done")
    $expected = 0
    $lastPageLoadId = ""
    $enteredIds = @()
    $verifiedEnterId = ""
    $overallDeadline = (Get-Date).AddSeconds(240)
    $phaseDeadline = (Get-Date).AddSeconds(240)
    $processedNonce = @{}
    $advanceSentAt = $null
    $advanceClickSent = $false
    $pendingAdvancePhase = ""
    $pendingAdvancePageId = ""
    $exitSent = @{}
    $doneSeen = $false
    $advancePending = $null

    # Start handshake: wait b6-start-ready tied to the ab enter, send ONE real
    # gesture, then wait for b6-start-click. No gesture is sent before ready.
    $startReadyDeadline = (Get-Date).AddSeconds(20)
    $readyEv = $null
    $abEnterEv = $null
    while (-not $proc.HasExited -and (Get-Date) -lt $startReadyDeadline) {
      $pre = @(Read-EventFile)
      $readyEv = $pre | Where-Object { $_.scenario -eq "b6-start-ready" } | Select-Object -Last 1
      $abEnterEv = $pre | Where-Object {
        $_.scenario -eq "b6-phase-enter" -and [string]$_.phase -eq "ab"
      } | Select-Object -Last 1
      $fatalPre = $pre | Where-Object { $_.scenario -eq "fatal" } | Select-Object -Last 1
      if ($fatalPre) {
        $b6DriveError = "fatal: " + [string]$fatalPre.message
        break
      }
      if ($readyEv -and [string]$readyEv.phase -ne "ab") {
        $b6DriveError = "start-ready phase mismatch"
        break
      }
      if ($readyEv -and $abEnterEv -and
          [string]$readyEv.pageLoadId -eq [string]$abEnterEv.pageLoadId) { break }
      Start-Sleep -Milliseconds 150
    }
    if (-not $b6DriveError -and (-not $readyEv -or -not $abEnterEv -or
        [string]$readyEv.pageLoadId -ne [string]$abEnterEv.pageLoadId)) {
      $b6DriveError = "start-ready handshake timeout"
    }
    if (-not $b6DriveError) {
      [void](Send-StartSpace)
      $startClicked = $false
      $startClickDeadline = (Get-Date).AddSeconds(3)
      while (-not $proc.HasExited -and (Get-Date) -lt $startClickDeadline) {
        $pre = @(Read-EventFile)
        $clickEv = $pre | Where-Object { $_.scenario -eq "b6-start-click" } | Select-Object -Last 1
        if ($clickEv -and [string]$clickEv.pageLoadId -eq [string]$readyEv.pageLoadId) {
          $startClicked = $true
          break
        }
        Start-Sleep -Milliseconds 100
      }
      if (-not $startClicked) {
        # Startup fallback uses the window-center click path; the full-screen
        # advance button is hidden before EXIT_ARMED, so this cannot advance.
        [void](Send-StartClick)
        $startClickDeadline = (Get-Date).AddSeconds(3)
        while (-not $proc.HasExited -and (Get-Date) -lt $startClickDeadline) {
          $pre = @(Read-EventFile)
          $clickEv = $pre | Where-Object { $_.scenario -eq "b6-start-click" } | Select-Object -Last 1
          if ($clickEv -and [string]$clickEv.pageLoadId -eq [string]$readyEv.pageLoadId) {
            $startClicked = $true
            break
          }
          Start-Sleep -Milliseconds 100
        }
      }
      if (-not $startClicked) {
        $b6DriveError = "start gesture did not produce b6-start-click"
      }
    }

    while (-not $proc.HasExited -and (Get-Date) -lt $overallDeadline -and -not $b6DriveError) {
      $evs = @(Read-EventFile)

      foreach ($need in @($evs | Where-Object { $_.scenario -eq "b6-need-clip" })) {
        $nonce = [string]$need.nonce
        if (-not $nonce -or $processedNonce.ContainsKey($nonce)) { continue }
        $processedNonce[$nonce] = $true
        $okClip = $false
        for ($i = 0; $i -lt 3 -and -not $okClip; $i++) {
          try { Set-Clipboard -Value ([string]$need.text); $okClip = $true }
          catch { Start-Sleep -Milliseconds 120 }
        }
        [void]$b6ClipWrites.Add([pscustomobject]@{
          nonce = $nonce; phase = [string]$need.phase; ok = $okClip
        })
        if (-not $okClip) { $b6DriveError = "Set-Clipboard failed: " + $nonce; break }
      }
      if ($b6DriveError) { break }

      $fatalEv = $evs | Where-Object { $_.scenario -eq "fatal" } | Select-Object -Last 1
      if ($fatalEv) { $b6DriveError = "fatal: " + [string]$fatalEv.message; break }

      $want = if ($expected -lt $phaseOrder.Count) { $phaseOrder[$expected] } else { "" }

      if ($want) {
        $enter = $evs | Where-Object {
          $_.scenario -eq "b6-phase-enter" -and [string]$_.phase -eq $want
        } | Select-Object -Last 1
        if ($enter -and ([string]$enter.pageLoadId -ne $verifiedEnterId)) {
          $plid = [string]$enter.pageLoadId
          if (-not $plid) { $b6DriveError = "enter missing pageLoadId" }
          elseif ($enteredIds -contains $plid) { $b6DriveError = "duplicate pageLoadId " + $plid }
          elseif ($expected -eq 0 -and [string]$enter.parent -ne "") { $b6DriveError = "first parent not empty" }
          elseif ($expected -gt 0 -and [string]$enter.parent -ne $lastPageLoadId) {
            $b6DriveError = "parent mismatch for " + $want
          }
          elseif ($enter.bootClean -ne $true) { $b6DriveError = "boot not clean in " + $want }
          elseif ($enter.urlStateOk -ne $true -or $enter.hashCleared -ne $true) {
            $b6DriveError = "url state invalid in " + $want
          }
          if ($b6DriveError) { break }
          $enteredIds += $plid
          $verifiedEnterId = $plid
          $lastPageLoadId = $plid
          $phaseDeadline = (Get-Date).AddSeconds(30)

          if ($advancePending) {
            # Resolve the previous transition: exactly one b6-advance from the
            # previous page, or runner-generated advanceUnobserved. A page that
            # reports advack=0 did not confirm the Host write; late events are
            # not accepted as evidence for that transition.
            Start-Sleep -Milliseconds 200
            $advScan = @(Read-EventFile)
            $advRawMatches = @($advScan | Where-Object {
              $_.scenario -eq "b6-advance" -and
              [string]$_.phase -eq [string]$advancePending.fromPhase -and
              [string]$_.pageLoadId -eq [string]$advancePending.fromPageLoadId
            })
            $ackFailed = ($enter.parentAdvanceAck -eq $false)
            $advRawCount = $advRawMatches.Count
            if ($ackFailed) { $advMatches = @() } else { $advMatches = $advRawMatches }
            $advObserved = ($advMatches.Count -eq 1)
            $advReason = if ($advObserved) { [string]$advMatches[0].reason } else { "" }
            $advTarget = if ($advObserved) {
              [string]$advMatches[0].advanceClickTarget
            } else { "" }
            $advKeyOk = (($advReason -eq "key:Space") -or ($advReason -eq "key:Enter")) -and
                        ($advTarget -eq "")
            $advButtonOk = ($advReason -eq "button") -and ($advTarget -eq "btnAdvance")
            $advValid = $advObserved -and ($advKeyOk -or $advButtonOk)
            [void]$advanceEvidence.Add([pscustomobject]@{
              fromPhase = [string]$advancePending.fromPhase
              fromPageLoadId = [string]$advancePending.fromPageLoadId
              toPhase = $want
              toPageLoadId = $plid
              toParent = [string]$enter.parent
              parentAdvanceAck = (-not $ackFailed)
              ackFailed = $ackFailed
              observed = $advObserved
              advanceCount = $advMatches.Count
              advanceRawCount = $advRawCount
              valid = $advValid
              advanceReason = $advReason
              advanceClickTarget = $advTarget
              advanceUnobserved = (-not $advObserved)
            })
            if (-not $ackFailed -and $advRawCount -gt 1) {
              $b6DriveError = "duplicate advance events after " + $advancePending.fromPhase
            } elseif (-not $ackFailed -and $advObserved -and -not $advValid) {
              $b6DriveError = "invalid advance fields after " + $advancePending.fromPhase
            }
            if ($b6DriveError) { break }
            $advancePending = $null
          }

          $pendingAdvancePhase = ""
          $advanceSentAt = $null
          $advanceClickSent = $false
        }
      }

      if ($pendingAdvancePhase -and $verifiedEnterId -eq $pendingAdvancePageId) {
        $elapsed = ((Get-Date) - $advanceSentAt).TotalMilliseconds
        if ($elapsed -gt 3000) {
          $b6DriveError = "advance timeout: " + $pendingAdvancePhase
          break
        }
        if ($elapsed -gt 1000 -and -not $advanceClickSent) {
          $advanceClickSent = $true
          $clicked = Send-ViewportCenterClick
          Write-Output ("B6 advance fallback click: phase=" + $pendingAdvancePhase +
                        " clicked=" + $clicked)
        }
      }

      if ($want -and $verifiedEnterId -and (Get-Date) -gt $phaseDeadline) {
        $b6DriveError = "phase timeout: " + $want
        break
      }

      if ($want -eq "done") {
        $doneEv = $evs | Where-Object { $_.scenario -eq "b6-done" } | Select-Object -Last 1
        if ($doneEv -and $verifiedEnterId) { $doneSeen = $true; break }
      }
      elseif ($want) {
        $exitEv = $evs | Where-Object {
          $_.scenario -eq "b6-phase-exit" -and [string]$_.phase -eq $want
        } | Select-Object -Last 1
        if ($exitEv -and [string]$exitEv.pageLoadId -eq $verifiedEnterId -and
            -not $exitSent.ContainsKey([string]$exitEv.pageLoadId)) {
          if ($exitEv.ok -ne $true -or $exitEv.phaseClean -ne $true) {
            $b6DriveError = "phase not clean: " + $want
          } else {
            $cl = $exitEv.clean
            if (-not $cl -or $cl.tokenNull -ne $true -or $cl.leaseHeldFalse -ne $true -or
                $cl.ownerNull -ne $true -or $cl.requestNull -ne $true -or
                $cl.pendingStartNull -ne $true -or $cl.pendingReadNull -ne $true -or
                $cl.leasePendingFalse -ne $true -or $cl.readerIdle -ne $true) {
              $b6DriveError = "clean flags not all true: " + $want
            } elseif ([string]$exitEv.nextPhase -ne $phaseOrder[$expected + 1]) {
              $b6DriveError = "nextPhase mismatch after " + $want
            }
          }
          if ($b6DriveError) { break }
          $fromPhase = $want
          $fromPageLoadId = $verifiedEnterId
          $exitSent[[string]$exitEv.pageLoadId] = $true
          $pendingAdvancePhase = $fromPhase
          $pendingAdvancePageId = $fromPageLoadId
          $advanceSentAt = Get-Date
          $advanceClickSent = $false
          $expected++
          $advancePending = [pscustomobject]@{
            fromPhase = $fromPhase
            fromPageLoadId = $fromPageLoadId
            toPhase = $phaseOrder[$expected]
          }
          if ($expected -lt $phaseOrder.Count) {
            [void](Send-StartSpace)
          }
        }
      }

      Start-Sleep -Milliseconds 150
    }

    if (-not $b6DriveError -and -not $doneSeen) {
      # Host may exit between two polls; re-read once before declaring failure.
      $finalEvs = @(Read-EventFile)
      if (@($finalEvs | Where-Object { $_.scenario -eq "b6-done" }).Count -gt 0) {
        $doneSeen = $true
      } elseif (-not $proc.HasExited) {
        $b6DriveError = "B6 drive loop ended without done"
      } else {
        $b6DriveError = "host exited before b6-done"
      }
    }
    if ($b6DriveError) {
      Write-Output ("B6 DRIVE FAIL: " + $b6DriveError)
      if (-not $proc.HasExited) {
        try { Stop-Process -Id $proc.Id -Force } catch {}
        Start-Sleep -Seconds 1
        $proc.WaitForExit(10000) | Out-Null
      }
    } else {
      $proc.WaitForExit(20000) | Out-Null
      if (-not $proc.HasExited) {
        Write-Output "TIMEOUT: host did not exit after B6 done; killing"
        try { Stop-Process -Id $proc.Id -Force } catch {}
        Start-Sleep -Seconds 1
        $proc.WaitForExit(10000) | Out-Null
      }
    }
  } else {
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
$evStartFail = Get-Ev $(if ($isB6) { "b6-start-fail" } else { "b2-start-fail" })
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
$ev6AB = Get-Ev "b6-ab"
$ev6C = Get-Ev "b6-c"
$ev6D = Get-Ev "b6-d"
$ev6E = Get-Ev "b6-e"
$ev6F = Get-Ev "b6-f"
$ev6EM = Get-Ev "b6-emanual"
$ev6Done = Get-Ev "b6-done"
$ev6Enters = @($events | Where-Object { $_.scenario -eq "b6-phase-enter" })
$ev6Exits = @($events | Where-Object { $_.scenario -eq "b6-phase-exit" })
$ev6Advance = @($events | Where-Object { $_.scenario -eq "b6-advance" })

Check "staging/launch completed without exception" `
  (-not $launchError) `
  ("launchError=" + $(if ($launchError) { $launchError } else { "none" }))

if (-not $isB6) {
  Check "boot: product chain loaded, host connected, state+reader probes present" `
    ($evBoot -and $evBoot.ok -eq $true -and $evBoot.connected -eq $true -and `
     $evBoot.hasState -eq $true -and $evBoot.hasReader -eq $true -and `
     $evBoot.currentTaskToken -eq $false -and $evBoot.pendingRead -eq $false) `
    ($(if ($evBoot) { $evBoot | ConvertTo-Json -Compress } else { "missing" }))
}

Check "start: real gesture click received (source recorded), no start failure" `
  ($evStartClick -and -not $evStartFail -and [string]$evStartClick.source -ne "") `
  ("click=" + $(if ($evStartClick) { "yes" } else { "missing" }) +
   " source=" + $(if ($evStartClick) { [string]$evStartClick.source } else { "" }) +
   " fail=" + $(if ($evStartFail) { ($evStartFail | ConvertTo-Json -Compress) } else { "none" }))

if ($isB6) {
  $phases = @($ev6Enters | ForEach-Object { [string]$_.phase })
  $ids    = @($ev6Enters | ForEach-Object { [string]$_.pageLoadId })
  $orderOk = ($phases.Count -eq 7) -and (($phases -join ",") -eq "ab,c,d,e,f,emanual,done")
  $uniqueOk = (@($ids | Select-Object -Unique).Count -eq 7)
  $formatOk = (@($ids | Where-Object { $_ -notmatch '^[0-9a-z]+-[0-9a-z]{6}$' }).Count -eq 0)
  $parentOk = $true
  for ($i = 1; $i -lt $ids.Count; $i++) {
    if ([string]$ev6Enters[$i].parent -ne $ids[$i - 1]) { $parentOk = $false }
  }
  $firstParentOk = ($ids.Count -gt 0) -and ([string]$ev6Enters[0].parent -eq "")
  $ackFlagOk = (@($ev6Enters | Where-Object {
    $_.parentAdvanceAck -ne $true -and $_.parentAdvanceAck -ne $false
  }).Count -eq 0)
  $bootOk = ($ev6Enters.Count -eq 7) -and
            (@($ev6Enters | Where-Object { $_.bootClean -ne $true }).Count -eq 0) -and
            (@($ev6Enters | Where-Object { $_.wsProxyOk -ne $true }).Count -eq 0) -and
            $ackFlagOk
  Check "B6 phase chain: order / unique pageLoadId / parent linkage / clean boot" `
    ($orderOk -and $uniqueOk -and $formatOk -and $parentOk -and $firstParentOk -and $bootOk) `
    ("phases=" + ($phases -join ",") + " ids=" + $ids.Count +
     " unique=" + $uniqueOk + " format=" + $formatOk + " parent=" + $parentOk +
     " firstParent=" + $firstParentOk + " boot=" + $bootOk)

  $urlStateOk = ($ev6Enters.Count -eq 7) -and
                (@($ev6Enters | Where-Object {
                    $_.urlStateOk -ne $true -or $_.hashCleared -ne $true -or $_.tokenPresent -ne $true
                  }).Count -eq 0)
  $rootEntryOk = ($ev6Enters.Count -eq 7) -and ($ev6Enters[0].rootEntry -eq $true) -and
                 (@($ev6Enters | Where-Object { $_.rootEntry -eq $true }).Count -eq 1)
  Check "B6 url state: phase/parent reread, hash cleared, token fragment valid" `
    ($urlStateOk -and $rootEntryOk) `
    ("urlStateOk=" + $urlStateOk + " rootEntryOk=" + $rootEntryOk)

  $advanceTransitions = @($advanceEvidence)
  $advInvalid = @($advanceTransitions | Where-Object {
    [string]$_.toParent -ne [string]$_.fromPageLoadId -or
    [string]$_.toPageLoadId -eq "" -or
    ($_.observed -eq $true -and ($_.valid -ne $true -or $_.advanceCount -ne 1)) -or
    ($_.observed -ne $true -and
      ($_.advanceUnobserved -ne $true -or $_.advanceCount -ne 0))
  })
  $advPairs = @($advanceTransitions | ForEach-Object {
    [string]$_.fromPhase + "|" + [string]$_.fromPageLoadId + "|" +
    [string]$_.toPhase + "|" + [string]$_.toPageLoadId
  })
  $advUniqueOk = (@($advPairs | Select-Object -Unique).Count -eq 6)
  $advFromSeq = (@($advanceTransitions | ForEach-Object { [string]$_.fromPhase }) -join ",")
  $advToSeq = (@($advanceTransitions | ForEach-Object { [string]$_.toPhase }) -join ",")
  $advSeqOk = ($advFromSeq -eq "ab,c,d,e,f,emanual") -and
              ($advToSeq -eq "c,d,e,f,emanual,done")
  $advanceOk = ($advanceTransitions.Count -eq 6) -and ($advInvalid.Count -eq 0) -and
               $advUniqueOk -and $advSeqOk -and
               ($ev6Enters.Count -eq 7) -and $uniqueOk
  $advanceUnobservedCount = @($advanceTransitions | Where-Object {
    $_.advanceUnobserved -eq $true
  }).Count
  $advanceAckFailedCount = @($advanceTransitions | Where-Object {
    $_.ackFailed -eq $true
  }).Count
  Check "B6 advance: six transitions each have advance or runner unobserved evidence" `
    $advanceOk `
    ("transitions=" + $advanceTransitions.Count + " invalid=" + $advInvalid.Count +
     " unobserved=" + $advanceUnobservedCount + " ackFailed=" + $advanceAckFailedCount +
     " unique=" + $advUniqueOk + " from=" + $advFromSeq + " to=" + $advToSeq)

  Check "B6-AB: auto pendingStart suspended, consumed after voices ready, real Stop" `
    ($ev6AB -and $ev6AB.ok -eq $true -and
     $ev6AB.configOk -eq $true -and $ev6AB.autoImportOn -eq $true -and
     $ev6AB.timelyOn -eq $true -and
     $ev6AB.pendingReached -eq $true -and $ev6AB.textApplied -eq $true -and
     $ev6AB.voicesBlocked -eq $true -and $ev6AB.voicesEnvOk -eq $true -and
     $ev6AB.pendingConsumed -eq $true -and
     $ev6AB.tokenActiveBeforeStop -eq $true -and
     $ev6AB.tokenInactiveAfterStop -eq $true -and
     $ev6AB.leaseHeldBeforeStop -eq $true -and
     $ev6AB.acquireDelta -eq 1 -and $ev6AB.speakDelta -ge 1 -and
     $ev6AB.stopDeltaProduct -eq 1 -and $ev6AB.releaseDeltaProduct -eq 1 -and
     $ev6AB.stopDeltaCleanup -eq 0 -and $ev6AB.textKept -eq $true) `
    ($(if ($ev6AB) { $ev6AB | ConvertTo-Json -Compress } else { "missing" }))

  Check "B6-C: real Stop clears auto pendingStart; voices ready does not start" `
    ($ev6C -and $ev6C.ok -eq $true -and
     $ev6C.configOk -eq $true -and $ev6C.autoImportOn -eq $true -and
     $ev6C.voicesEnvOk -eq $true -and $ev6C.timelyOn -eq $true -and
     $ev6C.pendingReached -eq $true -and $ev6C.pendingCleared -eq $true -and
     $ev6C.stopDeltaProduct -eq 1 -and $ev6C.acquireDelta -eq 0 -and
     $ev6C.releaseDelta -eq 0 -and $ev6C.noStartAfterVoices -eq $true -and
     $ev6C.stopDeltaCleanup -eq 0) `
    ($(if ($ev6C) { $ev6C | ConvertTo-Json -Compress } else { "missing" }))

  Check "B6-D: timely OFF clears auto pendingStart; voices ready does not start" `
    ($ev6D -and $ev6D.ok -eq $true -and
     $ev6D.configOk -eq $true -and $ev6D.autoImportOn -eq $true -and
     $ev6D.voicesEnvOk -eq $true -and $ev6D.timelyOn -eq $true -and
     $ev6D.pendingReached -eq $true -and $ev6D.timelyOff -eq $true -and
     $ev6D.pendingCleared -eq $true -and $ev6D.stopDeltaProduct -eq 1 -and
     $ev6D.acquireDelta -eq 0 -and $ev6D.releaseDelta -eq 0 -and
     $ev6D.noStartAfterVoices -eq $true -and $ev6D.stopDeltaCleanup -eq 0) `
    ($(if ($ev6D) { $ev6D | ConvertTo-Json -Compress } else { "missing" }))

  Check "B6-E: real socket close -> product onclose/G1 -> reconnect, no unexpected start" `
    ($ev6E -and $ev6E.ok -eq $true -and
     $ev6E.configOk -eq $true -and $ev6E.autoImportOn -eq $true -and
     $ev6E.voicesEnvOk -eq $true -and $ev6E.wsFound -eq $true -and
     $ev6E.openCount -eq 1 -and $ev6E.readyStateAtClose -eq 1 -and
     [string]$ev6E.connStateAtClose -eq "connected" -and
     $ev6E.stateConnectedAtClose -eq $true -and
     [string]$ev6E.pendingAtDispatchStart -eq "auto" -and
     ($ev6E.PSObject.Properties.Name -contains "pendingAfterProduct") -and
     $null -eq $ev6E.pendingAfterProduct -and
     ($ev6E.PSObject.Properties.Name -contains "pendingAfterReconnect") -and
     $null -eq $ev6E.pendingAfterReconnect -and $ev6E.reconnected -eq $true -and
     $ev6E.syncDoneDelta -ge 1 -and $ev6E.stopDeltaProduct -eq 1 -and
     $ev6E.acquireDelta -eq 0 -and $ev6E.releaseDelta -eq 0 -and
     $ev6E.speakDelta -eq 0 -and $ev6E.noStartAfterVoices -eq $true -and
     $ev6E.stopDeltaCleanup -eq 0 -and
     ([string]$ev6E.wsUrl -match "/ws$") -and ([string]$ev6E.wsUrl -notmatch "token")) `
    ($(if ($ev6E) { $ev6E | ConvertTo-Json -Compress } else { "missing" }))

  Check "B6-F: real empty-text cleanup + voices-ready consumption guard (f2 L4)" `
    ($ev6F -and $ev6F.ok -eq $true -and
     $ev6F.configOk -eq $true -and $ev6F.autoImportOn -eq $true -and
     $ev6F.voicesEnvOk -eq $true -and
     $ev6F.f1.pendingReached -eq $true -and
     $ev6F.f1.textClearedReal -eq $true -and $ev6F.f1.pendingCleared -eq $true -and
     $ev6F.f1.noStartAfterVoices -eq $true -and
     $ev6F.f2.injectedPending -eq $true -and $ev6F.f2.guardCleared -eq $true -and
     $ev6F.f2.tokenNull -eq $true -and $ev6F.f2.acquireDelta -eq 0 -and
     $ev6F.f2.speakDelta -eq 0 -and $ev6F.stopDeltaCleanup -eq 0) `
    ($(if ($ev6F) { $ev6F | ConvertTo-Json -Compress } else { "missing" }))

  Check "B6-EMANUAL: manual pendingStart survives G1 disconnect/reconnect and empty text" `
    ($ev6EM -and $ev6EM.ok -eq $true -and $ev6EM.textSet -eq $true -and
     $ev6EM.pendingReached -eq $true -and $ev6EM.wsFound -eq $true -and
     [string]$ev6EM.pendingAtDispatchStart -eq "manual" -and
     [string]$ev6EM.pendingAfterProduct -eq "manual" -and
     [string]$ev6EM.pendingAfterReconnect -eq "manual" -and
     $ev6EM.emptyInputSet -eq $true -and $ev6EM.emptyTextConfirmed -eq $true -and
     [string]$ev6EM.pendingAfterEmptyText -eq "manual" -and
     $ev6EM.stopCleared -eq $true -and $ev6EM.stopDeltaProduct -eq 1 -and
     $ev6EM.disconnectStopDelta -eq 1 -and $ev6EM.acquireDelta -eq 0 -and
     $ev6EM.releaseDelta -eq 0 -and $ev6EM.stopDeltaCleanup -eq 0) `
    ($(if ($ev6EM) { $ev6EM | ConvertTo-Json -Compress } else { "missing" }))

  $cleanFlagsOk = $true
  foreach ($ex in $ev6Exits) {
    $cl = $ex.clean
    if (-not $cl -or $cl.tokenNull -ne $true -or $cl.leaseHeldFalse -ne $true -or
        $cl.ownerNull -ne $true -or $cl.requestNull -ne $true -or
        $cl.pendingStartNull -ne $true -or $cl.pendingReadNull -ne $true -or
        $cl.leasePendingFalse -ne $true -or $cl.readerIdle -ne $true) {
      $cleanFlagsOk = $false
    }
  }
  $allExitsOk = ($ev6Exits.Count -eq 6) -and
                (@($ev6Exits | Where-Object { $_.ok -ne $true -or $_.phaseClean -ne $true }).Count -eq 0) -and
                $cleanFlagsOk
  Check "B6 exits: all six phases clean and approved (clean{} re-checked)" `
    $allExitsOk `
    ("exits=" + $ev6Exits.Count + " cleanFlags=" + $cleanFlagsOk)

  $cleanupAccountingOk = (@($ev6Exits | Where-Object { $_.cleanupStopClicks -ne 0 }).Count -eq 0) -and
                         (@(@($ev6AB, $ev6C, $ev6D, $ev6E, $ev6F, $ev6EM) |
                            Where-Object { $_ -and $_.stopDeltaCleanup -ne 0 }).Count -eq 0)
  $stopTableOk = $ev6AB -and $ev6AB.stopDeltaProduct -eq 1 -and
                 $ev6C -and $ev6C.stopDeltaProduct -eq 1 -and
                 $ev6D -and $ev6D.stopDeltaProduct -eq 1 -and
                 $ev6E -and $ev6E.stopDeltaProduct -eq 1 -and
                 $ev6EM -and $ev6EM.stopDeltaProduct -eq 1 -and
                 $ev6EM.disconnectStopDelta -eq 1
  Check "B6 stop accounting: product vs cleanup separated, no duplicate Stop" `
    ($cleanupAccountingOk -and $stopTableOk) `
    ("cleanupClicks=0=" + $cleanupAccountingOk + " productTable=" + $stopTableOk)

  Check "session completed: b6-done reported, no fatal" `
    ($ev6Done -and -not $evFatal) `
    ("done=" + $(if ($ev6Done) { "yes" } else { "missing" }) +
     " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))
}
elseif ($isB5) {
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

if ($isB6) {
  $tokenLeak = $false
  if (Test-Path $eventsPath) {
    $tokenLeak = [bool](Select-String -Path $eventsPath -Pattern 'token=[0-9a-f]{64}' `
                                       -Quiet -ErrorAction SilentlyContinue)
  }
  Check "reporting: no token leaked into events" (-not $tokenLeak) ("leak=" + $tokenLeak)
}

# Host-side secondary evidence.
$hostLog = Join-Path $outDir "host.log"
if (Test-Path $hostLog) {
  $logLines = @(Get-Content $hostLog -Encoding UTF8)
  if ($isB6) {
    $clipAuto = @($logLines | Where-Object { $_ -match 'CLIP_READ path=auto' }).Count
    Check "host log: real auto clipboard path reached Host" ($clipAuto -ge 5) `
      ("CLIP_READ path=auto=" + $clipAuto)
  } elseif ($isB5) {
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
if ($isB6) {
  $records = @($events | Where-Object {
    ([string]$_.scenario) -like "b6-*" -or $_.scenario -eq "fatal"
  })
} else {
  foreach ($rec in @($evBoot, $evStartClick, $evStartFail, $evA, $evB, $evC, $evD,
                    $evP, $evR, $evS, $ev4P1, $ev4P2, $ev4P3, $ev4P4, $ev4P5, $ev4P6, $ev4P7,
                    $ev5A, $ev5B, $ev5C, $ev5D, $evDone, $evFatal)) {
    if ($rec) { $records += $rec }
  }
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
if ($isB6) {
  $report | Add-Member -NotePropertyName suite -NotePropertyValue "b6"
  $report | Add-Member -NotePropertyName phaseOrder `
    -NotePropertyValue @("ab", "c", "d", "e", "f", "emanual", "done")
  $report | Add-Member -NotePropertyName phaseTimeline `
    -NotePropertyValue @((@($ev6Enters) + @($ev6Exits)) | Sort-Object t)
  $report | Add-Member -NotePropertyName clipWrites -NotePropertyValue @($b6ClipWrites)
  $report | Add-Member -NotePropertyName advanceEvidence -NotePropertyValue @($advanceEvidence)
  $report | Add-Member -NotePropertyName advanceUnobserved `
    -NotePropertyValue @($advanceEvidence | Where-Object { $_.advanceUnobserved -eq $true })
  $report | Add-Member -NotePropertyName failReason `
    -NotePropertyValue $(if ($b6DriveError) { $b6DriveError } else { "" })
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
