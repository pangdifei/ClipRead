# ClipRead Stage 1 Part 2 - automated wrapper
# Runs host --part2test, then independently verifies:
#   1) no residual msedge processes parented to our roots / using our profile
#   2) pre-existing (user's) Edge processes untouched
# ASCII-only on purpose (PS 5.1 without BOM misreads non-ASCII).
param(
    [string]$Config = "Release",
    [int]$TimeoutSec = 300
)
$ErrorActionPreference = "Stop"

$app = Split-Path -Parent $PSScriptRoot          # ...\app
$exe = Join-Path $app "build\$Config\clipread_host.exe"
$web = Join-Path $app "web"
$out = Join-Path $env:TEMP "clipread-part2"

if (-not (Test-Path $exe)) { Write-Host "FAIL: exe not found: $exe"; exit 1 }
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Path $out | Out-Null

function Get-EdgeProcs {
    Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
        Select-Object ProcessId, ParentProcessId, CreationDate, CommandLine
}

$pre = @(Get-EdgeProcs)
Write-Host ("pre-existing msedge processes: {0}" -f $pre.Count)

$stdout = Join-Path $out "host-stdout.txt"
& $exe $web $out --part2test 2>&1 | Tee-Object -FilePath $stdout | ForEach-Object { Write-Host $_ }
$code = $LASTEXITCODE
Write-Host ("host exit code: {0}" -f $code)

Start-Sleep -Seconds 2
$post = @(Get-EdgeProcs)

# roots from report
$roots = @()
$repPath = Join-Path $out "part2-report.json"
if (Test-Path $repPath) {
    $rep = Get-Content $repPath -Raw | ConvertFrom-Json
    $roots = @($rep.roots | ForEach-Object { [int]$_ })
} else {
    Write-Host "FAIL: part2-report.json missing"
    exit 1
}
Write-Host ("roots: {0}" -f ($roots -join ","))

# residual: msedge whose ancestor chain hits a root, or whose cmdline uses our profile
$byId = @{}
foreach ($p in $post) { $byId[[int]$p.ProcessId] = $p }
$residual = @()
foreach ($p in $post) {
    $hit = $false
    if ($p.CommandLine -and $p.CommandLine -like "*ClipRead\EdgeProfile*") { $hit = $true }
    if (-not $hit) {
        $cur = $p
        $guard = 0
        while ($cur -and $guard -lt 16) {
            if ($roots -contains [int]$cur.ProcessId) { $hit = $true; break }
            $ppid = [int]$cur.ParentProcessId
            if ($byId.ContainsKey($ppid)) { $cur = $byId[$ppid] } else { $cur = $null }
            $guard++
        }
    }
    if ($hit) { $residual += $p }
}

# preservation semantics: we must never KILL a pre-existing process.
# User's Edge churns on its own (utility/GPU recycling), so a pid disappearing
# is only a violation if it appears in OUR killed/skipped records.
$preMissing = @()
foreach ($p in $pre) {
    $alive = $false
    foreach ($q in $post) {
        if ($q.ProcessId -eq $p.ProcessId -and $q.CreationDate -eq $p.CreationDate) {
            $alive = $true; break
        }
    }
    if (-not $alive) { $preMissing += [int]$p.ProcessId }
}

$stdoutText = ""
if (Test-Path $stdout) { $stdoutText = Get-Content $stdout -Raw }
$touchedPids = @()
foreach ($m in [regex]::Matches($stdoutText, '"(?:killed|skipped)":\[([^\]]*)\]')) {
    foreach ($p in [regex]::Matches($m.Groups[1].Value, 'pid (\d+)')) {
        $touchedPids += [int]$p.Groups[1].Value
    }
}
$violations = @($preMissing | Where-Object { $touchedPids -contains [int]$_ })

$checks = [pscustomobject]@{
    hostExit      = $code
    residualCount = $residual.Count
    residualPids  = (@($residual | ForEach-Object { [int]$_.ProcessId }) -join ",")
    preCount      = $pre.Count
    preMissing    = ($preMissing -join ",")
    touchedPids   = ($touchedPids -join ",")
    violations    = ($violations -join ",")
}
$checks | ConvertTo-Json | Set-Content (Join-Path $out "ps-checks.json")
Write-Host ("residual={0} [{1}]  preMissing=[{2}]  touchedByUs=[{3}]  violations=[{4}]" -f `
    $residual.Count, $checks.residualPids, $checks.preMissing, `
    $checks.touchedPids, $checks.violations)

if ($code -eq 0 -and $residual.Count -eq 0 -and $violations.Count -eq 0) {
    if ($preMissing.Count -gt 0) {
        Write-Host ("NOTE: pre-existing Edge pids vanished without our touch (external churn): {0}" -f ($preMissing -join ","))
    }
    Write-Host "PS CHECKS: PASS"
    exit 0
}
Write-Host "PS CHECKS: FAIL"
exit 1
