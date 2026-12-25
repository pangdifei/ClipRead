# R1-B evidence helpers (raw files stay; result.json is derived).

function New-R1BCheckList {
    $list = New-Object System.Collections.ArrayList
    return ,$list
}

# Name is explicit: returns $true when the check FAILED, so callers can use
#   $fail = $fail -or (Add-R1BCheckFailed ...)
function Add-R1BCheckFailed {
    param(
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][System.Collections.ArrayList]$Checks,
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][bool]$Ok,
        [string]$Detail = ''
    )
    [void]$Checks.Add([pscustomobject]@{
        name   = $Name
        ok     = [bool]$Ok
        detail = [string]$Detail
    })
    if (-not $Ok) { return $true }
    return $false
}

function Save-R1BResult {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Result
    )
    $path = Join-Path $Context.Evidence 'result.json'
    Write-R1BJson -Path $path -Object $Result
    return $path
}

function Get-R1BOverallStatus {
    param(
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][System.Collections.ArrayList]$Checks,
        [bool]$Inconclusive = $false,
        [bool]$Failed = $false
    )
    if ($Failed) { return 'FAIL' }
    foreach ($c in $Checks) {
        if (-not $c.ok) { return 'FAIL' }
    }
    if ($Inconclusive) { return 'INCONCLUSIVE' }
    return 'PASS'
}

function Get-R1BA6ArtifactTable {
    return @(
        [pscustomobject]@{ Key = 'run'; Path = 'run.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S0'; MinLength = 64; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'real-config-before'; Path = 'real-config-before.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S0'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'real-config-after'; Path = 'real-config-after.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'config-before'; Path = 'config-before.json'; RequiredCount = 1; Phase = 'P2'; Stage = 'S0'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'config-after'; Path = 'config-after.json'; RequiredCount = 1; Phase = 'P2'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-global-before'; Path = 'temp-global-before.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S0'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-global-after'; Path = 'temp-global-after.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-isolated-before'; Path = 'temp-isolated-before.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S0'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-isolated-after'; Path = 'temp-isolated-after.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-window-events'; Path = 'temp-window-events.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-residue-classification'; Path = 'temp-residue-classification.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_residual'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'temp-audit'; Path = 'temp-audit.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'process-tree'; Path = 'process-tree.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_residual'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'msedge-before'; Path = 'msedge-before.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S0'; MinLength = 2; AllowEmpty = $true; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'processes-after-10s'; Path = 'processes-after-10s.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_residual'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'r1b-parent-before'; Path = 'r1b-parent-before.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S0'; MinLength = 2; AllowEmpty = $true; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'r1b-parent-after'; Path = 'r1b-parent-after.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 2; AllowEmpty = $true; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'windows'; Path = 'windows.json'; RequiredCount = 1; Phase = 'P1'; Stage = 'S_residual'; MinLength = 2; AllowEmpty = $true; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'action'; Path = 'action.json'; RequiredCount = 1; Phase = 'P1'; Stage = 'S_final'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'cleanup-identity'; Path = 'cleanup-identity.json'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_cleanup'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'locks'; Path = 'locks.json'; RequiredCount = 1; Phase = 'P2'; Stage = 'S0'; MinLength = 32; AllowEmpty = $false; ParseJson = $true; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'stdout'; Path = 'stdout.txt'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 0; AllowEmpty = $true; ParseJson = $false; Scope = 'out'; Wildcard = $false },
        [pscustomobject]@{ Key = 'stderr'; Path = 'stderr.txt'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 0; AllowEmpty = $true; ParseJson = $false; Scope = 'out'; Wildcard = $false },
        [pscustomobject]@{ Key = 'host-log'; Path = 'host.log'; RequiredCount = 1; Phase = 'Both'; Stage = 'S_final'; MinLength = 1; AllowEmpty = $false; ParseJson = $false; Scope = 'out'; Wildcard = $false },
        [pscustomobject]@{ Key = 'http-root'; Path = 'http-root.txt'; RequiredCount = 1; Phase = 'P1'; Stage = 'S_residual'; MinLength = 8; AllowEmpty = $false; ParseJson = $false; Scope = 'evidence'; Wildcard = $false },
        [pscustomobject]@{ Key = 'web-index'; Path = 'index.html'; RequiredCount = 1; Phase = 'P1'; Stage = 'S0'; MinLength = 64; AllowEmpty = $false; ParseJson = $false; Scope = 'web'; Wildcard = $false },
        [pscustomobject]@{ Key = 'git-out'; Path = 'git-capture\*.out'; RequiredCount = 3; Phase = 'Both'; Stage = 'S0'; MinLength = 0; AllowEmpty = $true; ParseJson = $false; Scope = 'evidence'; Wildcard = $true },
        [pscustomobject]@{ Key = 'git-err'; Path = 'git-capture\*.err'; RequiredCount = 3; Phase = 'Both'; Stage = 'S0'; MinLength = 0; AllowEmpty = $true; ParseJson = $false; Scope = 'evidence'; Wildcard = $true }
    )
}

function Get-R1BA6StageState {
    param(
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)][string]$Stage
    )
    if ($null -eq $Audit.StageState) { return $null }
    if (-not $Audit.StageState.Contains($Stage)) { return $null }
    $entry = $Audit.StageState[$Stage]
    if ($null -eq $entry) { return $null }
    return [string]$entry.State
}

function Resolve-R1BA6Path {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Artifact
    )
    if ($Artifact.Scope -eq 'web') {
        return (Join-Path $Context.Web $Artifact.Path)
    }
    if ($Artifact.Scope -eq 'out') {
        return (Join-Path $Context.Out $Artifact.Path)
    }
    return (Join-Path $Context.Evidence $Artifact.Path)
}

function Test-R1BA6File {
    param(
        [Parameter(Mandatory = $true)][string]$FullPath,
        [Parameter(Mandatory = $true)]$Artifact
    )
    $row = [pscustomobject]@{
        exists = $false
        bytes = [int64]0
        ok = $false
        status = ''
        detail = ''
    }
    $row.exists = [bool](Test-Path -LiteralPath $FullPath -PathType Leaf)
    if (-not $row.exists) {
        $row.status = 'MISSING'
        $row.detail = 'file missing'
        return $row
    }
    try {
        $row.bytes = [int64](Get-Item -LiteralPath $FullPath -ErrorAction Stop).Length
    } catch {
        $row.status = 'INCONCLUSIVE'
        $row.detail = 'stat failed: ' + $_.Exception.Message
        return $row
    }
    if ($row.bytes -eq 0 -and -not [bool]$Artifact.AllowEmpty) {
        $row.status = 'FAIL'
        $row.detail = 'empty file is not allowed'
        return $row
    }
    if ($row.bytes -lt [int]$Artifact.MinLength) {
        $row.status = 'FAIL'
        $row.detail = ('below minLength: ' + $row.bytes + ' < ' + $Artifact.MinLength)
        return $row
    }
    if ([bool]$Artifact.ParseJson) {
        if ($row.bytes -eq 0) {
            $row.status = 'FAIL'
            $row.detail = 'empty JSON is not valid JSON'
            return $row
        }
        try {
            $text = [System.IO.File]::ReadAllText($FullPath, [System.Text.Encoding]::UTF8)
        } catch {
            $row.status = 'INCONCLUSIVE'
            $row.detail = 'read failed: ' + $_.Exception.Message
            return $row
        }
        try {
            $null = ConvertFrom-Json -InputObject $text -ErrorAction Stop
        } catch {
            $row.status = 'FAIL'
            $row.detail = 'invalid JSON: ' + $_.Exception.Message
            return $row
        }
    }
    $row.status = 'OK'
    $row.ok = $true
    return $row
}

function Invoke-R1BA6 {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Audit
    )
    $table = Get-R1BA6ArtifactTable
    $rows = @()
    $failCount = 0
    $inconclusiveCount = 0
    $okCount = 0
    $skippedCount = 0
    $entityCount = 0
    $ruleCount = 0
    foreach ($artifact in $table) {
        if ($artifact.Phase -ne 'Both' -and $artifact.Phase -ne [string]$Context.Phase) {
            continue
        }
        $ruleCount++
        $entityCount += [int]$artifact.RequiredCount
        $stageState = Get-R1BA6StageState -Audit $Audit -Stage $artifact.Stage
        if (-not $stageState) {
            $rows += [pscustomobject]@{
                key = $artifact.Key; path = $artifact.Path; stage = $artifact.Stage; stageState = '';
                files = 0; expected = [int]$artifact.RequiredCount; status = 'INCONCLUSIVE';
                detail = 'stage state unknown'; ok = $false
            }
            $inconclusiveCount++
            continue
        }
        if ($stageState -eq 'NOT_REACHED') {
            $rows += [pscustomobject]@{
                key = $artifact.Key; path = $artifact.Path; stage = $artifact.Stage; stageState = 'NOT_REACHED';
                files = 0; expected = [int]$artifact.RequiredCount; status = 'SKIPPED';
                detail = 'stage not reached'; ok = $true
            }
            $skippedCount++
            continue
        }
        $full = Resolve-R1BA6Path -Context $Context -Artifact $artifact
        $files = @()
        if ($artifact.Wildcard) {
            $dir = Split-Path -Parent $full
            $pattern = Split-Path -Leaf $full
            if (Test-Path -LiteralPath $dir -PathType Container) {
                try {
                    $files = @(Get-ChildItem -LiteralPath $dir -Filter $pattern -File -ErrorAction Stop)
                } catch {
                    $rows += [pscustomobject]@{
                        key = $artifact.Key; path = $artifact.Path; stage = $artifact.Stage; stageState = $stageState;
                        files = 0; expected = [int]$artifact.RequiredCount; status = 'INCONCLUSIVE';
                        detail = 'wildcard enumeration failed: ' + $_.Exception.Message; ok = $false
                    }
                    $inconclusiveCount++
                    continue
                }
            }
            if ($files.Count -ne [int]$artifact.RequiredCount) {
                $status = 'FAIL'
                if ($stageState -eq 'INCOMPLETE') { $status = 'INCONCLUSIVE' }
                $rows += [pscustomobject]@{
                    key = $artifact.Key; path = $artifact.Path; stage = $artifact.Stage; stageState = $stageState;
                    files = $files.Count; expected = [int]$artifact.RequiredCount; status = $status;
                    detail = ('wildcard count ' + $files.Count + ' != ' + $artifact.RequiredCount); ok = $false
                }
                if ($status -eq 'FAIL') { $failCount++ } else { $inconclusiveCount++ }
                continue
            }
        } else {
            $files = @([pscustomobject]@{ FullName = $full })
        }
        $rowFail = $false
        $rowInconclusive = $false
        $details = @()
        foreach ($f in $files) {
            $check = Test-R1BA6File -FullPath $f.FullName -Artifact $artifact
            if ($check.status -eq 'FAIL') { $rowFail = $true; $details += ($f.FullName + ': ' + $check.detail) }
            elseif ($check.status -eq 'MISSING') {
                if ($stageState -eq 'COMPLETED') { $rowFail = $true } else { $rowInconclusive = $true }
                $details += ($f.FullName + ': missing')
            }
            elseif ($check.status -eq 'INCONCLUSIVE') { $rowInconclusive = $true; $details += ($f.FullName + ': ' + $check.detail) }
        }
        if ($stageState -eq 'INCOMPLETE') { $rowInconclusive = $true; $details += 'stage INCOMPLETE' }
        $status = 'OK'
        if ($rowFail) { $status = 'FAIL'; $failCount++ }
        elseif ($rowInconclusive) { $status = 'INCONCLUSIVE'; $inconclusiveCount++ }
        else { $status = 'OK'; $okCount++ }
        $rows += [pscustomobject]@{
            key = $artifact.Key; path = $artifact.Path; stage = $artifact.Stage; stageState = $stageState;
            files = $files.Count; expected = [int]$artifact.RequiredCount; status = $status;
            detail = ($details -join '; '); ok = ($status -eq 'OK')
        }
    }
    $verdict = 'CLEAN'
    if ($failCount -gt 0) { $verdict = 'FAIL' }
    elseif ($inconclusiveCount -gt 0) { $verdict = 'INCONCLUSIVE' }
    return [pscustomobject]@{
        verdict = $verdict
        rows = $rows
        ruleCount = $ruleCount
        entityCount = $entityCount
        okCount = $okCount
        failCount = $failCount
        inconclusiveCount = $inconclusiveCount
        skippedCount = $skippedCount
        resultJson = [pscustomobject]@{
            excluded = $true
            path = 'result.json'
            note = 'result.json is not an A6 rule; Save-R1BResult validates it independently'
        }
        completedAt = (Get-Date).ToString('o')
    }
}

function Save-R1BPreRunManifest {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$HarnessRoot,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()]$RealConfigBefore,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()]$TempBefore,
        [AllowNull()]$TempBeforeMeta = $null,
        [AllowEmptyCollection()]$RunParentBefore = @(),
        [string]$ExpectedCommit = ''
    )
    $git = Get-R1BGitSnapshot -RepoRoot $RepoRoot -CaptureDir (Join-Path $Context.Evidence 'git-capture')
    if (-not $git.Ok) {
        throw ("git snapshot incomplete: " + ($git.Errors -join '; '))
    }
    if ($ExpectedCommit -and ([string]$git.Head -ne $ExpectedCommit)) {
        throw ("repo HEAD " + $git.Head + " != approved commit " + $ExpectedCommit)
    }
    $manifest = [pscustomobject]@{
        runId              = $Context.RunId
        phase              = $Context.Phase
        createdAt          = $Context.CreatedAt
        repoHead           = $git.Head
        expectedCommit     = [string]$ExpectedCommit
        repoStatus         = $git.Status
        worktreesBefore    = $git.Worktrees
        gitSnapshotOk      = [bool]$git.Ok
        baselineExe        = $Context.BaselineExe
        baselineSha256     = $Context.BaselineSha256
        harnessFiles       = (Get-R1BHarnessManifest -HarnessRoot $HarnessRoot)
        hostEnv            = [pscustomobject]@{
            APPDATA         = $Context.AppData
            LOCALAPPDATA    = $Context.LocalAppData
            TEMP            = $Context.Temp
            TMP             = $Context.Tmp
            outputEncoding  = 'utf-8'
        }
        realConfigBefore   = $RealConfigBefore
        realTempBefore     = @($TempBefore)
        realTempBeforeMeta = $TempBeforeMeta
        runParentBefore    = $RunParentBefore
    }
    Write-R1BJson -Path (Join-Path $Context.Evidence 'run.json') -Object $manifest
    return $manifest
}
