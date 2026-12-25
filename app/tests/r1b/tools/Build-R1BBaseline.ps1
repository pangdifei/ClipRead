# Stage A: build a clean Release Host from the approved baseline in a detached worktree.
# Does NOT run P1/P2. No SkipBuild/reuse path.
# PowerShell 5.1 compatible.

[CmdletBinding()]
param(
    [string]$SourceRef = 'a6a195d',
    [string]$WorktreeRoot = '',
    [string]$ArtifactDir = '',
    [string]$EvidenceDir = ''
)

$ErrorActionPreference = 'Stop'
$ApprovedCommit = 'a6a195daf00e4a854ba2028f524d1d7ff371d782'
$ApprovedSha256 = '90CBFD35043E972D4762FD239B0095EBCAF2D598955BCD748F4BF3B805259B80'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
if (-not $WorktreeRoot) { $WorktreeRoot = Join-Path $env:TEMP 'deveco\clipread-r1b\src-a6a195d-lf' }
if (-not $ArtifactDir) { $ArtifactDir = Join-Path $env:TEMP 'deveco\clipread-r1b\artifacts' }
if (-not $EvidenceDir) { $EvidenceDir = Join-Path $env:TEMP 'deveco\clipread-r1b\stageA-build-evidence-lf' }

$evidence = [ordered]@{
    stage = 'R1-B Stage A build'; startedAt = (Get-Date).ToString('o')
    repoRoot = $repoRoot; sourceRef = $SourceRef
    approvedCommit = $ApprovedCommit; approvedSha256 = $ApprovedSha256
    worktreeRoot = $WorktreeRoot; artifactDir = $ArtifactDir; evidenceDir = $EvidenceDir
    status = 'FAIL'; error = ''
}

function Save-Evidence {
    param($Evidence)
    New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null
    $path = Join-Path $EvidenceDir 'build-evidence.json'
    $tmp = $path + '.tmp-' + [guid]::NewGuid().ToString('N')
    $plain = [pscustomobject]@{
        stage = [string]$Evidence.stage
        startedAt = [string]$Evidence.startedAt
        finishedAt = [string]$Evidence.finishedAt
        status = [string]$Evidence.status
        error = [string]$Evidence.error
        repoRoot = [string]$Evidence.repoRoot
        sourceRef = [string]$Evidence.sourceRef
        sourceHead = [string]$Evidence.sourceHead
        sourceMainBlob = [string]$Evidence.sourceMainBlob
        approvedCommit = [string]$Evidence.approvedCommit
        approvedSha256 = [string]$Evidence.approvedSha256
        worktreeRoot = [string]$Evidence.worktreeRoot
        worktreeHead = [string]$Evidence.worktreeHead
        worktreeMainBlob = [string]$Evidence.worktreeMainBlob
        worktreeStatusBefore = @($Evidence.worktreeStatusBefore | ForEach-Object { [string]$_ })
        worktreeStatusAfter = @($Evidence.worktreeStatusAfter | ForEach-Object { [string]$_ })
        appJsHasCrlf = [bool]$Evidence.appJsHasCrlf
        importEmbed = [string]$Evidence.importEmbed
        verifyEmbed = [string]$Evidence.verifyEmbed
        artifactDir = [string]$Evidence.artifactDir
        artifactPath = [string]$Evidence.artifactPath
        artifactSha256 = [string]$Evidence.artifactSha256
        artifactBytes = $Evidence.artifactBytes
        buildExeSha256 = [string]$Evidence.buildExeSha256
        buildExeBytes = $Evidence.buildExeBytes
        cmakeCache = @($Evidence.cmakeCache | ForEach-Object { [string]$_ })
        worktreesBefore = @($Evidence.worktreesBefore | ForEach-Object { [string]$_ })
        worktreesAfter = @($Evidence.worktreesAfter | ForEach-Object { [string]$_ })
        configureLog = [string]$Evidence.configureLog
        buildLog = [string]$Evidence.buildLog
    }
    $json = $plain | ConvertTo-Json -Depth 8
    $enc = New-Object System.Text.UTF8Encoding($false)
    try {
        [System.IO.File]::WriteAllText($tmp, $json, $enc)
        $null = Get-Content -LiteralPath $tmp -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        Move-Item -LiteralPath $tmp -Destination $path -Force -ErrorAction Stop
        return $path
    } catch {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        throw $_.Exception
    }
}

function Save-EvidenceSafe {
    param($Evidence)
    try { return (Save-Evidence -Evidence $Evidence) }
    catch {
        $failurePath = Join-Path $EvidenceDir ('build-evidence-save-failure-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.txt')
        try {
            New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null
            [System.IO.File]::WriteAllText($failurePath, ("evidence save failed: " + $_.Exception.Message + "`r`noriginal error: " + $Evidence.error), (New-Object System.Text.UTF8Encoding($false)))
        } catch { }
        Write-Error ("EVIDENCE SAVE FAILED: " + $_.Exception.Message + " failureNote=" + $failurePath)
        return $null
    }
}

function Invoke-Git {
    param([string[]]$Arguments, [string]$Tag)
    New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null
    $out = Join-Path $EvidenceDir ('git-' + $Tag + '.out')
    $err = Join-Path $EvidenceDir ('git-' + $Tag + '.err')
    $p = Start-Process -FilePath 'git' -ArgumentList $Arguments -NoNewWindow -Wait -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    $outText = ''; $errText = ''
    if (Test-Path -LiteralPath $out) { $outText = Get-Content -LiteralPath $out -Raw }
    if (Test-Path -LiteralPath $err) { $errText = Get-Content -LiteralPath $err -Raw }
    return [pscustomobject]@{ Ok = ($p.ExitCode -eq 0); ExitCode = [int]$p.ExitCode; Out = [string]$outText; Err = [string]$errText }
}

try {
    $worktreesBefore = Invoke-Git -Arguments @('-C', $repoRoot, 'worktree', 'list', '--porcelain') -Tag 'worktree-list-before'
    if (-not $worktreesBefore.Ok) { throw ('git worktree list failed: ' + $worktreesBefore.Err) }
    $evidence.worktreesBefore = @($worktreesBefore.Out -split "`r?`n" | Where-Object { $_ -ne '' })

    $head = Invoke-Git -Arguments @('-C', $repoRoot, 'rev-parse', $SourceRef) -Tag 'rev-parse-source'
    if (-not $head.Ok) { throw ('git rev-parse source failed: ' + $head.Err) }
    $evidence.sourceHead = $head.Out.Trim()
    if ($evidence.sourceHead -ne $ApprovedCommit) { throw ('source commit is not approved baseline: ' + $evidence.sourceHead) }

    $sourceBlob = Invoke-Git -Arguments @('-C', $repoRoot, 'rev-parse', ($SourceRef + ':app/host/main.cpp')) -Tag 'rev-parse-main-blob'
    if (-not $sourceBlob.Ok) { throw ('git rev-parse main blob failed: ' + $sourceBlob.Err) }
    $evidence.sourceMainBlob = $sourceBlob.Out.Trim()

    if (Test-Path -LiteralPath $WorktreeRoot) { throw "WorktreeRoot already exists; refusing reuse: $WorktreeRoot" }
    New-Item -ItemType Directory -Path (Split-Path -Parent $WorktreeRoot) -Force | Out-Null
    New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null
    $add = Invoke-Git -Arguments @('-c', 'core.autocrlf=false', '-C', $repoRoot, 'worktree', 'add', '--detach', $WorktreeRoot, $SourceRef) -Tag 'worktree-add'
    if (-not $add.Ok -or -not (Test-Path -LiteralPath $WorktreeRoot)) { throw ('git worktree add failed: ' + $add.Err) }

    $wtHead = Invoke-Git -Arguments @('-c', 'core.autocrlf=false', '-C', $WorktreeRoot, 'rev-parse', 'HEAD') -Tag 'worktree-head'
    if (-not $wtHead.Ok) { throw ('worktree rev-parse failed: ' + $wtHead.Err) }
    $evidence.worktreeHead = $wtHead.Out.Trim()
    if ($evidence.worktreeHead -ne $evidence.sourceHead) { throw ('worktree HEAD mismatch: ' + $evidence.worktreeHead) }

    $wtStatus = Invoke-Git -Arguments @('-c', 'core.autocrlf=false', '-C', $WorktreeRoot, 'status', '--porcelain=v1') -Tag 'worktree-status-before'
    if (-not $wtStatus.Ok) { throw ('worktree status failed: ' + $wtStatus.Err) }
    $evidence.worktreeStatusBefore = @($wtStatus.Out -split "`r?`n" | Where-Object { $_ -ne '' })
    if ($evidence.worktreeStatusBefore.Count -ne 0) { throw ('worktree is not clean before build: ' + ($evidence.worktreeStatusBefore -join '; ')) }

    $wtBlob = Invoke-Git -Arguments @('-c', 'core.autocrlf=false', '-C', $WorktreeRoot, 'hash-object', 'app/host/main.cpp') -Tag 'worktree-main-blob'
    if (-not $wtBlob.Ok) { throw ('worktree hash-object failed: ' + $wtBlob.Err) }
    $evidence.worktreeMainBlob = $wtBlob.Out.Trim()
    if ($evidence.worktreeMainBlob -ne $evidence.sourceMainBlob) { throw ('main.cpp blob mismatch: ' + $evidence.worktreeMainBlob) }

    $appJs = Join-Path $WorktreeRoot 'app\web\js\app.js'
    $b = [System.IO.File]::ReadAllBytes($appJs)
    $hasCrlf = $false
    for ($i = 0; $i -lt ($b.Length - 1); $i++) { if ($b[$i] -eq 13 -and $b[$i + 1] -eq 10) { $hasCrlf = $true; break } }
    $evidence.appJsHasCrlf = $hasCrlf
    if ($hasCrlf) { throw 'worktree app.js contains CRLF' }

    $appDir = Join-Path $WorktreeRoot 'app'
    $buildDir = Join-Path $appDir 'build'
    $configureLog = Join-Path $EvidenceDir 'cmake-configure.log'
    $buildLog = Join-Path $EvidenceDir 'cmake-build.log'
    $evidence.configureLog = $configureLog; $evidence.buildLog = $buildLog
    $configureArgs = @('-S', $appDir, '-B', $buildDir, '-G', 'Visual Studio 17 2022', '-A', 'x64')
    $configureOut = @(& cmake @configureArgs 2>&1)
    $configureOut | Set-Content -LiteralPath $configureLog -Encoding UTF8
    if ($LASTEXITCODE -ne 0) { throw ('cmake configure failed: ' + ($configureOut -join "`n")) }
    $buildOut = @(& cmake --build $buildDir --config Release -- /nodeReuse:false 2>&1)
    $buildOut | Set-Content -LiteralPath $buildLog -Encoding UTF8
    if ($LASTEXITCODE -ne 0) { throw ('cmake build failed: ' + ($buildOut -join "`n")) }

    $wtStatusAfter = Invoke-Git -Arguments @('-c', 'core.autocrlf=false', '-C', $WorktreeRoot, 'status', '--porcelain=v1') -Tag 'worktree-status-after'
    if (-not $wtStatusAfter.Ok) { throw ('worktree status after failed: ' + $wtStatusAfter.Err) }
    $evidence.worktreeStatusAfter = @($wtStatusAfter.Out -split "`r?`n" | Where-Object { $_ -ne '' })
    $unexpected = @($evidence.worktreeStatusAfter | Where-Object { $_.Trim() -ne 'M app/host/web_embed.hpp' })
    if ($unexpected.Count -gt 0) { throw ('unexpected worktree changes after build: ' + ($unexpected -join '; ')) }

    $verifyLog = Join-Path $EvidenceDir 'verify-embed.log'
    Push-Location $WorktreeRoot
    try { $verifyOut = @(& node scripts\verify-embed.js 2>&1); $verifyCode = $LASTEXITCODE } finally { Pop-Location }
    $verifyOut | Set-Content -LiteralPath $verifyLog -Encoding UTF8
    if ($verifyCode -ne 0) { throw ('verify-embed failed: ' + ($verifyOut -join "`n")) }
    $evidence.verifyEmbed = 'PASS (scripts/verify-embed.js: 6 assets)'

    $importLog = Join-Path $EvidenceDir 'verify-embed-import.log'
    $importScript = Join-Path $PSScriptRoot 'Verify-EmbedImport.js'
    $importOut = @(& node $importScript $WorktreeRoot 2>&1)
    $importCode = $LASTEXITCODE
    $importOut | Set-Content -LiteralPath $importLog -Encoding UTF8
    if ($importCode -ne 0) { throw ('import.js embed verification failed: ' + ($importOut -join "`n")) }
    $evidence.importEmbed = 'PASS (kJsImport byte-exact)'

    $exe = Join-Path $buildDir 'Release\clipread_host.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw ('built host missing: ' + $exe) }
    $buildHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    $buildBytes = (Get-Item -LiteralPath $exe).Length
    $evidence.buildExeSha256 = $buildHash
    $evidence.buildExeBytes = $buildBytes

    $artifactTargetDir = Join-Path $ArtifactDir $SourceRef
    New-Item -ItemType Directory -Path $artifactTargetDir -Force | Out-Null
    $artifactExe = Join-Path $artifactTargetDir 'clipread_host.exe'
    Copy-Item -LiteralPath $exe -Destination $artifactExe -Force
    $artifactHash = (Get-FileHash -LiteralPath $artifactExe -Algorithm SHA256).Hash
    $artifactBytes = (Get-Item -LiteralPath $artifactExe).Length
    if ($artifactHash -ne $buildHash -or $artifactBytes -ne $buildBytes) {
        throw ('artifact copy mismatch: build=' + $buildHash + '/' + $buildBytes + ' artifact=' + $artifactHash + '/' + $artifactBytes)
    }
    $evidence.artifactPath = $artifactExe
    $evidence.artifactSha256 = $artifactHash
    $evidence.artifactBytes = $artifactBytes

    $cachePath = Join-Path $buildDir 'CMakeCache.txt'
    if (Test-Path -LiteralPath $cachePath) {
        $evidence.cmakeCache = @(Select-String -Path $cachePath -Pattern '^(CMAKE_GENERATOR|CMAKE_CXX_COMPILER|CMAKE_GENERATOR_PLATFORM|CMAKE_BUILD_TYPE):' | ForEach-Object { $_.Line })
    }
    $worktreesAfter = Invoke-Git -Arguments @('-C', $repoRoot, 'worktree', 'list', '--porcelain') -Tag 'worktree-list-after'
    if (-not $worktreesAfter.Ok) { throw ('git worktree list after failed: ' + $worktreesAfter.Err) }
    $evidence.worktreesAfter = @($worktreesAfter.Out -split "`r?`n" | Where-Object { $_ -ne '' })
    $evidence.status = 'PASS'
    $evidence.finishedAt = (Get-Date).ToString('o')
    $evidencePath = Save-Evidence -Evidence $evidence
    Write-Output ('BUILD PASS artifact=' + $artifactExe + ' sha256=' + $artifactHash)
    Write-Output ('BUILD PASS worktree=' + $WorktreeRoot)
    Write-Output ('BUILD PASS evidence=' + $evidencePath)
    exit 0
} catch {
    $evidence.status = 'FAIL'
    $evidence.error = $_.Exception.Message
    $evidence.finishedAt = (Get-Date).ToString('o')
    try {
        $wt = Invoke-Git -Arguments @('-C', $repoRoot, 'worktree', 'list', '--porcelain') -Tag 'worktree-list-failure'
        if ($wt.Ok) { $evidence.worktreesAfter = @($wt.Out -split "`r?`n" | Where-Object { $_ -ne '' }) }
    } catch { }
    $path = Save-EvidenceSafe -Evidence $evidence
    Write-Error ('BUILD FAIL: ' + $_.Exception.Message + ' evidence=' + $path)
    exit 1
}
