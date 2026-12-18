# ClipRead B1-B9 specialized gate - skeleton smoke driver (ASCII only)
#
# Scope: infrastructure only.
#   1) stage product js/css into this page root
#   2) launch host --readertest with this page as webRoot
#   3) wait for autolock-boot + test.done, assert host exit and Edge cleanup
#   4) archive raw artifacts outside the repo
#   5) remove staged product copies
#
# No B1-B9 scenario is implemented here. No product file is modified.
$ErrorActionPreference = "Stop"

$pageRoot = $PSScriptRoot
$appDir   = Split-Path -Parent (Split-Path -Parent $pageRoot)   # ...\app
$exe      = Join-Path $appDir "build\Release\clipread_host.exe"
$outDir   = Join-Path $env:TEMP "clipread-autolock-skeleton"
$stamp    = Get-Date -Format "yyyyMMdd-HHmmss"
$evidence = Join-Path $env:TEMP ("clipread-autolock-evidence-" + $stamp)

if (-not (Test-Path $exe)) {
  Write-Output "FAIL: host binary not found: $exe (build first)"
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

# ---------- 2. stage product assets ----------
New-Item -ItemType Directory (Join-Path $pageRoot "js")  -Force | Out-Null
New-Item -ItemType Directory (Join-Path $pageRoot "css") -Force | Out-Null
Copy-Item (Join-Path $appDir "web\js\rpc.js")       (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\reader.js")    (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\import.js")    (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\normalize.js") (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\js\app.js")       (Join-Path $pageRoot "js")  -Force
Copy-Item (Join-Path $appDir "web\css\app.css")     (Join-Path $pageRoot "css") -Force

# ---------- 3. launch host --readertest ----------
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory $outDir -Force | Out-Null
$stdout = Join-Path $outDir "host-stdout.txt"
$stderr = Join-Path $outDir "host-stderr.txt"
$eventsPath = Join-Path $outDir "gesture-events.jsonl"

$proc = $null
$exitCode = -1
try {
  Write-Output "=== launching host --readertest (autolock skeleton) ==="
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = '"' + $pageRoot + '" "' + $outDir + '" --readertest'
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
  }
  if (-not $proc.WaitForExit(30000)) {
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

Check "boot: product chain loaded, host connected, state+reader probes present" `
  ($evBoot -and $evBoot.ok -eq $true -and $evBoot.connected -eq $true -and `
   $evBoot.hasState -eq $true -and $evBoot.hasReader -eq $true -and `
   $evBoot.currentTaskToken -eq $false -and $evBoot.pendingRead -eq $false) `
  ($(if ($evBoot) { $evBoot | ConvertTo-Json -Compress } else { "missing" }))

Check "session completed: autolock-done reported, no fatal" `
  ($evDone -and -not $evFatal) `
  ("done=" + $(if ($evDone) { "yes" } else { "missing" }) +
   " fatal=" + $(if ($evFatal) { ($evFatal | ConvertTo-Json -Compress) } else { "none" }))

Check "host exit code 0" ($exitCode -eq 0) "exitCode=$exitCode"

Start-Sleep -Milliseconds 800
$profileEdge = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
                 Where-Object { $_.CommandLine -like '*ClipRead\EdgeProfile*' }).Count
Check "cleanup: no residual profile Edge processes" ($profileEdge -eq 0) "profileEdge=$profileEdge"

# ---------- 6. archive evidence (outside repo) ----------
$pass = @($checks | Where-Object { $_.ok }).Count
$total = $checks.Count
$overall = if ($pass -eq $total -and $exitCode -eq 0) { "PASS" } else { "FAIL" }

$report = [pscustomobject]@{
  stage    = "2B-autolock-skeleton"
  overall  = $overall
  exitCode = $exitCode
  pass     = $pass
  total    = $total
  checks   = $checks
  records  = @($evBoot, $evDone, $evFatal | Where-Object { $_ })
}
$report | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $outDir "autolock-skeleton-report.json") -Encoding UTF8

New-Item -ItemType Directory $evidence -Force | Out-Null
foreach ($f in @("gesture-events.jsonl", "host-stdout.txt", "host-stderr.txt",
                 "host.log", "autolock-skeleton-report.json")) {
  $src = Join-Path $outDir $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $evidence $f) -Force }
}

# ---------- 7. remove staged product copies ----------
Remove-Item (Join-Path $pageRoot "js"), (Join-Path $pageRoot "css") -Recurse -Force -ErrorAction SilentlyContinue

Write-Output ""
Write-Output ("EVIDENCE: " + $evidence)
Write-Output ("AUTOLOCK-SKELETON OVERALL: " + $overall + " (checks " + $pass + "/" + $total + ", exit=" + $exitCode + ")")
if ($overall -ne "PASS") { exit 5 }
exit 0
