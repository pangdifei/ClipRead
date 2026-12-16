# ClipRead Stage 1 Part 3 - clipboard input layer integration driver (ASCII only)
#
# What it proves (frozen acceptance #9 + user checkpoint list):
#   C1 storm A/B/C      -> final reading text is C, no late A/B overwrite, bounded events
#   C2 transient lock   -> external process holds clipboard ~40ms, read retry succeeds
#   C3 persistent lock  -> all retries exhausted, current reading text untouched
#   C4 empty text       -> no replacement
#   C5 external clear   -> no replacement (clipboard is input, not storage)
#   C6 non-text (files) -> no replacement
#   C7 recovery         -> ordinary text still arrives afterwards
#   C8 reload invariant -> after refresh, sync reports clipboard text but the page
#                          must NOT restore it (page memory is the sole authority)
#
# Clipboard writes: Set-Clipboard cmdlet + tests/clip-locker.ps1 helper (outside app/,
# keeps the frozen #9 literal audit at zero inside app/). ClipRead itself never writes.
$ErrorActionPreference = "Stop"

$pageRoot = $PSScriptRoot
$appDir   = Split-Path -Parent (Split-Path -Parent $pageRoot)   # ...\app
$repo     = Split-Path -Parent $appDir                          # ...\ClipRead
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"
$helper   = Join-Path $repo "tests\clip-locker.ps1"
$outDir   = Join-Path $env:TEMP "clipread-part3"

# ---------- 1. stage product assets for the test page ----------
New-Item -ItemType Directory (Join-Path $pageRoot "js")  -Force | Out-Null
New-Item -ItemType Directory (Join-Path $pageRoot "css") -Force | Out-Null
Copy-Item (Join-Path $appDir "web\js\rpc.js")    (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\reader.js") (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\normalize.js") (Join-Path $pageRoot "js") -Force
Copy-Item (Join-Path $appDir "web\js\app.js")    (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\css\app.css")  (Join-Path $pageRoot "css") -Force

# ---------- 2. texts (unique per run: clipboard dedupe must not hide a copy) ----------
$runId = [guid]::NewGuid().ToString("N").Substring(0, 8)
$stormA   = "STORM-A $runId alpha one!"
$stormB   = "STORM-B $runId bravo two!"
$stormC   = "STORM-C $runId charlie three!"
$lockT    = "LOCK-T $runId transient hold text!"
$lockF    = "LOCK-F $runId persistent hold text!"
$recover  = "RECOVER $runId ordinary text after failures!"
$big60    = "BIG60 $runId "  + ("A" * 60000)
$big2m    = "BIG2M $runId "  + ("B" * 2097152)
$dedupe   = "DEDUPE $runId same text copied twice!"

# ---------- 3. launch host --cliptest ----------
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory $outDir -Force | Out-Null
$stdout = Join-Path $outDir "host-stdout.txt"
$stderr = Join-Path $outDir "host-stderr.txt"
$eventsPath = Join-Path $outDir "gesture-events.jsonl"

$proc = $null
$helperLog = New-Object System.Collections.ArrayList
$hx = @{}    # scenario -> helper exit code (proves the action actually ran)
try {
  Write-Output "=== launching host --cliptest ==="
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

  # ---------- 4. clipboard actions driven by page markers ----------
  function Push-Clipboard($text) {
    for ($i = 0; $i -lt 20; $i++) {
      try {
        Set-Clipboard -Value $text
        if ($i -gt 0) { Write-Output "Set-Clipboard succeeded on attempt $($i + 1)" }
        return $true
      } catch { Start-Sleep -Milliseconds 100 }
    }
    Write-Output "Set-Clipboard FAILED after 20 attempts"
    return $false
  }
  $helperLog = New-Object System.Collections.ArrayList
  $hx = @{}    # (re)initialized per run; same script-scope objects
  function Invoke-Helper([string[]]$helperArgs) {
    $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $helper @helperArgs 2>&1
    $code = $LASTEXITCODE
    $out | ForEach-Object {
      [void]$script:helperLog.Add([string]$_)
      Write-Host "helper: $_"
    }
    Write-Host "helper exit: $code"
    return $code
  }

  $nonTextFile = Join-Path $outDir "nontext-sample.txt"
  Set-Content -Path $nonTextFile -Value "clipread non-text sample" -Encoding ASCII

  $actions = @{
    "storm-arm" = {
      $null = Push-Clipboard $stormA
      Start-Sleep -Milliseconds 30
      $null = Push-Clipboard $stormB
      Start-Sleep -Milliseconds 30
      $null = Push-Clipboard $stormC
    }
    "lock-transient-request" = { $script:hx["lock-transient"] = Invoke-Helper @("-Action","hold","-Text",$lockT,"-HoldMs","25") }
    "lock-fail-request"      = { $script:hx["lock-fail"]      = Invoke-Helper @("-Action","denywritetext","-Text",$lockF,"-HoldMs","4500") }
    "empty-request"          = { $script:hx["empty"]          = Invoke-Helper @("-Action","empty","-HoldMs","10") }
    "clear-request"          = { $script:hx["clear"]          = Invoke-Helper @("-Action","clear","-HoldMs","10") }
    "nontext-request"        = { $script:hx["nontext"]        = Invoke-Helper @("-Action","filelist","-Path",$nonTextFile) }
    "recover-request"        = { $null = Push-Clipboard $recover }
    "big60k-request"         = { $null = Push-Clipboard $big60 }
    "big2m-request"          = { $null = Push-Clipboard $big2m }
    "dedupe-request"         = {
      $null = Push-Clipboard $dedupe
      Start-Sleep -Milliseconds 400
      $null = Push-Clipboard $dedupe
    }
  }
  $done = @{}
  $deadline = (Get-Date).AddSeconds(420)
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

  # ---------- 5. wait for host exit ----------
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

# ---------- 6. parse events + assertions ----------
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
  [void]$checks.Add([pscustomobject]@{ name = $name; ok = $ok; detail = [string]$detail })
  if ($ok) { Write-Output ("PASS: " + $name) }
  else     { Write-Output ("FAIL: " + $name + " -- " + $detail) }
}

$ev = Get-Ev "boot-ready"
Check "boot: connected + reader + empty text" ($ev -and $ev.connected -eq $true -and $ev.hasReader -eq $true -and [string]$ev.text -eq "") ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "storm-final"
$order = @($ev.orderSample)
$lastPrefix = if ($order.Count -gt 0) { [string]$order[-1] } else { "" }
Check "C1 storm: final text is C and stable (no late A/B)" `
  ($ev -and $ev.gotC -eq $true -and $ev.stable -eq $true -and [int]$ev.lateAB -eq 0 -and [int]$ev.lateAfterC -le 1) `
  ($ev | ConvertTo-Json -Compress)
Check "C1 storm: bounded events (no unbounded backlog)" `
  ($ev -and [int]$ev.updates -ge 1 -and [int]$ev.updates -le 6 -and $lastPrefix -like "STORM-C*") `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "lock-transient"
Check "C2 transient contention: retry succeeds, text replaced" `
  ($ev -and $ev.got -eq $true -and [string]$ev.prefix -like "LOCK-T*" -and [int]$hx["lock-transient"] -eq 0) `
  ("helperExit=" + [int]$hx["lock-transient"] + " " + ($ev | ConvertTo-Json -Compress))

$denyDuring = 0
$denyAfter = 0
foreach ($hl in @($helperLog)) {
  if ([string]$hl -match 'denywritetext during=(\d+) after=(\d+)') {
    $denyDuring = [int]$Matches[1]
    $denyAfter  = [int]$Matches[2]
  }
}

$evMid = Get-Ev "lock-fail-mid"
Check "C3a persistent read failure: injected read during lock does not replace text" `
  ($evMid -and $evMid.unchangedMid -eq $true -and [string]$evMid.prefix -like "LOCK-T*" -and $denyDuring -ge 1 -and [int]$hx["lock-fail"] -eq 0) `
  ("during=$denyDuring after=$denyAfter helperExit=" + [int]$hx["lock-fail"] + " " + ($evMid | ConvertTo-Json -Compress))

$ev = Get-Ev "lock-fail"
Check "C3b after unlock the same text is delivered (proves read failure, not dedupe)" `
  ($ev -and [string]$ev.prefix -like "LOCK-F*" -and [int]$ev.eventsAfter -ge 1 -and $denyAfter -ge 1) `
  ("during=$denyDuring after=$denyAfter " + ($ev | ConvertTo-Json -Compress))

$ev = Get-Ev "empty"
Check "C4 empty text: no replacement" `
  ($ev -and $ev.unchanged -eq $true -and [int]$ev.eventsAfter -eq 0 -and [int]$hx["empty"] -eq 0) `
  ("helperExit=" + [int]$hx["empty"] + " " + ($ev | ConvertTo-Json -Compress))

$ev = Get-Ev "clear"
Check "C5 external clear: reading text not cleared" `
  ($ev -and $ev.unchanged -eq $true -and [int]$ev.eventsAfter -eq 0 -and [int]$hx["clear"] -eq 0) `
  ("helperExit=" + [int]$hx["clear"] + " " + ($ev | ConvertTo-Json -Compress))

$ev = Get-Ev "nontext"
Check "C6 non-text (file list): no replacement" `
  ($ev -and $ev.unchanged -eq $true -and [int]$ev.eventsAfter -eq 0 -and [int]$hx["nontext"] -eq 0) `
  ("helperExit=" + [int]$hx["nontext"] + " " + ($ev | ConvertTo-Json -Compress))

$ev = Get-Ev "recover"
Check "C7 recovery: ordinary text arrives after failures" ($ev -and $ev.got -eq $true -and [string]$ev.prefix -like "RECOVER*") ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "big60k"
Check "C9 60KB input: over-limit rejected (no truncate, text unchanged, chars reported)" `
  ($ev -and $ev.rejected -eq $true -and $ev.got -eq $false -and $ev.unchanged -eq $true -and `
   $ev.tooLong -eq $true -and [int]$ev.chars -eq $big60.Length -and [int]$ev.fullLength -eq $big60.Length) `
  ("expectedChars=" + $big60.Length + " " + ($ev | ConvertTo-Json -Compress))

$ev = Get-Ev "big2m"
Check "C10 2MB input: read capped at 1MB, still over-limit -> rejected, text unchanged" `
  ($ev -and $ev.rejected -eq $true -and $ev.got -eq $false -and $ev.unchanged -eq $true -and `
   $ev.tooLong -eq $true -and [int]$ev.chars -eq 1048576 -and [int]$ev.fullLength -eq 1048576) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "dedupe"
Check "C11 same-text dedupe: exactly one push for two copies" `
  ($ev -and $ev.got -eq $true -and [int]$ev.events -eq 1 -and [string]$ev.prefix -like "DEDUPE*" -and [int]$ev.textLen -eq $dedupe.Length) `
  ("expectedLen=" + $dedupe.Length + " " + ($ev | ConvertTo-Json -Compress))

$ev = Get-Ev "reconnect"
Check "C12 reconnect without reload: text preserved, sync redelivered, no event replay" `
  ($ev -and $ev.reconnected -eq $true -and $ev.textSame -eq $true -and [int]$ev.clipboardEvents -eq 0 -and `
   [int]$ev.syncs -ge 1 -and [int]$ev.textLen -eq $dedupe.Length) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "seq-monotonic"
Check "C13 clipboard.changed seq strictly increasing across the run" `
  ($ev -and $ev.strictlyIncreasing -eq $true -and [int]$ev.count -ge 8 -and [int]$ev.first -ge 1 -and [int]$ev.last -gt [int]$ev.first) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "reload-probe"
Check "C8 refresh invariant: page text empty while host reports clipboard text" `
  ($ev -and $ev.connected -eq $true -and [string]$ev.text -eq "" -and $ev.syncHasText -eq $true) `
  ($ev | ConvertTo-Json -Compress)

$ev = Get-Ev "done"
Check "session completed (test.done)" ($ev -ne $null) ""

Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# ---------- 7. report ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = if ($pass -eq $total -and $exitCode -eq 0) { "PASS" } else { "FAIL" }

$report = [pscustomobject]@{
  stage    = "1-part3"
  overall  = $overall
  exitCode = $exitCode
  pass     = $pass
  total    = $total
  orderSample = $order
  denyDuring = $denyDuring
  denyAfter = $denyAfter
  helperExit = $hx
  helperLog = @($helperLog)
  checks   = $checks
}
$report | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $outDir "part3-report.json") -Encoding UTF8
Write-Output ""
Write-Output ("PART3 OVERALL: " + $overall + " (checks " + $pass + "/" + $total + ", exit=" + $exitCode + ")")

# remove staged product copies (single source of truth stays in app/web)
Remove-Item (Join-Path $pageRoot "js"), (Join-Path $pageRoot "css") -Recurse -Force -ErrorAction SilentlyContinue

if ($overall -ne "PASS") { exit 5 }
exit 0
