# ClipRead B1-B9 specialized gate - skeleton smoke driver (ASCII only)
#
# Scope: infrastructure only.
#   1) stage the page + product js/css into a unique temp webRoot (never the repo)
#   2) launch host --readertest with that webRoot
#   3) wait for autolock-boot + test.done, assert host exit and Edge cleanup
#   4) archive raw artifacts under a unique runId directory
#   5) remove only this run's temp directory contents
#
# No B1-B9 scenario is implemented here. No product file is modified.
# Serial execution is required: Edge profile cleanup is profile-wide.
$ErrorActionPreference = "Stop"

$pageRoot = $PSScriptRoot
$appDir   = Split-Path -Parent (Split-Path -Parent $pageRoot)   # ...\app
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"

# Unique per run: never delete or overwrite another run's evidence/events.
$runId    = (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ([guid]::NewGuid().ToString("N").Substring(0, 8))
$outDir   = Join-Path $env:TEMP ("clipread-autolock-" + $runId)
$webRoot  = Join-Path $outDir "web"
$evidence = Join-Path $outDir "evidence"

if (-not (Test-Path $exe)) {
  # Do not exit early: the run still produces a standardized failure report.
  Write-Output "WARN: host binary not found: $exe (build first)"
}

# ---------- 1. preflight: residual Edge on the ClipRead test profile ----------
# Serial gate execution only: this cleanup is profile-wide, not runId-scoped.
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
  Copy-Item (Join-Path $pageRoot "index.html")        (Join-Path $webRoot "index.html") -Force
  Copy-Item (Join-Path $appDir "web\js\rpc.js")       (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\reader.js")    (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\import.js")    (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\normalize.js") (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\js\app.js")       (Join-Path $webRoot "js")  -Force
  Copy-Item (Join-Path $appDir "web\css\app.css")     (Join-Path $webRoot "css") -Force

  # ---------- 3. launch host --readertest ----------
  Write-Output "=== launching host --readertest (autolock skeleton, run $runId) ==="
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $webRoot + '" "' + $outDir + '" --readertest'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  # Drain pipes immediately: host logLine() blocks if the redirected pipe fills.
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  $deadline = (Get-Date).AddSeconds(60)
  while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
  }
  if (-not $proc.HasExited) {
    Write-Output "TIMEOUT: host did not exit within 60s; killing"
    try { Stop-Process -Id $proc.Id -Force } catch {}
    Start-Sleep -Seconds 1
    $proc.WaitForExit(10000) | Out-Null
    if (-not $proc.HasExited) {
      # Do not read ExitCode while the process may still be alive.
      $proc.WaitForExit(20000) | Out-Null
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
$evDone = Get-Ev "autolock-done"
$evFatal = Get-Ev "fatal"

Check "staging/launch completed without exception" `
  (-not $launchError) `
  ("launchError=" + $(if ($launchError) { $launchError } else { "none" }))

Check "boot: product chain loaded, host connected, state+reader probes present" `
  ($evBoot -and $evBoot.ok -eq $true -and $evBoot.connected -eq $true -and `
   $evBoot.hasState -eq $true -and $evBoot.hasReader -eq $true -and `
   $evBoot.currentTaskToken -eq $false -and $evBoot.pendingRead -eq $false) `
  ($(if ($evBoot) { $evBoot | ConvertTo-Json -Compress } else { "missing" }))

Check "session completed: autolock-done reported, no fatal" `
  ($evDone -and -not $evFatal) `
  ("done=" + $(if ($evDone) { "yes" } else { "missing" }) +
   " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))

Check "host exit confirmed and code 0" `
  ($hostExitConfirmed -and $exitCode -eq 0) `
  ("confirmed=" + $hostExitConfirmed + " exitCode=" + $(if ($hostExitConfirmed) { $exitCode } else { "unconfirmed" }))

Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# ---------- 6. archive evidence (outside repo, same runId) ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = if ($pass -eq $total -and $hostExitConfirmed -and $exitCode -eq 0) { "PASS" } else { "FAIL" }

$report = [pscustomobject]@{
  stage             = "2B-autolock-skeleton"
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
  records           = @($evBoot, $evDone, $evFatal | Where-Object { $_ })
}
$report | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $outDir "autolock-skeleton-report.json") -Encoding UTF8

New-Item -ItemType Directory $evidence -Force | Out-Null
foreach ($f in @("gesture-events.jsonl", "host-stdout.txt", "host-stderr.txt",
                 "host.log", "autolock-skeleton-report.json")) {
  $src = Join-Path $outDir $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $evidence $f) -Force }
}

Write-Output ""
Write-Output ("RUN ID: " + $runId)
Write-Output ("EVIDENCE: " + $evidence)
Write-Output ("AUTOLOCK-SKELETON OVERALL: " + $overall + " (checks " + $pass + "/" + $total + ", exit=" + $(if ($hostExitConfirmed) { $exitCode } else { "unconfirmed" }) + ")")
if ($overall -ne "PASS") { exit 5 }
exit 0
