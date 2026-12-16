# ClipRead Stage 2.3 step 2+3 - Lease + import protocol deterministic test driver
# (ASCII only)
#
# Gate tests (design STAGE-2-INPUT-MECHANISM-DESIGN.md section 15):
#   step 2: T13   single-connection grant/release/re-grant, epoch monotonic, sync snapshot
#            T32   preemption completion: preempting -> ack -> granted, epoch+1, order
#            T34   late ACK fencing: timeout force-grant, late preempt_ack = idempotent no-op
#            T36   auto priority: rejected while held (owner set) and during preempting
#            T38   invalid ACKs (wrong conn / wrong epoch) must NOT advance the transaction
#            T39   forged voluntary release (epoch learned via sync) must NOT revoke holder
#            DISC-REVOKE / DISC-PREEMPT disconnect revoke / disconnect grant
#            MONO  lease.changed epoch + seq strictly increasing
#   step 3: T31   reliable import delivery: disconnect between response and event ->
#                 reconnect sync replay; confirmed pending cleared; refresh (new pageId)
#                 no replay (B4); unbound clip.read rejected; bad-pageid rejected
#           T33   reverse-order delivery (eventDelayMs injection): final text = last
#                 triggered import; late request accounting-only (ruling 4)
#           T37   late feedback: R1 RPC 3s timeout -> R1 late success event accounts
#                 only; feedback line and text stay on R2 (section 10.3)
# Plus host.log evidence (LEASE_* transition lines).
#
# The test page (index.html) drives everything itself; this driver stages a temp
# webroot (index.html + product import.js), launches the host in --gestures mode,
# waits for exit, and asserts collected records + host.log.
$ErrorActionPreference = "Stop"

$pageRoot = $PSScriptRoot
$appDir   = Split-Path -Parent (Split-Path -Parent $pageRoot)   # ...\app
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"
$outDir   = Join-Path $env:TEMP "clipread-r2lease"
$evidence = Join-Path $pageRoot "evidence"

if (-not (Test-Path $exe)) {
  Write-Output "FAIL: host binary not found: $exe (build first)"
  exit 5
}
$importJs = Join-Path $appDir "web\js\import.js"
if (-not (Test-Path $importJs)) {
  Write-Output "FAIL: product import module not found: $importJs"
  exit 5
}

# ---------- 1. preflight: residual Edge on the ClipRead test profile ----------
$residual = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
              Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' })
if ($residual.Count -gt 0) {
  Write-Output "preflight: killing $($residual.Count) residual profile Edge process(es)"
  $residual | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }
  Start-Sleep -Seconds 2
}

# ---------- 2. launch host --gestures (page is self-driven) ----------
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory $outDir -Force | Out-Null
# stage webroot: test page + product import.js (same bytes app.js loads, section 15 step 3)
$webRoot = Join-Path $outDir "web"
New-Item -ItemType Directory (Join-Path $webRoot "js") -Force | Out-Null
Copy-Item (Join-Path $pageRoot "index.html") (Join-Path $webRoot "index.html") -Force
Copy-Item $importJs (Join-Path $webRoot "js\import.js") -Force
$stdout    = Join-Path $outDir "host-stdout.txt"
$stderr    = Join-Path $outDir "host-stderr.txt"
$eventsPath = Join-Path $outDir "gesture-events.jsonl"
$hostLog   = Join-Path $outDir "host.log"

$proc = $null
$exitCode = -1
try {
  Write-Output "=== launching host --gestures (r2 lease protocol test) ==="
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $webRoot + '" "' + $outDir + '" --gestures'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  # Drain stdout/stderr IMMEDIATELY and asynchronously: logLine() printf()s into a
  # redirected pipe; if nobody reads it the ~4KB pipe buffer fills and the host
  # wedges inside logLine (while possibly holding the lease mutex). Read-to-end
  # only at exit is what caused the 180s timeout in the first run.
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  # wait for host exit (page sends test.done when all scenarios finish)
  $deadline = (Get-Date).AddSeconds(180)
  while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
  }
  if (-not $proc.HasExited) {
    Write-Output "TIMEOUT: host did not exit within 180s; killing"
    try { Stop-Process -Id $proc.Id -Force } catch {}
    Start-Sleep -Seconds 1
    $proc.WaitForExit(10000) | Out-Null
  }
  if (-not $proc.WaitForExit(60000)) {
    Write-Output "TIMEOUT: host still alive after kill"
  }
  $exitCode = $proc.ExitCode
  Set-Content -Path $stdout -Value $stdoutTask.Result -Encoding UTF8
  Set-Content -Path $stderr -Value $stderrTask.Result -Encoding UTF8
  Write-Output "host exit code: $exitCode"
}
finally {
  if ($proc -and -not $proc.HasExited) { try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {} }
}

# ---------- 3. parse events ----------
$events = @()
if (Test-Path $eventsPath) {
  foreach ($ln in (Get-Content $eventsPath -Encoding UTF8 -ErrorAction SilentlyContinue)) {
    if (-not $ln.Trim()) { continue }
    try { $events += ($ln | ConvertFrom-Json) } catch {}
  }
}
Write-Output "events collected: $($events.Count)"
function Get-Ev($scenario) { $events | Where-Object { $_.scenario -eq $scenario } | Select-Object -Last 1 }

$checks = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
  [void]$checks.Add([pscustomobject]@{ name = $name; ok = [bool]$ok; detail = [string]$detail })
  if ($ok) { Write-Output ("PASS: " + $name) }
  else     { Write-Output ("FAIL: " + $name + " -- " + $detail) }
}

$evBoot = Get-Ev "boot"
$evT13  = Get-Ev "T13"
$evT32  = Get-Ev "T32"
$evT36  = Get-Ev "T36"
$evT34  = Get-Ev "T34"
$evT38  = Get-Ev "T38"
$evT39  = Get-Ev "T39"
$evDR   = Get-Ev "DISC-REVOKE"
$evDP   = Get-Ev "DISC-PREEMPT"
$evT31  = Get-Ev "T31"
$evT33  = Get-Ev "T33"
$evT37  = Get-Ev "T37"
$evMono = Get-Ev "MONO"
$evOl   = Get-Ev "OVERLIMIT"
$evDone = Get-Ev "done"
$evFatal = Get-Ev "fatal"

Check "OVERLIMIT: clip.read over 20000 chars rejected with too-long+chars, no event; at-limit accepted" `
  ($evOl -and $evOl.ok -eq $true -and [int]$evOl.rejectedChars -eq 20001 -and `
   $evOl.atLimitAccepted -eq $true -and $evOl.noEvent -eq $true) `
  ($(if ($evOl) { $evOl | ConvertTo-Json -Compress } else { "missing" }))

Check "boot: test page connected and reported" ($evBoot -and $evBoot.ws -eq "ok") `
  ($evBoot | ConvertTo-Json -Compress)

Check "T13: grant/release/re-grant ok + epoch strictly increasing" `
  ($evT13 -and $evT13.ok -eq $true -and [int64]$evT13.acq1 -lt [int64]$evT13.rel1 -and [int64]$evT13.rel1 -lt [int64]$evT13.acq2) `
  ($(if ($evT13) { $evT13 | ConvertTo-Json -Compress } else { "missing" }))

Check "T32: grantedEpoch == preemptEpoch+1, order preempting<granted, ack ok" `
  ($evT32 -and $evT32.ok -eq $true -and [int64]$evT32.grantedEpoch -eq ([int64]$evT32.preemptEpoch + 1) -and $evT32.orderOk -eq $true -and $evT32.ackOk -eq $true) `
  ($(if ($evT32) { $evT32 | ConvertTo-Json -Compress } else { "missing" }))

Check "T36: auto rejected while held (owner set) and during preempting (owner null)" `
  ($evT36 -and $evT36.ok -eq $true -and $evT36.autoRejectedWhileHeld -eq $true -and $evT36.autoRejectedDuringPreempt -eq $true) `
  ($(if ($evT36) { $evT36 | ConvertTo-Json -Compress } else { "missing" }))

Check "T34: timeout force-grant (>=250ms) + late ack no rollback" `
  ($evT34 -and $evT34.ok -eq $true -and [int]$evT34.forceMs -ge 250 -and $evT34.lateAckOk -eq $true -and $evT34.noRollback -eq $true) `
  ($(if ($evT34) { $evT34 | ConvertTo-Json -Compress } else { "missing" }))

Check "T38: invalid acks idempotent-ok, no advance, valid ack completes" `
  ($evT38 -and $evT38.ok -eq $true -and $evT38.invalidConnAckOk -eq $true -and $evT38.invalidEpochAckOk -eq $true -and $evT38.noAdvanceBeforeValid -eq $true -and $evT38.validAckCompleted -eq $true) `
  ($(if ($evT38) { $evT38 | ConvertTo-Json -Compress } else { "missing" }))

Check "T39: forged release ok but holder unaffected, epoch unchanged" `
  ($evT39 -and $evT39.ok -eq $true -and $evT39.forgedOk -eq $true -and $evT39.holderUnaffected -eq $true -and $evT39.epochUnchanged -eq $true) `
  ($(if ($evT39) { $evT39 | ConvertTo-Json -Compress } else { "missing" }))

Check "DISC-REVOKE: disconnected event at acqEpoch+1, lease reacquirable" `
  ($evDR -and $evDR.ok -eq $true -and [int64]$evDR.disconnectedEpoch -eq ([int64]$evDR.acqEpoch + 1) -and $evDR.reacquired -eq $true) `
  ($(if ($evDR) { $evDR | ConvertTo-Json -Compress } else { "missing" }))

Check "DISC-PREEMPT: grant via disconnect faster than 300ms timeout" `
  ($evDP -and $evDP.ok -eq $true -and [int]$evDP.ms -lt 300 -and $evDP.viaDisconnect -eq $true) `
  ($(if ($evDP) { $evDP | ConvertTo-Json -Compress } else { "missing" }))

Check "T31: replay after reconnect, confirm, refresh no-replay, bad-pageid, unbound rejected" `
  ($evT31 -and $evT31.ok -eq $true -and $evT31.replayApplied -eq $true -and $evT31.confirmed -eq $true -and `
   $evT31.refreshNoReplay -eq $true -and $evT31.badPageid -eq $true -and $evT31.unboundRejected -eq $true -and `
   $evT31.unifiedSeq -eq $true) `
  ($(if ($evT31) { $evT31 | ConvertTo-Json -Compress } else { "missing" }))

Check "T33: final text = last triggered import, late R1 accounting-only, injection ok" `
  ($evT33 -and $evT33.ok -eq $true -and $evT33.finalText -eq "CONTENT-B" -and `
   $evT33.lateAccountedOnly -eq $true -and $evT33.injectionOk -eq $true) `
  ($(if ($evT33) { $evT33 | ConvertTo-Json -Compress } else { "missing" }))

Check "T37: R1 timeout + late success accounted only, feedback stable, text = R2" `
  ($evT37 -and $evT37.ok -eq $true -and $evT37.r1TimedOut -eq $true -and `
   $evT37.r1Accounted -eq $true -and $evT37.feedbackStable -eq $true -and `
   $evT37.finalText -eq "NEW-CONTENT") `
  ($(if ($evT37) { $evT37 | ConvertTo-Json -Compress } else { "missing" }))

Check "MONO: epoch + seq strictly increasing over >=10 lease.changed events" `
  ($evMono -and $evMono.ok -eq $true -and [int]$evMono.count -ge 10 -and $evMono.epochMono -eq $true -and $evMono.seqMono -eq $true) `
  ($(if ($evMono) { $evMono | ConvertTo-Json -Compress } else { "missing" }))

$doneDetail = "missing"
if ($evDone) { $doneDetail = ($evDone | ConvertTo-Json -Compress) }
if ($evFatal) { $doneDetail += " fatal=" + ($evFatal | ConvertTo-Json -Compress) }
Check "session completed: done(allOk=true), no fatal" `
  ($evDone -and $evDone.allOk -eq $true -and -not $evFatal) `
  $doneDetail

Check "host exit code 0" ($exitCode -eq 0) "exitCode=$exitCode"

# ---------- 4. host.log evidence (design 6.2 rule table: every transition logged) ----------
$logLines = @()
if (Test-Path $hostLog) { $logLines = @(Get-Content $hostLog -Encoding UTF8) }
function Test-LogLine([string]$pattern) {
  foreach ($ln in $logLines) { if ($ln -match $pattern) { return $true } }
  return $false
}
Check "log: LEASE_GRANT present" (Test-LogLine 'LEASE_GRANT ') ""
Check "log: LEASE_REVOKE reason=voluntary" (Test-LogLine 'LEASE_REVOKE .*reason=voluntary$') ""
Check "log: LEASE_REVOKE reason=disconnected" (Test-LogLine 'LEASE_REVOKE .*reason=disconnected$') ""
Check "log: LEASE_PREEMPT present" (Test-LogLine 'LEASE_PREEMPT ') ""
Check "log: LEASE_FORCE_GRANT reason=timeout (T34)" (Test-LogLine 'LEASE_FORCE_GRANT .*reason=timeout$') ""
Check "log: LEASE_FORCE_GRANT reason=disconnect (DISC-PREEMPT)" (Test-LogLine 'LEASE_FORCE_GRANT .*reason=disconnect$') ""
Check "log: LEASE_ACK_INVALID present (T38)" (Test-LogLine 'LEASE_ACK_INVALID') ""
Check "log: LEASE_RELEASE_NOOP present (T39)" (Test-LogLine 'LEASE_RELEASE_NOOP') ""

# ---------- 5. cleanup: no residual profile Edge ----------
Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# ---------- 6. report + evidence ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = if ($pass -eq $total -and $exitCode -eq 0) { "PASS" } else { "FAIL" }

$report = [pscustomobject]@{
  stage    = "2.3-step2-lease"
  overall  = $overall
  exitCode = $exitCode
  pass     = $pass
  total    = $total
  checks   = $checks
  records  = @($evBoot, $evT13, $evT32, $evT36, $evT34, $evT38, $evT39, $evDR, $evDP,
               $evT31, $evOl, $evT33, $evT37, $evMono, $evDone | Where-Object { $_ })
}
$report | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $outDir "r2-lease-report.json") -Encoding UTF8

New-Item -ItemType Directory $evidence -Force | Out-Null
foreach ($f in @("gesture-events.jsonl", "host-stdout.txt", "host-stderr.txt", "host.log", "r2-lease-report.json")) {
  $src = Join-Path $outDir $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $evidence $f) -Force }
}

Write-Output ""
Write-Output ("R2-LEASE OVERALL: " + $overall + " (checks " + $pass + "/" + $total + ", exit=" + $exitCode + ")")
if ($overall -ne "PASS") { exit 5 }
exit 0
