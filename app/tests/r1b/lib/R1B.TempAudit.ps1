# R1-B TEMP audit v3.6 (revision 2): A1-A6, stage state machine, monitor wiring.
# PowerShell 5.1 compatible.

if (-not ([System.Management.Automation.PSTypeName]'R1BTempMonitor').Type) {
    Add-Type -Path (Join-Path $PSScriptRoot 'R1BTempMonitor.cs')
}

$script:R1BTempStages = @('S0', 'S_residual', 'S_cleanup', 'S_final')

function New-R1BTempAudit {
    param([Parameter(Mandatory = $true)][string]$Phase)
    $stages = [ordered]@{}
    foreach ($s in $script:R1BTempStages) {
        $stages[$s] = [pscustomobject]@{
            State       = 'NOT_REACHED'
            EnteredAt   = ''
            CompletedAt = ''
        }
    }
    return [pscustomobject]@{
        Phase              = $Phase
        Monitor            = $null
        MonitorStart       = $null
        MonitorStop        = $null
        StageState         = $stages
        StageOrderViolation = ''
        ProcessSamples     = (New-Object System.Collections.ArrayList)
        IsolationBefore    = $null
        IsolationAfter     = $null
        ResidualIsolation  = $null
        ResidualEpoch      = 0
        FinalSnapshotAt    = ''
        FinalSnapshotAfterSideEffects = $false
        GlobalBefore       = $null
        GlobalAfter        = $null
        ConfigBefore       = $null
        ConfigAfter        = $null
        SelfReportedPids   = @()
        SilentPeriod       = $null
        A1                 = $null
        A2                 = $null
        A3                 = $null
        A4                 = $null
        A5                 = $null
        A6                 = $null
        A6AppendOk         = $false
        TempVerdict        = 'INCONCLUSIVE'
        TempVerdictEpoch   = 0
        Error              = ''
    }
}

function Get-R1BTempStageIndex {
    param([Parameter(Mandatory = $true)][string]$Stage)
    for ($i = 0; $i -lt $script:R1BTempStages.Count; $i++) {
        if ($script:R1BTempStages[$i] -eq $Stage) { return $i }
    }
    return -1
}

function Enter-R1BTempAuditStage {
    param(
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)][string]$Stage
    )
    $idx = Get-R1BTempStageIndex -Stage $Stage
    if ($idx -lt 0) { throw "unknown temp audit stage: $Stage" }
    $entry = $Audit.StageState[$Stage]
    if ($entry.State -ne 'NOT_REACHED') {
        throw ("stage " + $Stage + " cannot enter from state " + $entry.State)
    }
    if ($idx -gt 0) {
        $prev = $script:R1BTempStages[$idx - 1]
        if ($Audit.StageState[$prev].State -ne 'COMPLETED') {
            $Audit.StageOrderViolation = ("cannot enter " + $Stage + " before " + $prev + " COMPLETED")
            throw $Audit.StageOrderViolation
        }
    }
    $entry.State = 'INCOMPLETE'
    $entry.EnteredAt = (Get-Date).ToString('o')
}

function Complete-R1BTempAuditStage {
    param(
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)][string]$Stage
    )
    if (-not $Audit.StageState.Contains($Stage)) { throw "unknown temp audit stage: $Stage" }
    $entry = $Audit.StageState[$Stage]
    if ($entry.State -ne 'INCOMPLETE') {
        throw ("stage " + $Stage + " cannot complete from state " + $entry.State)
    }
    $entry.State = 'COMPLETED'
    $entry.CompletedAt = (Get-Date).ToString('o')
}

function Get-R1BTempStagesStateObject {
    param([Parameter(Mandatory = $true)]$Audit)
    $obj = [ordered]@{}
    foreach ($s in $script:R1BTempStages) {
        $e = $Audit.StageState[$s]
        $obj[$s] = [pscustomobject]@{
            state       = [string]$e.State
            enteredAt   = [string]$e.EnteredAt
            completedAt = [string]$e.CompletedAt
        }
    }
    return $obj
}

function Get-R1BTempStagesCompleted {
    param([Parameter(Mandatory = $true)]$Audit)
    $list = @()
    foreach ($s in $script:R1BTempStages) {
        if ($Audit.StageState[$s].State -eq 'COMPLETED') { $list += $s }
    }
    return $list
}

function Get-R1BDisposeFlags {
    param(
        [bool]$WatcherDisposeFailed = $false,
        [bool]$StopEventDisposeFailed = $false
    )
    return [pscustomobject]@{
        WatcherDisposeFailed   = [bool]$WatcherDisposeFailed
        StopEventDisposeFailed = [bool]$StopEventDisposeFailed
        DisposeFailed          = [bool]($WatcherDisposeFailed -or $StopEventDisposeFailed)
    }
}

function Get-R1BConfigFileState {
    param([Parameter(Mandatory = $true)]$Context)
    $path = Join-Path (Join-Path $Context.AppData 'ClipRead') 'config.json'
    $exists = Test-Path -LiteralPath $path -PathType Leaf
    $sha = $null
    $errorText = ''
    if ($exists) {
        try { $sha = Get-R1BSha256 -Path $path } catch { $errorText = $_.Exception.Message }
    }
    return [pscustomobject]@{
        Path   = $path
        Exists = [bool]$exists
        Sha256 = $sha
        Error  = [string]$errorText
    }
}

function Get-R1BIsolationSnapshot {
    param([Parameter(Mandatory = $true)]$Context)
    return [pscustomobject]@{
        Temp            = (Get-R1BTreeSnapshot -Root $Context.Temp)
        Tmp             = (Get-R1BTreeSnapshot -Root $Context.Tmp)
        AppData         = (Get-R1BTreeSnapshot -Root $Context.AppData)
        AppDataClipRead = (Get-R1BTreeSnapshot -Root (Join-Path $Context.AppData 'ClipRead'))
        LocalAppData    = (Get-R1BTreeSnapshot -Root $Context.LocalAppData)
        LocalClipRead   = (Get-R1BTreeSnapshot -Root (Join-Path $Context.LocalAppData 'ClipRead'))
        LocalMicrosoft  = (Get-R1BTreeSnapshot -Root (Join-Path $Context.LocalAppData 'Microsoft'))
        Web             = (Get-R1BTreeSnapshot -Root $Context.Web)
        Out             = (Get-R1BTreeSnapshot -Root $Context.Out)
    }
}

function Write-R1BIsolationFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Iso
    )
    Write-R1BJson -Path $Path -Object ([pscustomobject]@{
        temp            = $Iso.Temp
        tmp             = $Iso.Tmp
        appData         = $Iso.AppData
        appDataClipRead = $Iso.AppDataClipRead
        localAppData    = $Iso.LocalAppData
        localClipRead   = $Iso.LocalClipRead
        localMicrosoft  = $Iso.LocalMicrosoft
        web             = $Iso.Web
        out             = $Iso.Out
    })
}

function Start-R1BTempAudit {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [int]$SilentSeconds = 15
    )
    $audit = New-R1BTempAudit -Phase $Context.Phase
    Enter-R1BTempAuditStage -Audit $audit -Stage 'S0'
    try {
        $monitor = New-Object R1BTempMonitor
        $audit.Monitor = $monitor
        $start = $monitor.Start([string]$env:TEMP, 'clipread-r1b')
        $audit.MonitorStart = $start
        $baselineRows = @()
        $globalOk = [bool]($start.Started -and $start.BaselineOk)
        $globalError = [string]$start.Error
        if ($start.Started) {
            foreach ($b in @($start.Baseline)) {
                $baselineRows += [pscustomobject]@{
                    Name            = [string]$b.Name
                    FullPath        = [string]$b.FullPath
                    Directory       = [bool]$b.IsDirectory
                    Length          = [int64]$b.Length
                    CreationTimeUtc = [string]$b.CreationTimeUtc
                    Modified        = [string]$b.LastWriteTimeUtc
                }
            }
        }
        $audit.GlobalBefore = [pscustomobject]@{
            Ok    = $globalOk
            Error = $globalError
            Items = @($baselineRows)
        }
        Write-R1BJson -Path (Join-Path $Context.Evidence 'temp-global-before.json') -Object ([pscustomobject]@{
            capturedAt       = (Get-Date).ToString('o')
            startedAtUtc     = [string]$start.StartedAtUtc
            watcherArmedAtUtc = [string]$start.WatcherArmedAtUtc
            baselineAtUtc    = [string]$start.BaselineAtUtc
            watcherOk        = [bool]$start.WatcherOk
            baselineOk       = [bool]$start.BaselineOk
            ok               = $globalOk
            error            = $globalError
            items            = @($baselineRows)
        })

        $iso = Get-R1BIsolationSnapshot -Context $Context
        $audit.IsolationBefore = $iso
        $audit.ConfigBefore = Get-R1BConfigFileState -Context $Context
        Write-R1BIsolationFile -Path (Join-Path $Context.Evidence 'temp-isolated-before.json') -Iso $iso

        if ($SilentSeconds -gt 0) {
            $before = [int64]0
            $after = [int64]0
            if ($audit.Monitor) { $before = [int64]$audit.Monitor.EventsObserved }
            $silentStart = (Get-Date).ToString('o')
            Start-Sleep -Seconds $SilentSeconds
            if ($audit.Monitor) { $after = [int64]$audit.Monitor.EventsObserved }
            $audit.SilentPeriod = [pscustomobject]@{
                startedAt      = $silentStart
                endedAt        = (Get-Date).ToString('o')
                seconds        = [int]$SilentSeconds
                eventsObserved = [int64]($after - $before)
                note           = 'silent period only quantifies noise; it never clears changes'
            }
        }
        if (-not $globalOk) {
            $audit.Error = $audit.Error + ' global baseline unavailable: ' + $globalError
        }
    } catch {
        $audit.Error = $audit.Error + ' start: ' + $_.Exception.Message
    }
    return $audit
}

function Save-R1BTempProcessSample {
    param(
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Label,
        [int]$HostPid = 0,
        [int]$RootPid = 0,
        [int]$Epoch = -1,
        [AllowNull()][scriptblock]$ProcessFactProvider = $null,
        [AllowNull()]$EdgeSnapshot = $null
    )
    $sampleEpoch = [int]$Epoch
    if ($sampleEpoch -lt 0) { $sampleEpoch = [int]$Audit.ResidualEpoch }
    $startedAt = (Get-Date).ToString('o')
    $status = 'OK'
    $errorText = ''
    $gaps = @()
    $rows = @()
    if ($null -eq $EdgeSnapshot) {
        $status = 'NO_SNAPSHOT'
        $gaps += 'edge snapshot not supplied'
    } elseif (-not $EdgeSnapshot.Ok) {
        $status = 'FAILED'
        $errorText = [string]$EdgeSnapshot.Error
        $gaps += 'edge snapshot failed'
    } else {
        foreach ($e in @($EdgeSnapshot.Items)) {
            $anc = $null
            if ($HostPid -gt 0) {
                $anc = Get-R1BProcessAncestry -ProcessId ([int]$e.Pid) -HostPid $HostPid -ProcessFactProvider $ProcessFactProvider
                if (-not $anc.Ok) { $gaps += ('ancestry incomplete for pid ' + [int]$e.Pid) }
            } else {
                $gaps += 'host pid missing; ancestry not evaluated'
            }
            $rows += [pscustomobject]@{
                Pid               = [int]$e.Pid
                Epoch             = [int]$sampleEpoch
                ParentPid         = [int]$e.ParentPid
                CimParentPid      = [int]$e.CimParentPid
                ToolhelpParentPid = [int]$e.ToolhelpParentPid
                ParentOk          = [bool]$e.ParentOk
                ParentConsistent  = [bool]$e.ParentConsistent
                CreationFileTime  = $e.CreationFileTime
                CreationTimeOk    = [bool]$e.CreationTimeOk
                CommandLine       = [string]$e.CommandLine
                IsRoot            = [bool]$e.IsRoot
                Eligible          = [bool]$e.Eligible
                AncestryOk        = [bool]($anc -and $anc.Ok)
                AncestryError     = [string]$(if ($anc) { $anc.Error } else { '' })
                AncestryLevels    = @($(if ($anc) { $anc.Levels } else { @() }))
            }
        }
    }
    $endedAt = (Get-Date).ToString('o')
    $sampleSeq = @($Audit.ProcessSamples).Count + 1
    $runTag = 'run'
    if ($Context -and $Context.PSObject.Properties.Name -contains 'RunId' -and $Context.RunId) {
        $runTag = [string]$Context.RunId
    }
    $sampleId = $runTag + '-s' + $sampleSeq
    $observedAtUtc = ''
    if ($EdgeSnapshot -and ($EdgeSnapshot.PSObject.Properties.Name -contains 'ObservedStartUtc')) {
        $observedAtUtc = [string]$EdgeSnapshot.ObservedStartUtc
    }
    $sample = [pscustomobject]@{
        sampleId     = [string]$sampleId
        label        = $Label
        epoch        = [int]$sampleEpoch
        observedAtUtc = [string]$observedAtUtc
        startedAt    = $startedAt
        endedAt      = $endedAt
        status       = [string]$status
        rowCount     = [int]$rows.Count
        error        = [string]$errorText
        gaps         = @($gaps)
        hostPid      = [int]$HostPid
        rootPid      = [int]$RootPid
        edge         = [pscustomobject]@{
            Ok = [bool]$(if ($EdgeSnapshot) { $EdgeSnapshot.Ok } else { $false })
            Complete = [bool]$(if ($EdgeSnapshot -and ($EdgeSnapshot.PSObject.Properties.Name -contains 'Complete')) { $EdgeSnapshot.Complete } else { $false })
            Items = @($rows)
        }
    }
    [void]$Audit.ProcessSamples.Add($sample)
    Write-R1BJson -Path (Join-Path $Context.Evidence 'process-tree.json') -Object ([pscustomobject]@{
        phase   = $Context.Phase
        samples = @($Audit.ProcessSamples)
    })
}

function Get-R1BTempSelfReportedPids {
    param([Parameter(Mandatory = $true)]$Context)
    $texts = @()
    $info = Get-R1BLogInfo -Path $Context.HostLog
    if ($info.Ok) { $texts += [string]$info.Text }
    try {
        if (Test-Path -LiteralPath $Context.HostStdout -PathType Leaf) {
            $texts += [string](Get-Content -LiteralPath $Context.HostStdout -Raw -ErrorAction Stop)
        }
    } catch { }
    $pids = @()
    foreach ($text in $texts) {
        foreach ($m in [regex]::Matches($text, '"(pids|residualPids)"\s*:\s*\[([^\]]*)\]')) {
            foreach ($n in [regex]::Matches($m.Groups[2].Value, '\d+')) {
                $pids += [int]$n.Value
            }
        }
        foreach ($line in ($text -split "`r?`n")) {
            if ($line -match '(?i)CLEANUP|residual') {
                foreach ($n in [regex]::Matches($line, '(?i)pid[=:\s]+(\d+)')) {
                    $pids += [int]$n.Groups[1].Value
                }
            }
        }
    }
    return @($pids | Select-Object -Unique)
}

function Get-R1BTempItemTicks {
    param([AllowEmptyString()][string]$Text)
    if (-not $Text) { return [int64]0 }
    try {
        return [int64]([datetime]::Parse($Text, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks)
    } catch {
        return [int64]0
    }
}

$script:R1BTempPidCluePatterns = @(
    @{ Name = 'scoped_dir'; Pattern = '(?i)scoped_dir(\d+)_' },
    @{ Name = 'BITS'; Pattern = '(?i)_BITS_(\d+)_' }
)

function Get-R1BTempPidCandidates {
    param([Parameter(Mandatory = $true)][string]$Name)
    $found = @()
    foreach ($rule in $script:R1BTempPidCluePatterns) {
        $m = [regex]::Match($Name, [string]$rule.Pattern)
        while ($m.Success) {
            $found += [pscustomobject]@{
                Value    = [int]$m.Groups[1].Value
                Source   = [string]$rule.Name
                Verified = $false
            }
            $m = $m.NextMatch()
        }
    }
    $distinct = @($found | ForEach-Object { [int]$_.Value } | Sort-Object -Unique)
    return [pscustomobject]@{
        Candidates     = @($found)
        DistinctValues = @($distinct)
        Ambiguous      = [bool]($distinct.Count -ge 2)
    }
}

function Get-R1BTempPidClue {
    # Compatibility helper for display and UnknownView precomputation; not an attribution proof.
    param([Parameter(Mandatory = $true)][string]$Name)
    $c = Get-R1BTempPidCandidates -Name $Name
    if (@($c.DistinctValues).Count -gt 0) { return [int]$c.DistinctValues[0] }
    return 0
}

function Get-R1BProcessIdentityKey {
    param(
        [Parameter(Mandatory = $true)][int]$ProcessId,
        [Parameter(Mandatory = $true)][long]$CreationFileTime
    )
    return ([string]$ProcessId + '|' + [string]$CreationFileTime)
}

function ConvertTo-R1BUtcTicks {
    param([AllowEmptyString()][string]$Text)
    if (-not $Text) { return [int64]0 }
    try {
        $parsed = [datetime]::Parse($Text, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        if ($parsed.Kind -eq [System.DateTimeKind]::Unspecified) {
            $parsed = [datetime]::SpecifyKind($parsed, [System.DateTimeKind]::Utc)
        }
        return [int64]$parsed.ToUniversalTime().Ticks
    } catch {
        return [int64]0
    }
}

function Get-R1BHostInstanceIdentity {
    param([Parameter(Mandatory = $true)]$Run)
    $result = [pscustomobject]@{
        Pid              = 0
        CreationFileTime = [int64]0
        CreationTimeOk   = $false
        StartTimeFileTime = [int64]0
        QueryFileTime    = [int64]0
        Source           = 'launch-handle+pid-query'
        Consistent       = $false
        Error            = ''
    }
    if ($null -eq $Run -or $null -eq $Run.Process) {
        $result.Error = 'run process missing'
        return $result
    }
    $proc = $Run.Process
    try { $result.Pid = [int]$proc.Id } catch { $result.Error = 'process id unavailable'; return $result }
    if ([int]$result.Pid -le 0) { $result.Error = 'invalid process id'; return $result }
    try {
        if ([bool]$proc.HasExited) { $result.Error = 'process already exited at capture time'; return $result }
    } catch {
        $result.Error = 'process state unavailable'
        return $result
    }
    $startFileTime = [int64]0
    try {
        $startFileTime = [int64]$proc.StartTime.ToUniversalTime().ToFileTimeUtc()
    } catch {
        $result.Error = 'start time unavailable from process handle'
        return $result
    }
    if ($startFileTime -le 0) { $result.Error = 'start time invalid'; return $result }
    $times = [R1BWin32]::GetProcessTimesByPid([uint32]$result.Pid)
    if (-not $times.Ok) {
        $result.StartTimeFileTime = $startFileTime
        $result.Error = 'pid query failed: ' + [int]$times.ErrorCode
        return $result
    }
    $queryFileTime = [int64]$times.Creation
    $result.StartTimeFileTime = $startFileTime
    $result.QueryFileTime = $queryFileTime
    if ($queryFileTime -le 0) { $result.Error = 'pid query returned invalid creation time'; return $result }
    if ($startFileTime -ne $queryFileTime) {
        $result.Error = 'start time and pid query mismatch'
        return $result
    }
    $result.CreationFileTime = $startFileTime
    $result.CreationTimeOk = $true
    $result.Consistent = $true
    $result.Error = ''
    return $result
}

function Get-R1BHostIdentityStatus {
    param([AllowNull()]$HostIdentity = $null)
    if ($null -eq $HostIdentity) {
        return [pscustomobject]@{ Ok = $false; Error = 'host identity missing'; ReasonCode = 'HOST_IDENTITY_UNPROVEN' }
    }
    $errors = @()
    $names = @()
    try { $names = @($HostIdentity.PSObject.Properties.Name) } catch { $names = @() }
    foreach ($field in @('Pid', 'CreationFileTime', 'CreationTimeOk', 'StartTimeFileTime', 'QueryFileTime', 'Source', 'Consistent', 'Error')) {
        if ($names -notcontains $field) { $errors += ('missing field ' + $field) }
    }
    if ($errors.Count -eq 0) {
        $pidValue = [int64]0
        try { $pidValue = [int64]$HostIdentity.Pid } catch { $errors += 'Pid not numeric' }
        if ($pidValue -le 0) { $errors += 'Pid invalid' }
        $creation = [int64]0
        try { $creation = [int64]$HostIdentity.CreationFileTime } catch { $errors += 'CreationFileTime not numeric' }
        if ($creation -le 0) { $errors += 'CreationFileTime invalid' }
        $startTime = [int64]0
        try { $startTime = [int64]$HostIdentity.StartTimeFileTime } catch { $errors += 'StartTimeFileTime not numeric' }
        if ($startTime -le 0) { $errors += 'StartTimeFileTime invalid' }
        $queryTime = [int64]0
        try { $queryTime = [int64]$HostIdentity.QueryFileTime } catch { $errors += 'QueryFileTime not numeric' }
        if ($queryTime -le 0) { $errors += 'QueryFileTime invalid' }
        if ($startTime -ne $queryTime) { $errors += 'start time and pid query mismatch' }
        if ($creation -ne $startTime) { $errors += 'CreationFileTime does not match start time' }
        $okValue = $HostIdentity.CreationTimeOk
        if (-not ($okValue -is [bool]) -or -not [bool]$okValue) { $errors += 'CreationTimeOk not true' }
        $consistentValue = $HostIdentity.Consistent
        if (-not ($consistentValue -is [bool]) -or -not [bool]$consistentValue) { $errors += 'Consistent not true' }
        if ([string]$HostIdentity.Source -ne 'launch-handle+pid-query') { $errors += 'Source unexpected' }
    }
    $ok = [bool]($errors.Count -eq 0)
    return [pscustomobject]@{
        Ok         = $ok
        Error      = ($errors -join '; ')
        ReasonCode = $(if ($ok) { '' } else { 'HOST_IDENTITY_UNPROVEN' })
    }
}

function Build-R1BProcessIdentityIndex {
    param(
        [AllowEmptyCollection()][object[]]$Samples = @(),
        [int]$HostPid = 0,
        [AllowNull()]$HostIdentity = $null
    )
    $hostStatus = Get-R1BHostIdentityStatus -HostIdentity $HostIdentity
    $hostOk = [bool]$hostStatus.Ok
    $hostCreation = [int64]0
    if ($hostOk) { $hostCreation = [int64]$HostIdentity.CreationFileTime }
    $observations = @()
    $identities = @{}
    $instancesByPid = @{}
    $unknownRecords = @()
    $sameSampleConflicts = @()
    $hostMismatches = @()
    foreach ($sample in @($Samples)) {
        if ($null -eq $sample) { continue }
        $edgeOk = $false
        if ($sample.edge) { $edgeOk = [bool]$sample.edge.Ok }
        $complete = $edgeOk
        if ($sample.edge -and ($sample.edge.PSObject.Properties.Name -contains 'Complete')) {
            $complete = [bool]($edgeOk -and $sample.edge.Complete)
        }
        $rows = @()
        if ($edgeOk) { $rows = @($sample.edge.Items) }
        $observedAt = [string]$sample.observedAtUtc
        $observedTicks = ConvertTo-R1BUtcTicks -Text $observedAt
        $timeProven = [bool]($observedTicks -gt 0)
        $obs = [pscustomobject]@{
            sampleId        = [string]$sample.sampleId
            epoch           = [int]$sample.epoch
            observedAtUtc   = $observedAt
            observedTicks   = [int64]$observedTicks
            startedAt       = [string]$sample.startedAt
            endedAt         = [string]$sample.endedAt
            edgeEnumOk      = [bool]$edgeOk
            edgeEnumComplete = [bool]$complete
            timeProven      = [bool]$timeProven
            rows            = @($rows)
        }
        $observations += $obs
        if (-not $timeProven -or -not $edgeOk) { continue }
        $seenRows = @{}
        foreach ($row in $rows) {
            $levels = @($row.AncestryLevels)
            $firstBound = $false
            if ($levels.Count -ge 1) {
                $firstLevel = $levels[0]
                $firstBound = ([int]$firstLevel.Pid -eq [int]$row.Pid) -and
                    ([bool]$firstLevel.CreationTimeOk) -and
                    ([int64]$firstLevel.CreationFileTime -eq [int64]$row.CreationFileTime)
            }
            $chainOk = [bool]($firstBound -and ($levels.Count -ge 2))
            if ($chainOk) {
                foreach ($level in $levels) {
                    if (-not [bool]$level.CreationTimeOk) { $chainOk = $false }
                }
            }
            if ($chainOk) {
                for ($i = 0; $i -lt $levels.Count - 1; $i++) {
                    if ([int]$levels[$i].ParentPid -ne [int]$levels[$i + 1].Pid) { $chainOk = $false }
                    if ([int64]$levels[$i + 1].CreationFileTime -gt [int64]$levels[$i].CreationFileTime) { $chainOk = $false }
                }
            }
            $hostReached = $false
            $hostMismatch = $false
            if ($levels.Count -ge 1) {
                $lastLevel = $levels[$levels.Count - 1]
                if ([int]$lastLevel.Pid -eq [int]$HostPid) {
                    if ($hostOk -and [int64]$lastLevel.CreationFileTime -eq $hostCreation) {
                        $hostReached = $true
                    } else {
                        $hostMismatch = $true
                        $hostMismatches += [pscustomobject]@{
                            sampleId         = [string]$obs.sampleId
                            pid              = [int]$row.Pid
                            creationFileTime = [int64]$row.CreationFileTime
                            lastLevelPid     = [int]$lastLevel.Pid
                            lastLevelCreation = [int64]$lastLevel.CreationFileTime
                            hostIdentityOk   = [bool]$hostOk
                            reason           = 'HOST_IDENTITY_MISMATCH'
                        }
                    }
                }
            }
            $ancestryOk = [bool]([bool]$row.AncestryOk -and $chainOk)
            if (-not [bool]$row.CreationTimeOk) {
                $unknownRecords += [pscustomobject]@{
                    pid            = [int]$row.Pid
                    sampleId       = [string]$obs.sampleId
                    observedAtUtc  = [string]$obs.observedAtUtc
                    observedTicks  = [int64]$obs.observedTicks
                    edgeEnumOk     = [bool]$obs.edgeEnumOk
                    edgeEnumComplete = [bool]$obs.edgeEnumComplete
                    rowPresent     = $true
                    creationTimeOk = $false
                }
                continue
            }
            $rowKey = Get-R1BProcessIdentityKey -ProcessId ([int]$row.Pid) -CreationFileTime ([int64]$row.CreationFileTime)
            if ($seenRows.ContainsKey([int]$row.Pid) -and [string]$seenRows[[int]$row.Pid] -ne $rowKey) {
                $sameSampleConflicts += [pscustomobject]@{
                    pid      = [int]$row.Pid
                    sampleId = [string]$obs.sampleId
                    keys     = @([string]$seenRows[[int]$row.Pid], $rowKey)
                    reason   = 'SAME_SAMPLE_IDENTITY_CONFLICT'
                }
                continue
            }
            $seenRows[[int]$row.Pid] = $rowKey
            if (-not $identities.ContainsKey($rowKey)) {
                $identities[$rowKey] = [pscustomobject]@{
                    key              = $rowKey
                    pid              = [int]$row.Pid
                    creationFileTime = [int64]$row.CreationFileTime
                    observations     = @()
                }
            }
            $identities[$rowKey].observations += [pscustomobject]@{
                sampleId        = [string]$obs.sampleId
                epoch           = [int]$obs.epoch
                observedAtUtc   = [string]$obs.observedAtUtc
                observedTicks   = [int64]$obs.observedTicks
                complete        = [bool]$obs.edgeEnumComplete
                ancestryOk      = [bool]$ancestryOk
                hostReached     = [bool]$hostReached
                hostMismatch    = [bool]$hostMismatch
            }
            if (-not $instancesByPid.ContainsKey([int]$row.Pid)) { $instancesByPid[[int]$row.Pid] = @() }
            $alreadyKnown = $false
            foreach ($existing in @($instancesByPid[[int]$row.Pid])) {
                if ([string]$existing.key -eq $rowKey) { $alreadyKnown = $true }
            }
            if (-not $alreadyKnown) {
                $instancesByPid[[int]$row.Pid] = @($instancesByPid[[int]$row.Pid]) + $identities[$rowKey]
            }
        }
    }
    return [pscustomobject]@{
        Observations        = @($observations)
        Identities          = $identities
        InstancesByPid      = $instancesByPid
        UnknownRecords      = @($unknownRecords)
        SameSampleConflicts = @($sameSampleConflicts)
        HostMismatches      = @($hostMismatches)
        HostIdentityOk      = [bool]$hostOk
        HostIdentityError   = [string]$hostStatus.Error
        HostIdentity        = $HostIdentity
        ObservationCount    = [int]$observations.Count
        IdentityCount       = [int]$identities.Count
    }
}

function Get-R1BTempResidualRecords {
    param([Parameter(Mandatory = $true)]$Iso)
    $records = @()
    if ($null -eq $Iso) { return $records }
    foreach ($pair in @(
        @{ Kind = 'temp'; Snap = $Iso.Temp },
        @{ Kind = 'tmp'; Snap = $Iso.Tmp }
    )) {
        $snap = $pair.Snap
        if ($null -eq $snap -or -not $snap.Ok) { continue }
        foreach ($item in @($snap.Items)) {
            $records += [pscustomobject]@{
                Kind            = [string]$pair.Kind
                Name            = [string]$item.Name
                FullPath        = [string]$item.FullPath
                Directory       = [bool]$item.Directory
                Length          = [int64]$item.Length
                CreationTimeUtc = [string]$item.CreationTimeUtc
                Modified        = [string]$item.Modified
            }
        }
    }
    return $records
}
function ConvertTo-R1BTempCanonicalJson {
    param([Parameter(Mandatory = $true)]$Value)
    return [string](ConvertTo-Json -InputObject $Value -Compress -Depth 6)
}

function Get-R1BTempItemKeyObject {
    param([Parameter(Mandatory = $true)]$Item)
    $raw = [string]$Item.CreationTimeUtc
    $ticks = [int64](Get-R1BTempItemTicks -Text $raw)
    return [ordered]@{
        v              = [int]1
        kindOrdinal    = [int](Get-R1BTempKindOrdinal -Kind ([string]$Item.Kind))
        path           = [string]$Item.FullPath
        name           = [string]$Item.Name
        ticks          = [int64]$ticks
        rawCreationUtc = [string]$raw
    }
}

function Get-R1BTempItemIdentityKey {
    param([Parameter(Mandatory = $true)]$Item)
    return ConvertTo-R1BTempCanonicalJson -Value (Get-R1BTempItemKeyObject -Item $Item)
}

function Get-R1BTempUnknownGroupKey {
    param(
        [Parameter(Mandatory = $true)]$ItemKeyObject,
        [Parameter(Mandatory = $true)][int]$PidClue
    )
    $group = [ordered]@{
        v       = [int]1
        item    = $ItemKeyObject
        pidClue = [int]$PidClue
    }
    return ConvertTo-R1BTempCanonicalJson -Value $group
}

function Get-R1BTempUnknownRowCanonical {
    param([Parameter(Mandatory = $true)]$Row)
    $value = [ordered]@{
        pid              = [int]$Row.pid
        sampleId         = [string]$Row.sampleId
        observedAtUtc    = [string]$Row.observedAtUtc
        observedTicks    = [int64]$Row.observedTicks
        edgeEnumOk       = [bool]$Row.edgeEnumOk
        edgeEnumComplete = [bool]$Row.edgeEnumComplete
        rowPresent       = [bool]$Row.rowPresent
        creationTimeOk   = [bool]$Row.creationTimeOk
    }
    return ConvertTo-R1BTempCanonicalJson -Value $value
}

function Compare-R1BTempBool {
    param([bool]$Left, [bool]$Right)
    $leftValue = 0
    if ($Left) { $leftValue = 1 }
    $rightValue = 0
    if ($Right) { $rightValue = 1 }
    if ($leftValue -eq $rightValue) { return 0 }
    if ($leftValue -lt $rightValue) { return -1 }
    return 1
}

function Compare-R1BTempUnknownRow {
    param($Left, $Right)
    $cmp = [System.StringComparer]::Ordinal.Compare([string]$Left.sampleId, [string]$Right.sampleId)
    if ($cmp -ne 0) { return $cmp }
    if ([int64]$Left.observedTicks -ne [int64]$Right.observedTicks) {
        if ([int64]$Left.observedTicks -lt [int64]$Right.observedTicks) { return -1 } else { return 1 }
    }
    $cmp = [System.StringComparer]::Ordinal.Compare([string]$Left.observedAtUtc, [string]$Right.observedAtUtc)
    if ($cmp -ne 0) { return $cmp }
    $cmp = Compare-R1BTempBool -Left ([bool]$Left.edgeEnumOk) -Right ([bool]$Right.edgeEnumOk)
    if ($cmp -ne 0) { return $cmp }
    $cmp = Compare-R1BTempBool -Left ([bool]$Left.edgeEnumComplete) -Right ([bool]$Right.edgeEnumComplete)
    if ($cmp -ne 0) { return $cmp }
    $cmp = Compare-R1BTempBool -Left ([bool]$Left.rowPresent) -Right ([bool]$Right.rowPresent)
    if ($cmp -ne 0) { return $cmp }
    $cmp = Compare-R1BTempBool -Left ([bool]$Left.creationTimeOk) -Right ([bool]$Right.creationTimeOk)
    if ($cmp -ne 0) { return $cmp }
    if ([int]$Left.pid -ne [int]$Right.pid) {
        if ([int]$Left.pid -lt [int]$Right.pid) { return -1 } else { return 1 }
    }
    return [System.StringComparer]::Ordinal.Compare((Get-R1BTempUnknownRowCanonical -Row $Left), (Get-R1BTempUnknownRowCanonical -Row $Right))
}

function Select-R1BTempRepresentative {
    param([AllowEmptyCollection()][object[]]$Rows = @())
    $best = $null
    foreach ($row in @($Rows)) {
        if ($null -eq $row) { continue }
        if ($null -eq $best) { $best = $row; continue }
        if ((Compare-R1BTempUnknownRow -Left $row -Right $best) -lt 0) { $best = $row }
    }
    return $best
}

function Get-R1BTempUnknownView {
    param(
        [Parameter(Mandatory = $true)]$Item,
        [Parameter(Mandatory = $true)][int]$PidClue,
        [AllowEmptyCollection()][object[]]$Rows = @()
    )
    $itemKeyObject = Get-R1BTempItemKeyObject -Item $Item
    $groupKey = Get-R1BTempUnknownGroupKey -ItemKeyObject $itemKeyObject -PidClue $PidClue
    $matched = @()
    if ($PidClue -gt 0) {
        foreach ($row in @($Rows)) {
            if ($null -eq $row) { continue }
            if ([int]$row.pid -eq $PidClue) { $matched += $row }
        }
    }
    $representative = Select-R1BTempRepresentative -Rows @($matched)
    return [pscustomobject]@{
        Key            = [string]$groupKey
        ItemKey        = $itemKeyObject
        PidClue        = [int]$PidClue
        Rows           = @($matched)
        HasRows        = [bool]($matched.Count -gt 0)
        Representative = $representative
    }
}

function Compare-R1BTempItemAux {
    param($Left, $Right)
    $leftDir = 0
    if ([bool]$Left.Directory) { $leftDir = 1 }
    $rightDir = 0
    if ([bool]$Right.Directory) { $rightDir = 1 }
    if ($leftDir -ne $rightDir) { if ($leftDir -lt $rightDir) { return -1 } else { return 1 } }
    $leftLength = [int64]$Left.Length
    $rightLength = [int64]$Right.Length
    if ($leftLength -ne $rightLength) { if ($leftLength -lt $rightLength) { return -1 } else { return 1 } }
    return [System.StringComparer]::Ordinal.Compare([string]$Left.Modified, [string]$Right.Modified)
}

function Select-R1BTempEarliestObservation {
    param([AllowEmptyCollection()][object[]]$Observations = @())
    $best = $null
    foreach ($obs in @($Observations)) {
        if ($null -eq $obs) { continue }
        if ($null -eq $best) { $best = $obs; continue }
        $cmp = [System.StringComparer]::Ordinal.Compare([string]$obs.sampleId, [string]$best.sampleId)
        if ($cmp -lt 0 -or ($cmp -eq 0 -and [int]$obs.epoch -lt [int]$best.epoch)) { $best = $obs }
    }
    return $best
}

function Get-R1BTempResidualClass {
    param(
        [Parameter(Mandatory = $true)]$Item,
        [Parameter(Mandatory = $true)]$Audit,
        [int]$HostPid = 0,
        [AllowNull()]$HostIdentity = $null,
        [int]$Epoch = 0,
        [AllowNull()]$Index = $null,
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false,
        [AllowNull()]$UnknownView = $null
    )
    $clue = Get-R1BTempPidCandidates -Name ([string]$Item.Name)
    $pidClue = 0
    if (@($clue.DistinctValues).Count -gt 0) { $pidClue = [int]$clue.DistinctValues[0] }
    $itemTicks = Get-R1BTempItemTicks -Text $Item.CreationTimeUtc
    $itemTimeProven = [bool]($itemTicks -gt 0)
    $base = [pscustomobject]@{
        Class              = 'UNATTRIBUTED'
        PidClue            = [int]$pidClue
        Detail             = ''
        ReasonCode         = 'NO_CLUE'
        PidCandidates      = @($clue.Candidates)
        IdentityKey        = ''
        EvidenceEpoch      = -1
        EvidenceSampleId   = ''
        EvidenceLevel      = ''
        TemporalRelation   = $null
        PidReuseCheck      = ''
        ExcludedInstances  = @()
        AliveUnverified    = @()
        Unresolved         = @()
        UnknownCompetitors = @()
        HostIdentityOk     = $false
        ItemTimeProven     = [bool]$itemTimeProven
    }

    if (@($clue.DistinctValues).Count -eq 0) {
        $base.Detail = 'no pid clue in the entry name'
        return $base
    }
    if (@($clue.DistinctValues).Count -ge 2) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'CLUE_AMBIGUOUS'
        $base.Detail = ('conflicting pid clues: ' + (@($clue.DistinctValues) -join ','))
        return $base
    }
    if ($null -eq $Index) {
        $Index = Build-R1BProcessIdentityIndex -Samples @($Audit.ProcessSamples) -HostPid $HostPid -HostIdentity $HostIdentity
    }
    $base.HostIdentityOk = [bool]$Index.HostIdentityOk

    $pidConflicts = @($Index.SameSampleConflicts | Where-Object { [int]$_.pid -eq $pidClue })
    if ($pidConflicts.Count -gt 0) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'SAME_SAMPLE_IDENTITY_CONFLICT'
        $base.Detail = ('same observation carries conflicting identities for pid ' + $pidClue + '; itemTimeUnproven=' + ([string]$itemTimeProven).ToLowerInvariant())
        return $base
    }
    if (-not $itemTimeProven) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'ITEM_TIME_UNPROVEN'
        $base.Detail = 'item creation time is missing or unparsable'
        return $base
    }
    if (-not [bool]$Index.HostIdentityOk) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'HOST_IDENTITY_UNPROVEN'
        $base.Detail = 'host instance identity is not trusted: ' + [string]$Index.HostIdentityError
        return $base
    }
    if ([string]$RootIdentityState -eq 'Known' -and ((-not [bool]$RootCreateTimeOk) -or ([int64]$RootCreateTime -le 0))) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'ROOT_IDENTITY_GAP'
        $base.Detail = 'root identity is Known but its creation time is unproven'
        return $base
    }

    $instances = @()
    if ($Index.InstancesByPid.ContainsKey($pidClue)) { $instances = @($Index.InstancesByPid[$pidClue]) }
    $unknownView = $UnknownView
    if ($null -eq $unknownView) {
        $unknownView = Get-R1BTempUnknownView -Item $Item -PidClue $pidClue -Rows @($Index.UnknownRecords)
    }
    $unknownCompetitors = @($unknownView.Rows)
    $base.UnknownCompetitors = @($unknownCompetitors)

    if ($instances.Count -eq 0 -and (-not [bool]$unknownView.HasRows)) {
        if (@($Audit.SelfReportedPids) -contains $pidClue) {
            $base.Class = 'SELF_REPORTED_ONLY'
            $base.ReasonCode = 'SELF_REPORTED_ONLY'
            $base.Detail = 'pid appears only in the product self-report; no process instance evidence'
        } else {
            $base.Class = 'IDENTITY_UNAVAILABLE'
            $base.ReasonCode = 'NO_INSTANCE'
            $base.Detail = 'pid clue exists but the index holds no process instance for it'
        }
        return $base
    }

    $excludedInstances = @()
    $proven = @()
    $aliveUnverified = @()
    $hostMismatchAlive = @()
    $neverComplete = @()
    $blindInstances = @()
    $unresolved = @()
    $guardInstances = @()

    foreach ($inst in $instances) {
        $creationKnown = [bool]([int64]$inst.creationFileTime -gt 0)
        $createdTicks = [int64]0
        if ($creationKnown) {
            try { $createdTicks = [int64]([datetime]::FromFileTimeUtc([int64]$inst.creationFileTime).Ticks) } catch { $createdTicks = [int64]0 }
        }
        if ($creationKnown -and $createdTicks -gt 0 -and $createdTicks -gt $itemTicks) {
            $excludedInstances += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; creationFileTime = [int64]$inst.creationFileTime; reason = 'EXCLUDED_CREATED_AFTER_ITEM' }
            continue
        }
        if ((-not $creationKnown) -or $createdTicks -le 0) {
            $guardInstances += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; creationFileTime = [int64]$inst.creationFileTime }
            continue
        }

        $closureEvidence = @()
        $mismatchEvidence = @()
        $aliveObservations = @()
        $anyCompleteAnyTime = $false
        $anyUsableAfterItem = $false
        foreach ($obs in @($inst.observations)) {
            if ($null -eq $obs) { continue }
            $completeAfterItem = [bool]([bool]$obs.complete -and ([int64]$obs.observedTicks -ge $itemTicks))
            if ([bool]$obs.complete) { $anyCompleteAnyTime = $true }
            if ([int64]$obs.observedTicks -ge $itemTicks) { $anyUsableAfterItem = $true }
            if ($completeAfterItem) { $aliveObservations += $obs }
            if ($completeAfterItem -and [bool]$obs.hostMismatch) {
                $mismatchEvidence += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; sampleId = [string]$obs.sampleId; epoch = [int]$obs.epoch; observation = $obs }
                continue
            }
            if ($completeAfterItem -and [bool]$obs.ancestryOk -and [bool]$obs.hostReached) {
                $closureEvidence += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; sampleId = [string]$obs.sampleId; epoch = [int]$obs.epoch; observation = $obs }
            }
        }
        if ($mismatchEvidence.Count -gt 0) {
            $hostMismatchAlive += $mismatchEvidence
            continue
        }
        if ($closureEvidence.Count -gt 0) {
            $first = Select-R1BTempEarliestObservation -Observations @($closureEvidence | ForEach-Object { $_.observation })
            $proven += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; instance = $inst; observation = $first }
            continue
        }
        if ($aliveObservations.Count -gt 0) {
            $aliveUnverified += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; observationCount = [int]$aliveObservations.Count }
            continue
        }
        if ((-not $anyCompleteAnyTime) -and $anyUsableAfterItem) {
            $neverComplete += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid }
            continue
        }
        if ($anyCompleteAnyTime -and $anyUsableAfterItem) {
            $blindInstances += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid }
            continue
        }
        $unresolved += [pscustomobject]@{ key = [string]$inst.key; pid = [int]$inst.pid; creationKnown = [bool]$creationKnown; observationCount = @($inst.observations).Count }
    }

    $base.ExcludedInstances = @($excludedInstances)
    $base.AliveUnverified = @($aliveUnverified)
    $base.Unresolved = @($unresolved)

    if ($proven.Count -ge 2) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'PID_REUSE_AMBIGUOUS'
        $base.PidReuseCheck = 'ambiguous'
        $base.Detail = ('multiple proven instances for pid ' + $pidClue)
        return $base
    }

    $competitionKind = ''
    if ([bool]$unknownView.HasRows) { $competitionKind = 'unknown_creation_competitor' }
    elseif ($unresolved.Count -gt 0) { $competitionKind = 'unresolved_competition' }
    elseif ($aliveUnverified.Count -gt 0) { $competitionKind = 'alive_unverified_competitor' }
    elseif ($neverComplete.Count -gt 0) { $competitionKind = 'never_complete_competitor' }
    elseif ($blindInstances.Count -gt 0) { $competitionKind = 'blind_competitor' }

    if ($proven.Count -eq 1 -and $competitionKind -ne '') {
        $hit = $proven[0]
        $proof = $hit.observation
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'UNRESOLVED_COMPETING_INSTANCE'
        $base.PidReuseCheck = $competitionKind
        $base.IdentityKey = [string]$hit.key
        $base.EvidenceEpoch = [int]$proof.epoch
        $base.EvidenceSampleId = [string]$proof.sampleId
        if ([int]$proof.epoch -eq [int]$Epoch -and $Epoch -gt 0) { $base.EvidenceLevel = 'same_epoch' } else { $base.EvidenceLevel = 'cross_epoch_historical' }
        $base.Detail = 'one proven instance is blocked by same-pid competition: ' + $competitionKind
        return $base
    }

    if ($proven.Count -eq 0 -and [bool]$unknownView.HasRows) {
        $firstUnknown = $unknownView.Representative
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'UNKNOWN_CREATION_RECORD'
        $base.EvidenceSampleId = [string]$firstUnknown.sampleId
        $base.EvidenceEpoch = -1
        $base.Detail = 'observed row(s) for pid ' + $pidClue + ' have unreadable creation time'
        return $base
    }

    if ($guardInstances.Count -gt 0) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'IDENTITY_TIME_UNPROVEN'
        $base.Detail = 'index contains a non-excluded instance without a provable creation time'
        return $base
    }

    if ((-not [bool]$unknownView.HasRows) -and $instances.Count -gt 0 -and $excludedInstances.Count -eq $instances.Count) {
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'ALL_INSTANCES_CREATED_AFTER_ITEM'
        $base.Detail = 'every process instance with this pid was created after the entry'
        return $base
    }

    if ($hostMismatchAlive.Count -gt 0) {
        $firstMismatch = $hostMismatchAlive[0]
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'HOST_IDENTITY_MISMATCH'
        $base.IdentityKey = [string]$firstMismatch.key
        $base.EvidenceEpoch = [int]$firstMismatch.epoch
        $base.EvidenceSampleId = [string]$firstMismatch.sampleId
        $base.Detail = 'an instance is provably alive at the entry but its ancestry terminates at a different host instance'
        return $base
    }

    if ($aliveUnverified.Count -gt 0) {
        $first = $aliveUnverified[0]
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'ANCESTRY_UNPROVEN'
        $base.IdentityKey = [string]$first.key
        $base.Detail = 'complete observation(s) exist at or after the entry but no ancestry chain proof is available'
        return $base
    }

    if ($neverComplete.Count -gt 0) {
        $first = $neverComplete[0]
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'ANCESTRY_CHAIN_NEVER_COMPLETE'
        $base.IdentityKey = [string]$first.key
        $base.Detail = 'process observation(s) exist but no complete observation was ever recorded'
        return $base
    }

    if ($blindInstances.Count -gt 0) {
        $first = $blindInstances[0]
        $base.Class = 'IDENTITY_UNAVAILABLE'
        $base.ReasonCode = 'BLIND_AFTER_LAST_OBSERVATION'
        $base.IdentityKey = [string]$first.key
        $base.Detail = 'complete observation exists only before the entry; no complete observation follows it'
        return $base
    }

    if ($unresolved.Count -gt 0 -or $proven.Count -eq 0) {
        $anyLateUsable = $false
        foreach ($obs in @($Index.Observations)) {
            if ($null -eq $obs) { continue }
            if (-not [bool]$obs.timeProven) { continue }
            if (-not [bool]$obs.edgeEnumOk) { continue }
            if ([int64]$obs.observedTicks -ge $itemTicks) { $anyLateUsable = $true; break }
        }
        $base.Class = 'IDENTITY_UNAVAILABLE'
        if ($anyLateUsable) {
            $base.ReasonCode = 'NO_VALID_PROCESS_ROW'
            $base.Detail = 'usable observation(s) exist after the entry but none carries a valid chained row for this instance'
        } else {
            $base.ReasonCode = 'BLIND_AFTER_LAST_OBSERVATION'
            $base.Detail = 'no usable observation at or after the entry creation time'
        }
        return $base
    }

    if ($proven.Count -eq 1 -and $aliveUnverified.Count -eq 0 -and $unresolved.Count -eq 0 -and
        $hostMismatchAlive.Count -eq 0 -and $neverComplete.Count -eq 0 -and $blindInstances.Count -eq 0) {
        $hit = $proven[0]
        $proof = $hit.observation
        $base.Class = 'ATTRIBUTED_UNVERIFIED_CREATOR'
        $base.ReasonCode = 'ATTRIBUTED'
        $base.IdentityKey = [string]$hit.key
        $base.EvidenceEpoch = [int]$proof.epoch
        $base.EvidenceSampleId = [string]$proof.sampleId
        if ([int]$proof.epoch -eq [int]$Epoch -and $Epoch -gt 0) {
            $base.EvidenceLevel = 'same_epoch'
        } else {
            $base.EvidenceLevel = 'cross_epoch_historical'
        }
        $createdUtc = [datetime]::FromFileTimeUtc([int64]$hit.instance.creationFileTime).ToString('o')
        $base.TemporalRelation = [pscustomobject]@{
            processCreatedAtUtc = $createdUtc
            itemCreatedAtUtc    = [string]$Item.CreationTimeUtc
            observedAtUtc       = [string]$proof.observedAtUtc
            relation            = 'process_before_item_and_observed_at_or_after_item'
        }
        $base.PidReuseCheck = 'unique_valid_instance'
        $base.Detail = 'unique instance, time window, ancestry chain and host instance identity verified'
        return $base
    }

    $base.Class = 'IDENTITY_UNAVAILABLE'
    $base.ReasonCode = 'UNCLASSIFIED'
    $base.Detail = 'attribution conditions were not met'
    return $base
}

function Get-R1BTempVerdictFromSignals {
    param([Parameter(Mandatory = $true)]$Signals)
    $verdict = 'CLEAN'
    $reason = ''
    if ([bool]$Signals.HostIdentityMissing) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'host identity is missing'
    } elseif ([bool]$Signals.RootIdentityMissing) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'root identity is missing'
    } elseif ([bool]$Signals.HostAlive) {
        $verdict = 'FAIL'
        $reason = 'host is Alive'
    } elseif ([bool]$Signals.RootAlive) {
        $verdict = 'FAIL'
        $reason = 'root is Alive'
    } elseif ([bool]$Signals.HostOrRootUnknown) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'host or root state is Unknown'
    } elseif ([bool]$Signals.EdgeEnumFailed) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'edge residual enumeration failed'
        if ([string]$Signals.EdgeError) { $reason = $reason + ': ' + [string]$Signals.EdgeError }
    } elseif ([bool]$Signals.EdgeEnumIncomplete) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'edge residual enumeration incomplete'
    } elseif ([bool]$Signals.EdgeResidualPresent) {
        $verdict = 'FAIL'
        $reason = 'edge residual items present'
    } elseif ([int]$Signals.ClassificationCount -eq 0) {
        $verdict = 'CLEAN'
        $reason = 'no process and no file residual'
    } else {
        if ([int]$Signals.FailClassCount -gt 0) {
            $verdict = 'FAIL'
            $reason = 'residual includes SELF_REPORTED_ONLY or UNATTRIBUTED entries'
        } else {
            $verdict = 'INCONCLUSIVE'
            $reason = 'residual is attributed-unverified or identity-unavailable'
        }
    }
    return [pscustomobject]@{ Verdict = $verdict; Reason = $reason }
}
function Get-R1BTempKindOrdinal {
    param([Parameter(Mandatory = $true)][string]$Kind)
    if ($Kind -eq 'temp') { return 0 }
    if ($Kind -eq 'tmp') { return 1 }
    return 999
}

function Compare-R1BTempClassificationPair {
    param($Left, $Right)
    $leftKind = Get-R1BTempKindOrdinal -Kind ([string]$Left.Item.Kind)
    $rightKind = Get-R1BTempKindOrdinal -Kind ([string]$Right.Item.Kind)
    if ($leftKind -ne $rightKind) { if ($leftKind -lt $rightKind) { return -1 } else { return 1 } }
    $cmp = [System.StringComparer]::Ordinal.Compare([string]$Left.Item.FullPath, [string]$Right.Item.FullPath)
    if ($cmp -ne 0) { return $cmp }
    $cmp = [System.StringComparer]::Ordinal.Compare([string]$Left.Item.Name, [string]$Right.Item.Name)
    if ($cmp -ne 0) { return $cmp }
    $leftTicks = Get-R1BTempItemTicks -Text ([string]$Left.Item.CreationTimeUtc)
    $rightTicks = Get-R1BTempItemTicks -Text ([string]$Right.Item.CreationTimeUtc)
    if ($leftTicks -ne $rightTicks) { if ($leftTicks -lt $rightTicks) { return -1 } else { return 1 } }
    return [System.StringComparer]::Ordinal.Compare([string]$Left.Item.CreationTimeUtc, [string]$Right.Item.CreationTimeUtc)
}

function Invoke-R1BTempA1 {
    param(
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)][AllowNull()]$HostIdentity,
        [int]$HostPid = 0,
        [string]$HostState = '',
        [bool]$HostStateOk = $false,
        [string]$HostIdentityState = 'Missing',
        [int]$RootPid = 0,
        [string]$RootState = '',
        [bool]$RootStateOk = $false,
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false,
        [AllowNull()]$EdgeResidual = $null,
        [int]$Epoch = 0
    )
    $effectiveEpoch = [int]$Epoch
    if ($effectiveEpoch -le 0) { $effectiveEpoch = [int]$Audit.ResidualEpoch }
    if ($null -ne $HostIdentity -and [int]$HostPid -le 0) {
        $HostPid = [int]$HostIdentity.Pid
    }
    $residualIso = $Audit.ResidualIsolation
    if ($null -eq $residualIso -or $null -eq $residualIso.Temp -or $null -eq $residualIso.Tmp -or
        -not $residualIso.Temp.Ok -or -not $residualIso.Tmp.Ok) {
        return [pscustomobject]@{
            verdict = 'INCONCLUSIVE'; reason = 'residual isolation snapshot incomplete';
            hostPid = [int]$HostPid; hostState = [string]$HostState; hostStateOk = [bool]$HostStateOk;
            hostIdentityState = [string]$HostIdentityState;
            rootPid = [int]$RootPid; rootState = [string]$RootState; rootStateOk = [bool]$RootStateOk;
            rootIdentityState = [string]$RootIdentityState;
            edgeEnumOk = $false; edgeEnumComplete = $false; edgeError = 'residual snapshot incomplete';
            edgeItemCount = 0; residualCount = 0; classification = @(); selfReportedPids = @();
            epoch = [int]$effectiveEpoch; sampleEpochs = @();
            rawVerdict = 'INCONCLUSIVE'; effectiveBaseVerdict = 'INCONCLUSIVE'; finalVerdict = 'INCONCLUSIVE';
            identitySummary = [pscustomobject]@{ observationCount = 0; identityCount = 0; conflictPids = @() };
            attributionProvenance = @(); schemaVersion = 'a1-attribution-v2';
            pidCluePatterns = @($script:R1BTempPidCluePatterns | ForEach-Object { [string]$_.Name })
        }
    }
    $items = @(Get-R1BTempResidualRecords -Iso $residualIso)
    $itemEntries = @()
    $entriesByKey = @{}
    foreach ($item in $items) {
        $itemKey = Get-R1BTempItemIdentityKey -Item $item
        if (-not $entriesByKey.ContainsKey([string]$itemKey)) {
            $entry = [pscustomobject]@{
                Key      = [string]$itemKey
                Item     = $item
                Count    = 0
                Variants = @()
            }
            $entriesByKey[[string]$itemKey] = $entry
            $itemEntries += $entry
        }
        $entriesByKey[[string]$itemKey].Count = [int]$entriesByKey[[string]$itemKey].Count + 1
        $entriesByKey[[string]$itemKey].Variants = @($entriesByKey[[string]$itemKey].Variants) + [pscustomobject]@{
            item      = $item
            directory = [bool]$item.Directory
            length    = [int64]$item.Length
            modified  = [string]$item.Modified
        }
    }
    foreach ($entry in $itemEntries) {
        $representative = $null
        foreach ($variant in @($entry.Variants)) {
            if ($null -eq $representative) { $representative = $variant; continue }
            if ((Compare-R1BTempItemAux -Left $variant -Right $representative) -lt 0) { $representative = $variant }
        }
        if ($null -ne $representative -and $null -ne $representative.item) { $entry.Item = $representative.item }
    }
    $classificationPairs = @()
    $ancestryIncomplete = $false
    $identityIndex = Build-R1BProcessIdentityIndex -Samples @($Audit.ProcessSamples) -HostPid $HostPid -HostIdentity $HostIdentity
    $unknownViews = @{}
    $viewByItemKey = @{}
    foreach ($entry in $itemEntries) {
        $pidClue = Get-R1BTempPidClue -Name ([string]$entry.Item.Name)
        $view = Get-R1BTempUnknownView -Item $entry.Item -PidClue ([int]$pidClue) -Rows @($identityIndex.UnknownRecords)
        if (-not $unknownViews.ContainsKey([string]$view.Key)) {
            $unknownViews[[string]$view.Key] = $view
        }
        $viewByItemKey[[string]$entry.Key] = $unknownViews[[string]$view.Key]
    }
    foreach ($entry in $itemEntries) {
        $item = $entry.Item
        $cls = Get-R1BTempResidualClass -Item $item -Audit $Audit -HostPid $HostPid -HostIdentity $HostIdentity -Epoch $effectiveEpoch -Index $identityIndex -RootIdentityState $RootIdentityState -RootCreateTime $RootCreateTime -RootCreateTimeOk $RootCreateTimeOk -UnknownView $viewByItemKey[[string]$entry.Key]
        if ([int]$entry.Count -gt 1) {
            $sortedVariants = @($entry.Variants)
            for ($i = 1; $i -lt $sortedVariants.Count; $i++) {
                $j = $i
                while ($j -gt 0 -and (Compare-R1BTempItemAux -Left $sortedVariants[$j] -Right $sortedVariants[$j - 1]) -lt 0) {
                    $swap = $sortedVariants[$j]
                    $sortedVariants[$j] = $sortedVariants[$j - 1]
                    $sortedVariants[$j - 1] = $swap
                    $j = $j - 1
                }
            }
            $variantSummaries = @()
            foreach ($variant in $sortedVariants) {
                $variantSummaries += [pscustomobject]@{
                    directory = [bool]$variant.directory
                    length    = [int64]$variant.length
                    modified  = [string]$variant.modified
                }
            }
            $variantJson = ConvertTo-Json -InputObject @($variantSummaries) -Compress -Depth 4
            $cls.Detail = ([string]$cls.Detail + '; duplicateItemVariants=' + [int]$entry.Count + '; variants=' + [string]$variantJson).TrimStart('; ')
        }
        if ($cls.Class -eq 'IDENTITY_UNAVAILABLE') { $ancestryIncomplete = $true }
        $record = [pscustomobject]@{
            kind             = [string]$item.Kind
            name             = [string]$item.Name
            fullPath         = [string]$item.FullPath
            directory        = [bool]$item.Directory
            length           = [int64]$item.Length
            creationTimeUtc  = [string]$item.CreationTimeUtc
            class            = [string]$cls.Class
            pidClue          = [int]$cls.PidClue
            reasonCode       = [string]$cls.ReasonCode
            pidCandidates    = @($cls.PidCandidates)
            identityKey      = [string]$cls.IdentityKey
            evidenceEpoch    = [int]$cls.EvidenceEpoch
            evidenceSampleId = [string]$cls.EvidenceSampleId
            evidenceLevel    = [string]$cls.EvidenceLevel
            temporalRelation = $cls.TemporalRelation
            pidReuseCheck    = [string]$cls.PidReuseCheck
            excludedInstances = @($cls.ExcludedInstances)
            aliveUnverified  = @($cls.AliveUnverified)
            unresolved       = @($cls.Unresolved)
            unknownCompetitors = @($cls.UnknownCompetitors)
            hostIdentityOk   = [bool]$cls.HostIdentityOk
            itemTimeProven   = [bool]$cls.ItemTimeProven
            detail           = [string]$cls.Detail
        }
        $provenance = $null
        if ($cls.Class -eq 'ATTRIBUTED_UNVERIFIED_CREATOR') {
            $provenance = [pscustomobject]@{
                fullPath        = [string]$item.FullPath
                name            = [string]$item.Name
                sampleId        = [string]$cls.EvidenceSampleId
                epoch           = [int]$cls.EvidenceEpoch
                evidenceLevel   = [string]$cls.EvidenceLevel
                identityKey     = [string]$cls.IdentityKey
                observedAtUtc   = [string]$cls.TemporalRelation.observedAtUtc
                itemCreatedAtUtc = [string]$item.CreationTimeUtc
                pidReuseCheck   = [string]$cls.PidReuseCheck
                excludedInstances = @($cls.ExcludedInstances)
            }
        }
        $classificationPairs += [pscustomobject]@{ Item = $item; Record = $record; Provenance = $provenance }
    }
    for ($i = 1; $i -lt $classificationPairs.Count; $i++) {
        $j = $i
        while ($j -gt 0 -and (Compare-R1BTempClassificationPair -Left $classificationPairs[$j] -Right $classificationPairs[$j - 1]) -lt 0) {
            $swap = $classificationPairs[$j]
            $classificationPairs[$j] = $classificationPairs[$j - 1]
            $classificationPairs[$j - 1] = $swap
            $j = $j - 1
        }
    }
    $classification = @()
    foreach ($pair in $classificationPairs) { $classification += $pair.Record }
    $attributionProvenance = @()
    foreach ($pair in $classificationPairs) {
        if ($null -ne $pair.Provenance) { $attributionProvenance += $pair.Provenance }
    }
    $identitySummary = [pscustomobject]@{
        observationCount  = [int]$identityIndex.ObservationCount
        identityCount     = [int]$identityIndex.IdentityCount
        sameSampleConflicts = @($identityIndex.SameSampleConflicts)
        unknownCreationRecords = @($identityIndex.UnknownRecords)
        hostIdentityOk    = [bool]$identityIndex.HostIdentityOk
        hostIdentityError = [string]$identityIndex.HostIdentityError
        hostIdentity      = $identityIndex.HostIdentity
    }
    $edgeItems = @()
    $edgeOk = $false
    $edgeComplete = $false
    $edgeError = ''
    if ($null -ne $EdgeResidual) {
        $edgeOk = [bool]$EdgeResidual.Ok
        $edgeComplete = [bool]$edgeOk
        if ($EdgeResidual.PSObject.Properties.Name -contains 'Complete') {
            $edgeComplete = [bool]$EdgeResidual.Complete
        }
        $edgeError = [string]$EdgeResidual.Error
        $edgeItems = @($EdgeResidual.Items)
    }
    # P0: signal collection layer. Behaviour-preserving refactor only.
    # These signals are extracted from the same inputs, in the same order, and feed the
    # unchanged verdict chain below. No schema, classification order, or failClasses change.
    $sigHostIdentityMissing = [bool]($HostIdentityState -eq 'Missing')
    $sigRootIdentityMissing = [bool]($RootIdentityState -eq 'Missing')
    $sigHostAlive = [bool]($HostIdentityState -eq 'Known' -and $HostStateOk -and $HostState -eq 'Alive')
    $sigRootAlive = [bool]($RootIdentityState -eq 'Known' -and $RootStateOk -and $RootState -eq 'Alive')
    $sigHostOrRootUnknown = [bool](
        ($HostIdentityState -eq 'Known' -and ((-not $HostStateOk) -or $HostState -eq 'Unknown')) -or
        ($RootIdentityState -eq 'Known' -and ((-not $RootStateOk) -or $RootState -eq 'Unknown')))
    $sigEdgeEnumFailed = [bool]($null -eq $EdgeResidual -or -not $edgeOk)
    $sigEdgeEnumIncomplete = [bool](-not $edgeComplete)
    $sigEdgeResidualCount = [int]@($edgeItems).Count
    $sigEdgeResidualPresent = [bool]($sigEdgeResidualCount -gt 0)
    $sigClassificationCount = [int]@($classification).Count
    $failClasses = @($classification | Where-Object { $_.class -eq 'SELF_REPORTED_ONLY' -or $_.class -eq 'UNATTRIBUTED' })
    $sigFailClassCount = [int]@($failClasses).Count

    # P1: Raw/Effective aggregation framework. The dependency whitelist is NOT enabled in
    # this stage, so no classification entry is excluded and effectiveBaseVerdict must equal
    # rawVerdict for every scenario.
    $rawSignals = [pscustomobject]@{
        HostIdentityMissing = [bool]$sigHostIdentityMissing
        RootIdentityMissing = [bool]$sigRootIdentityMissing
        HostAlive           = [bool]$sigHostAlive
        RootAlive           = [bool]$sigRootAlive
        HostOrRootUnknown   = [bool]$sigHostOrRootUnknown
        EdgeEnumFailed      = [bool]$sigEdgeEnumFailed
        EdgeEnumIncomplete  = [bool]$sigEdgeEnumIncomplete
        EdgeResidualPresent = [bool]$sigEdgeResidualPresent
        ClassificationCount = [int]$sigClassificationCount
        FailClassCount      = [int]$sigFailClassCount
        EdgeError           = [string]$edgeError
    }
    $rawOutcome = Get-R1BTempVerdictFromSignals -Signals $rawSignals
    $rawVerdict = [string]$rawOutcome.Verdict

    # P1 has no exclusions yet; the effective view is a copy of the raw classification.
    $effectiveClassification = @($classification)
    $effectiveFailClasses = @($effectiveClassification | Where-Object { $_.class -eq 'SELF_REPORTED_ONLY' -or $_.class -eq 'UNATTRIBUTED' })
    $effectiveSignals = [pscustomobject]@{
        HostIdentityMissing = [bool]$sigHostIdentityMissing
        RootIdentityMissing = [bool]$sigRootIdentityMissing
        HostAlive           = [bool]$sigHostAlive
        RootAlive           = [bool]$sigRootAlive
        HostOrRootUnknown   = [bool]$sigHostOrRootUnknown
        EdgeEnumFailed      = [bool]$sigEdgeEnumFailed
        EdgeEnumIncomplete  = [bool]$sigEdgeEnumIncomplete
        EdgeResidualPresent = [bool]$sigEdgeResidualPresent
        ClassificationCount = [int]@($effectiveClassification).Count
        FailClassCount      = [int]@($effectiveFailClasses).Count
        EdgeError           = [string]$edgeError
    }
    $effectiveOutcome = Get-R1BTempVerdictFromSignals -Signals $effectiveSignals
    $effectiveBaseVerdict = [string]$effectiveOutcome.Verdict

    $finalVerdict = $rawVerdict
    $verdict = $finalVerdict
    $reason = [string]$rawOutcome.Reason
    if ($ancestryIncomplete -and $verdict -eq 'CLEAN') {
        $verdict = 'INCONCLUSIVE'
        $finalVerdict = 'INCONCLUSIVE'
        $reason = 'identity evidence incomplete'
    }
    $sampleEpochs = @($Audit.ProcessSamples | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_.epoch } | Sort-Object -Unique)
    return [pscustomobject]@{
        verdict            = $verdict
        reason             = $reason
        epoch              = [int]$effectiveEpoch
        sampleEpochs       = @($sampleEpochs)
        hostPid            = [int]$HostPid
        hostState          = [string]$HostState
        hostStateOk        = [bool]$HostStateOk
        hostIdentityState  = [string]$HostIdentityState
        rootPid            = [int]$RootPid
        rootState          = [string]$RootState
        rootStateOk        = [bool]$RootStateOk
        rootIdentityState  = [string]$RootIdentityState
        edgeEnumOk         = [bool]$edgeOk
        edgeEnumComplete   = [bool]$edgeComplete
        edgeError          = [string]$edgeError
        edgeItemCount      = [int]$edgeItems.Count
        residualCount      = [int]$classification.Count
        classification     = @($classification)
        rawVerdict         = [string]$rawVerdict
        effectiveBaseVerdict = [string]$effectiveBaseVerdict
        finalVerdict       = [string]$finalVerdict
        selfReportedPids   = @($Audit.SelfReportedPids)
        identitySummary    = $identitySummary
        attributionProvenance = @($attributionProvenance)
        schemaVersion      = 'a1-attribution-v2'
        pidCluePatterns    = @($script:R1BTempPidCluePatterns | ForEach-Object { [string]$_.Name })
    }
}

function Invoke-R1BTempA2 {
    param([Parameter(Mandatory = $true)]$Audit)
    $before = $Audit.IsolationBefore
    $after = $Audit.IsolationAfter
    if ($null -eq $before -or $null -eq $after) {
        return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'isolation snapshot missing'; unexpected = @(); addedTemp = @(); removedTemp = @(); recreatedTemp = @(); modifiedTemp = @(); addedTempCount = 0 }
    }
    $failures = @()
    $addedTemp = @()
    $removedTemp = @()
    $recreatedTemp = @()
    $modifiedTemp = @()
    foreach ($snapName in @('Temp', 'Tmp', 'AppData', 'AppDataClipRead', 'LocalAppData', 'LocalClipRead', 'LocalMicrosoft', 'Web', 'Out')) {
        $b = $before.$snapName
        $a = $after.$snapName
        if ($null -eq $b -or -not $b.Ok -or $null -eq $a -or -not $a.Ok) {
            return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'isolation snapshot incomplete: ' + $snapName; unexpected = @(); addedTemp = @($addedTemp); removedTemp = @($removedTemp); recreatedTemp = @($recreatedTemp); modifiedTemp = @($modifiedTemp) }
        }
        if ($snapName -eq 'Temp' -or $snapName -eq 'Tmp') {
            $cmp = Compare-R1BSnapshot -Before @($b.Items) -After @($a.Items)
            foreach ($x in @($cmp.Added)) {
                $addedTemp += [pscustomobject]@{ kind = [string]$snapName; name = [string]$x.Name; fullPath = [string]$x.FullPath; creationTimeUtc = [string]$x.CreationTimeUtc; directory = [bool]$x.Directory }
            }
            foreach ($x in @($cmp.Removed)) {
                $removedTemp += [pscustomobject]@{ kind = [string]$snapName; name = [string]$x.Name; fullPath = [string]$x.FullPath; creationTimeUtc = [string]$x.CreationTimeUtc; directory = [bool]$x.Directory }
            }
            foreach ($x in @($cmp.Recreated)) {
                $recreatedTemp += [pscustomobject]@{ kind = [string]$snapName; name = [string]$x.Name; beforeCreationUtc = [string]$x.BeforeCreationUtc; afterCreationUtc = [string]$x.AfterCreationUtc; directory = [bool]$x.Directory }
            }
            foreach ($x in @($cmp.Modified)) {
                $modifiedTemp += [pscustomobject]@{ kind = [string]$snapName; name = [string]$x.Name; beforeSize = [int64]$x.BeforeSize; afterSize = [int64]$x.AfterSize; beforeUtc = [string]$x.BeforeUtc; afterUtc = [string]$x.AfterUtc }
            }
            if ($cmp.Removed.Count -gt 0) { $failures += ($snapName + ': baseline entries removed') }
            if ($cmp.Recreated.Count -gt 0) { $failures += ($snapName + ': baseline entries recreated') }
            if ($cmp.Modified.Count -gt 0) { $failures += ($snapName + ': baseline entries modified') }
            continue
        }
        $allowed = @()
        switch ($snapName) {
            'Web' { $allowed = @('index.html') }
            'Out' { $allowed = @('host.log', 'stdout.txt', 'stderr.txt') }
            'AppData' { $allowed = @('ClipRead') }
            'AppDataClipRead' { $allowed = @('config.json') }
            'LocalAppData' { $allowed = @('ClipRead', 'Microsoft') }
            'LocalClipRead' { $allowed = @('EdgeProfile', 'EdgeProfile2', 'EdgeProfile3') }
            'LocalMicrosoft' { $allowed = @('Edge', 'Windows') }
            default { $allowed = @() }
        }
        foreach ($item in @($a.Items)) {
            if ($allowed -notcontains [string]$item.Name) {
                $failures += ($snapName + ': unexpected entry ' + [string]$item.Name)
            }
        }
    }
    if ($failures.Count -gt 0) {
        return [pscustomobject]@{
            verdict = 'FAIL'; reason = 'isolation boundary violation';
            unexpected = @($failures);
            addedTemp = @($addedTemp); removedTemp = @($removedTemp);
            recreatedTemp = @($recreatedTemp); modifiedTemp = @($modifiedTemp);
            addedTempCount = [int]$addedTemp.Count;
            note = 'Temp/Tmp additions are reported only; A1 classifies the final residual snapshot'
        }
    }
    return [pscustomobject]@{
        verdict = 'CLEAN'; reason = 'isolation boundary intact';
        unexpected = @();
        addedTemp = @($addedTemp); removedTemp = @($removedTemp);
        recreatedTemp = @($recreatedTemp); modifiedTemp = @($modifiedTemp);
        addedTempCount = [int]$addedTemp.Count;
        note = 'Temp/Tmp additions are reported only; A1 classifies the final residual snapshot'
    }
}

function Invoke-R1BTempA3 {
    param([Parameter(Mandatory = $true)]$Audit)
    $b = $Audit.ConfigBefore
    $a = $Audit.ConfigAfter
    if ($null -eq $b -or $null -eq $a) {
        return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'config state missing'; before = $b; after = $a }
    }
    if ($b.Error -or $a.Error) {
        return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'config read failed'; before = $b; after = $a }
    }
    $verdict = 'CLEAN'
    $reason = ''
    if ($b.Exists) {
        if (-not $a.Exists) { $verdict = 'FAIL'; $reason = 'config existed before and is missing after' }
        elseif ([string]$b.Sha256 -ne [string]$a.Sha256) { $verdict = 'FAIL'; $reason = 'config hash changed' }
        else { $reason = 'config exists and is unchanged' }
    } else {
        if ($a.Exists) { $verdict = 'FAIL'; $reason = 'config was created unexpectedly' }
        else { $reason = 'config absent before and after' }
    }
    return [pscustomobject]@{ verdict = $verdict; reason = $reason; before = $b; after = $a }
}

function Invoke-R1BTempA4 {
    param([Parameter(Mandatory = $true)]$Audit)
    $after = $Audit.IsolationAfter
    if ($null -eq $after -or $null -eq $after.LocalAppData -or -not $after.LocalAppData.Ok) {
        return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'localappdata snapshot missing'; unexpected = @() }
    }
    $failures = @()
    foreach ($item in @($after.LocalAppData.Items)) {
        if (@('ClipRead', 'Microsoft') -notcontains [string]$item.Name) {
            $failures += ('localappdata: unexpected entry ' + [string]$item.Name)
        }
    }
    if ($null -eq $after.LocalClipRead -or -not $after.LocalClipRead.Ok) {
        return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'localappdata\ClipRead snapshot missing'; unexpected = @($failures) }
    }
    foreach ($item in @($after.LocalClipRead.Items)) {
        if (@('EdgeProfile', 'EdgeProfile2', 'EdgeProfile3') -notcontains [string]$item.Name) {
            $failures += ('localappdata\ClipRead: unexpected entry ' + [string]$item.Name)
        }
    }
    if ($null -eq $after.LocalMicrosoft -or -not $after.LocalMicrosoft.Ok) {
        return [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'localappdata\Microsoft snapshot missing'; unexpected = @($failures) }
    }
    foreach ($item in @($after.LocalMicrosoft.Items)) {
        if (@('Edge', 'Windows') -notcontains [string]$item.Name) {
            $failures += ('localappdata\Microsoft: unexpected entry ' + [string]$item.Name)
        }
    }
    if ($failures.Count -gt 0) {
        return [pscustomobject]@{ verdict = 'FAIL'; reason = 'localappdata whitelist violation'; unexpected = @($failures) }
    }
    return [pscustomobject]@{ verdict = 'CLEAN'; reason = 'localappdata whitelist intact'; unexpected = @() }
}

function Invoke-R1BTempA5 {
    param([Parameter(Mandatory = $true)]$Audit)
    $b = $Audit.GlobalBefore
    $a = $Audit.GlobalAfter
    if ($null -eq $b -or $null -eq $a -or -not $b.Ok -or -not $a.Ok) {
        return [pscustomobject]@{
            verdict = 'INCONCLUSIVE'; reason = 'global TEMP snapshot incomplete';
            tierA = [pscustomobject]@{ count = 0; note = 'isolated tree changes are judged by A1/A2' };
            tierB = [pscustomobject]@{ evaluated = $false; reason = 'no creator attribution capability in this non-admin environment'; count = 0 };
            tierC = [pscustomobject]@{ count = 0; items = @() };
            coverageGap = $true; coverageGapReason = 'global snapshot incomplete';
            environmentalNoiseObserved = $Audit.SilentPeriod;
            note = 'watcher and polling increase observability but cannot prove the absence of unwritten operations'
        }
    }
    $cmp = Compare-R1BSnapshot -Before @($b.Items) -After @($a.Items)
    $tierC = @()
    foreach ($x in @($cmp.Added)) { $tierC += [pscustomobject]@{ kind = 'added'; name = [string]$x.Name } }
    foreach ($x in @($cmp.Removed)) { $tierC += [pscustomobject]@{ kind = 'removed'; name = [string]$x.Name } }
    foreach ($x in @($cmp.Recreated)) { $tierC += [pscustomobject]@{ kind = 'recreated'; name = [string]$x.Name } }
    foreach ($x in @($cmp.Modified)) { $tierC += [pscustomobject]@{ kind = 'modified'; name = [string]$x.Name } }
    $gap = $false
    $gapReason = ''
    if ($Audit.MonitorStop -and [bool]$Audit.MonitorStop.CoverageGap) {
        $gap = $true
        $gapReason = [string]$Audit.MonitorStop.CoverageGapReason
    }
    if ($Audit.MonitorStart -and -not [bool]$Audit.MonitorStart.Started) {
        $gap = $true
        $gapReason = ($gapReason + '; monitor not started').Trim('; ')
    }
    $verdict = 'CLEAN'
    $reason = 'no global TEMP change'
    if ($gap) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'coverage gap: ' + $gapReason
    } elseif ($tierC.Count -gt 0) {
        $verdict = 'INCONCLUSIVE'
        $reason = 'global TEMP tier C changes are unattributed'
    }
    return [pscustomobject]@{
        verdict                 = $verdict
        reason                  = $reason
        tierA                   = [pscustomobject]@{ count = 0; note = 'isolated tree changes are judged by A1/A2' }
        tierB                   = [pscustomobject]@{ evaluated = $false; reason = 'no creator attribution capability in this non-admin environment'; count = 0 }
        tierC                   = [pscustomobject]@{ count = $tierC.Count; items = @($tierC) }
        coverageGap             = [bool]$gap
        coverageGapReason       = [string]$gapReason
        environmentalNoiseObserved = $Audit.SilentPeriod
        note                    = 'watcher and polling increase observability but cannot prove the absence of unwritten operations'
    }
}

function Write-R1BTempEventsFile {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Audit
    )
    $stop = $Audit.MonitorStop
    $events = @()
    if ($stop) { $events = @($stop.Events) }
    $jsonEvents = @()
    foreach ($ev in $events) { $jsonEvents += [string]$ev.Json }
    $hashBuilder = New-Object System.Text.StringBuilder
    foreach ($j in $jsonEvents) { [void]$hashBuilder.AppendLine($j) }
    $hashText = $hashBuilder.ToString()
    $savedHash = ''
    $fullHash = ''
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $savedHash = ([System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($hashText)))).Replace('-', '')
    } finally {
        $sha.Dispose()
    }
    $isComplete = $false
    if ($stop -and -not [bool]$stop.Truncated -and -not [bool]$stop.CoverageGap) { $isComplete = $true }
    if ($isComplete) { $fullHash = $savedHash }
    $hashNote = 'savedStreamSha256 covers the saved events only'
    if ($isComplete) { $hashNote = 'streamSha256 covers the complete observed stream' }
    $payload = [pscustomobject]@{
        schema                  = 'r1b-temp-events-v1'
        startedAtUtc            = if ($stop) { [string]$stop.StartedAtUtc } else { '' }
        stoppedAtUtc            = if ($stop) { [string]$stop.StoppedAtUtc } else { '' }
        eventsTotalObserved     = if ($stop) { [int64]$stop.EventsTotalObserved } else { 0 }
        eventsSaved             = if ($stop) { [int64]$stop.EventsSaved } else { 0 }
        serializedBytesSaved    = if ($stop) { [int64]$stop.SerializedBytesSaved } else { 0 }
        truncated               = if ($stop) { [bool]$stop.Truncated } else { $false }
        truncatedAtUtc          = if ($stop) { [string]$stop.TruncatedAtUtc } else { '' }
        truncationReason        = if ($stop) { [string]$stop.TruncationReason } else { '' }
        baselineCacheOverflow   = if ($stop) { [bool]$stop.BaselineCacheOverflow } else { $true }
        baselineCacheDropped    = if ($stop) { [int64]$stop.BaselineCacheDropped } else { 0 }
        savedStreamSha256       = $savedHash
        streamSha256            = $fullHash
        streamHashNote          = $hashNote
        drainTimedOut           = if ($stop) { [bool]$stop.DrainTimedOut } else { $false }
        disableFailed           = if ($stop) { [bool]$stop.DisableFailed } else { $true }
        watcherDisposeFailed    = if ($stop) { [bool]$stop.WatcherDisposeFailed } else { $true }
        stopEventDisposeFailed  = if ($stop) { [bool]$stop.StopEventDisposeFailed } else { $true }
        disposeFailed           = if ($stop) { [bool]$stop.DisposeFailed } else { $true }
        coverageGap             = if ($stop) { [bool]$stop.CoverageGap } else { $true }
        coverageGapReason       = if ($stop) { [string]$stop.CoverageGapReason } else { 'monitor not stopped' }
        pollFailures            = if ($stop) { [int]$stop.PollFailures } else { 0 }
        lastError               = if ($stop) { [string]$stop.LastError } else { '' }
        events                  = @($jsonEvents)
    }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('{')
    [void]$builder.Append('"schema":"' + $payload.schema + '",')
    [void]$builder.Append('"startedAtUtc":' + (ConvertTo-Json -InputObject $payload.startedAtUtc -Compress) + ',')
    [void]$builder.Append('"stoppedAtUtc":' + (ConvertTo-Json -InputObject $payload.stoppedAtUtc -Compress) + ',')
    [void]$builder.Append('"eventsTotalObserved":' + $payload.eventsTotalObserved + ',')
    [void]$builder.Append('"eventsSaved":' + $payload.eventsSaved + ',')
    [void]$builder.Append('"serializedBytesSaved":' + $payload.serializedBytesSaved + ',')
    [void]$builder.Append('"truncated":' + $(if ($payload.truncated) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"truncatedAtUtc":' + (ConvertTo-Json -InputObject $payload.truncatedAtUtc -Compress) + ',')
    [void]$builder.Append('"truncationReason":' + (ConvertTo-Json -InputObject $payload.truncationReason -Compress) + ',')
    [void]$builder.Append('"baselineCacheOverflow":' + $(if ($payload.baselineCacheOverflow) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"baselineCacheDropped":' + $payload.baselineCacheDropped + ',')
    [void]$builder.Append('"savedStreamSha256":' + (ConvertTo-Json -InputObject $payload.savedStreamSha256 -Compress) + ',')
    [void]$builder.Append('"streamSha256":' + (ConvertTo-Json -InputObject $payload.streamSha256 -Compress) + ',')
    [void]$builder.Append('"streamHashNote":' + (ConvertTo-Json -InputObject $payload.streamHashNote -Compress) + ',')
    [void]$builder.Append('"drainTimedOut":' + $(if ($payload.drainTimedOut) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"disableFailed":' + $(if ($payload.disableFailed) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"watcherDisposeFailed":' + $(if ($payload.watcherDisposeFailed) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"stopEventDisposeFailed":' + $(if ($payload.stopEventDisposeFailed) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"disposeFailed":' + $(if ($payload.disposeFailed) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"coverageGap":' + $(if ($payload.coverageGap) { 'true' } else { 'false' }) + ',')
    [void]$builder.Append('"coverageGapReason":' + (ConvertTo-Json -InputObject $payload.coverageGapReason -Compress) + ',')
    [void]$builder.Append('"pollFailures":' + $payload.pollFailures + ',')
    [void]$builder.Append('"lastError":' + (ConvertTo-Json -InputObject $payload.lastError -Compress) + ',')
    [void]$builder.Append('"events":[')
    for ($i = 0; $i -lt $jsonEvents.Count; $i++) {
        if ($i -gt 0) { [void]$builder.Append(',') }
        [void]$builder.Append($jsonEvents[$i])
    }
    [void]$builder.Append(']}')
    $path = Join-Path $Context.Evidence 'temp-window-events.json'
    Write-R1BTextNoBom -Path $path -Text $builder.ToString()
    $null = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
}

function Complete-R1BTempResidualAudit {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)][AllowNull()]$HostIdentity,
        [int]$HostPid = 0,
        [string]$HostState = '',
        [bool]$HostStateOk = $false,
        [string]$HostIdentityState = 'Missing',
        [int]$RootPid = 0,
        [string]$RootState = '',
        [bool]$RootStateOk = $false,
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false,
        [AllowNull()]$EdgeResidual = $null,
        [int]$Epoch = -1
    )
    $epochValue = [int]$Epoch
    if ($epochValue -lt 0) {
        $Audit.ResidualEpoch = [int]$Audit.ResidualEpoch + 1
        $epochValue = [int]$Audit.ResidualEpoch
    } else {
        $Audit.ResidualEpoch = [int]$epochValue
    }
    $Audit.ResidualIsolation = Get-R1BIsolationSnapshot -Context $Context
    $Audit.SelfReportedPids = @(Get-R1BTempSelfReportedPids -Context $Context)
    $Audit.A1 = Invoke-R1BTempA1 -Audit $Audit -HostIdentity $HostIdentity -HostPid $HostPid -HostState $HostState -HostStateOk $HostStateOk -HostIdentityState $HostIdentityState -RootPid $RootPid -RootState $RootState -RootStateOk $RootStateOk -RootIdentityState $RootIdentityState -RootCreateTime $RootCreateTime -RootCreateTimeOk $RootCreateTimeOk -EdgeResidual $EdgeResidual -Epoch $epochValue
    Write-R1BJson -Path (Join-Path $Context.Evidence 'temp-residue-classification.json') -Object ([pscustomobject]@{
        phase          = [string]$Context.Phase
        capturedAt     = (Get-Date).ToString('o')
        epoch          = [int]$epochValue
        hostPid        = [int]$HostPid
        hostState      = [string]$HostState
        hostIdentity   = [string]$HostIdentityState
        rootPid        = [int]$RootPid
        rootState      = [string]$RootState
        rootIdentity   = [string]$RootIdentityState
        edgeResidual   = $EdgeResidual
        verdict        = [string]$Audit.A1.verdict
        reason         = [string]$Audit.A1.reason
        classification = @($Audit.A1.classification)
        schemaVersion  = [string]$Audit.A1.schemaVersion
        identitySummary = $Audit.A1.identitySummary
        attributionProvenance = @($Audit.A1.attributionProvenance)
    })
    return $Audit
}

function Complete-R1BFinalResidual {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)][AllowNull()]$HostIdentity,
        [AllowNull()]$EdgeResidual = $null,
        [int]$HostPid = 0,
        [string]$HostState = '',
        [bool]$HostStateOk = $false,
        [string]$HostIdentityState = 'Missing',
        [int]$RootPid = 0,
        [string]$RootState = '',
        [bool]$RootStateOk = $false,
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false
    )
    $Audit.ResidualEpoch = [int]$Audit.ResidualEpoch + 1
    $epochValue = [int]$Audit.ResidualEpoch
    $snapshotAt = (Get-Date).ToString('o')
    if ($null -ne $EdgeResidual) {
        $edgeForDecision = $EdgeResidual
    } else {
        $edgeForDecision = Get-R1BEdgeProcesses -Context $Context -ProfilePaths (Get-R1BProfilePaths -Context $Context)
    }
    Write-R1BJson -Path (Join-Path $Context.Evidence 'processes-after-10s.json') -Object ([pscustomobject]@{
        capturedAt = $snapshotAt
        epoch      = [int]$epochValue
        label      = 'final-residual'
        snapshot   = $edgeForDecision
    })
    Save-R1BTempProcessSample -Audit $Audit -Context $Context -Label 'final-residual' -HostPid $HostPid -RootPid $RootPid -Epoch $epochValue -EdgeSnapshot $edgeForDecision | Out-Null
    $Audit = Complete-R1BTempResidualAudit -Context $Context -Audit $Audit -HostIdentity $HostIdentity `
        -HostPid $HostPid -HostState $HostState -HostStateOk $HostStateOk -HostIdentityState $HostIdentityState `
        -RootPid $RootPid -RootState $RootState -RootStateOk $RootStateOk -RootIdentityState $RootIdentityState `
        -RootCreateTime $RootCreateTime -RootCreateTimeOk $RootCreateTimeOk `
        -EdgeResidual $edgeForDecision -Epoch $epochValue
    if ($Audit.StageState.Contains('S_residual')) {
        if ($Audit.StageState['S_residual'].State -eq 'NOT_REACHED') {
            Enter-R1BTempAuditStage -Audit $Audit -Stage 'S_residual'
        }
        if ($Audit.StageState['S_residual'].State -eq 'INCOMPLETE') {
            Complete-R1BTempAuditStage -Audit $Audit -Stage 'S_residual'
        }
    }
    $Audit.FinalSnapshotAt = $snapshotAt
    $Audit.FinalSnapshotAfterSideEffects = $true
    return $Audit
}

function Test-R1BAddedTempCoverage {
    param(
        [Parameter(Mandatory = $true)]$Audit
    )
    $missing = @()
    $checked = 0
    $a2 = $Audit.A2
    $a1 = $Audit.A1
    if ($null -eq $a2 -or $null -eq $a1) {
        return [pscustomobject]@{ Ok = $false; Checked = 0; Missing = @('A1 or A2 result missing'); Reason = 'added temp coverage cannot be evaluated' }
    }
    $added = @($a2.addedTemp)
    if ($added.Count -eq 0) {
        return [pscustomobject]@{ Ok = $true; Checked = 0; Missing = @(); Reason = 'no added temp entries' }
    }
    $finalItems = @()
    if ($null -ne $Audit.ResidualIsolation) {
        $finalItems = @(Get-R1BTempResidualRecords -Iso $Audit.ResidualIsolation)
    }
    $finalKeys = @{}
    foreach ($i in $finalItems) {
        $finalKeys[(([string]$i.FullPath) + '|' + ([string]$i.CreationTimeUtc))] = $true
    }
    $classKeys = @{}
    foreach ($c in @($a1.classification)) {
        $classKeys[(([string]$c.fullPath) + '|' + ([string]$c.creationTimeUtc))] = [string]$c.class
    }
    foreach ($x in $added) {
        $key = ([string]$x.fullPath) + '|' + ([string]$x.creationTimeUtc)
        if (-not $finalKeys.ContainsKey($key)) { continue }
        $checked++
        if (-not $classKeys.ContainsKey($key)) { $missing += $key }
    }
    return [pscustomobject]@{
        Ok      = [bool]($missing.Count -eq 0)
        Checked = [int]$checked
        Missing = @($missing)
        Reason  = if ($missing.Count -eq 0) { 'every surviving added temp entry reached A1 classification' } else { 'added temp entry missing from A1 classification' }
    }
}

function Test-R1BEpochBinding {
    param([Parameter(Mandatory = $true)]$Audit)
    $problems = @()
    $a1 = $Audit.A1
    if ($null -eq $a1) {
        $problems += 'A1 missing'
    } else {
        if ([int]$a1.epoch -ne [int]$Audit.ResidualEpoch) {
            $problems += ('A1 epoch ' + [int]$a1.epoch + ' != residual epoch ' + [int]$Audit.ResidualEpoch)
        }
        $epochs = @($a1.sampleEpochs)
        if ($epochs -notcontains [int]$Audit.ResidualEpoch) {
            $problems += ('no process sample carries residual epoch ' + [int]$Audit.ResidualEpoch)
        }
    }
    $isoMatches = $true
    if ($null -ne $Audit.ResidualIsolation -and $null -ne $Audit.IsolationAfter) {
        $resTemp = $Audit.ResidualIsolation.Temp
        $finTemp = $Audit.IsolationAfter.Temp
        if ($null -ne $resTemp -and $null -ne $finTemp) {
            if ([string]$resTemp.Error -ne [string]$finTemp.Error) { $isoMatches = $false }
        }
    }
    if (-not [bool]$Audit.FinalSnapshotAfterSideEffects) {
        $problems += 'final residual snapshot was not taken after cleanup/monitor stop'
    }
    return [pscustomobject]@{
        Ok             = [bool]($problems.Count -eq 0)
        Problems       = @($problems)
        ResidualEpoch  = [int]$Audit.ResidualEpoch
        A1Epoch        = if ($null -ne $a1) { [int]$a1.epoch } else { -1 }
        SnapshotAfterSideEffects = [bool]$Audit.FinalSnapshotAfterSideEffects
        IsolationSnapshotReadable = [bool]$isoMatches
    }
}

function Complete-R1BTempAudit {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Audit,
        [Parameter(Mandatory = $true)]$GlobalAfter
    )
    try {
        $Audit.GlobalAfter = $GlobalAfter

        if ($Audit.Monitor) { $Audit.MonitorStop = $Audit.Monitor.Stop() }
        Write-R1BTempEventsFile -Context $Context -Audit $Audit

        $iso = Get-R1BIsolationSnapshot -Context $Context
        $Audit.IsolationAfter = $iso
        $Audit.ConfigAfter = Get-R1BConfigFileState -Context $Context
        Write-R1BIsolationFile -Path (Join-Path $Context.Evidence 'temp-isolated-after.json') -Iso $iso
        Write-R1BJson -Path (Join-Path $Context.Evidence 'temp-global-after.json') -Object ([pscustomobject]@{
            capturedAt = (Get-Date).ToString('o')
            ok         = [bool]$GlobalAfter.Ok
            error      = [string]$GlobalAfter.Error
            items      = @($GlobalAfter.Items)
        })

        $Audit.A2 = Invoke-R1BTempA2 -Audit $Audit
        $Audit.A3 = Invoke-R1BTempA3 -Audit $Audit
        $Audit.A4 = Invoke-R1BTempA4 -Audit $Audit
        $Audit.A5 = Invoke-R1BTempA5 -Audit $Audit
        if ($null -eq $Audit.A1) {
            $Audit.A1 = [pscustomobject]@{ verdict = 'INCONCLUSIVE'; reason = 'residual audit was not executed'; classification = @(); epoch = 0; sampleEpochs = @() }
        }
        $epochBinding = Test-R1BEpochBinding -Audit $Audit
        $addedCoverage = Test-R1BAddedTempCoverage -Audit $Audit

        $pre = [pscustomobject]@{
            phase       = [string]$Context.Phase
            runId       = [string]$Context.RunId
            stagesState = (Get-R1BTempStagesStateObject -Audit $Audit)
            stageOrderViolation = [string]$Audit.StageOrderViolation
            residualEpoch = [int]$Audit.ResidualEpoch
            finalSnapshotAt = [string]$Audit.FinalSnapshotAt
            finalSnapshotAfterSideEffects = [bool]$Audit.FinalSnapshotAfterSideEffects
            epochBinding = $epochBinding
            addedTempCoverage = $addedCoverage
            auditSurfaceWritesAfterSnapshot = @('evidence/**')
            monitor     = [pscustomobject]@{
                start = $Audit.MonitorStart
                stop  = [pscustomobject]@{
                    stopped              = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.Stopped } else { $false }
                    drainTimedOut        = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.DrainTimedOut } else { $false }
                    disableFailed        = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.DisableFailed } else { $true }
                    watcherDisposeFailed = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.WatcherDisposeFailed } else { $true }
                    stopEventDisposeFailed = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.StopEventDisposeFailed } else { $true }
                    disposeFailed        = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.DisposeFailed } else { $true }
                    lastError            = if ($Audit.MonitorStop) { [string]$Audit.MonitorStop.LastError } else { '' }
                    baselineCacheOverflow = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.BaselineCacheOverflow } else { $true }
                    baselineCacheDropped = if ($Audit.MonitorStop) { [int64]$Audit.MonitorStop.BaselineCacheDropped } else { 0 }
                    coverageGap          = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.CoverageGap } else { $true }
                    coverageGapReason    = if ($Audit.MonitorStop) { [string]$Audit.MonitorStop.CoverageGapReason } else { 'monitor not stopped' }
                    truncated            = if ($Audit.MonitorStop) { [bool]$Audit.MonitorStop.Truncated } else { $false }
                    truncationReason     = if ($Audit.MonitorStop) { [string]$Audit.MonitorStop.TruncationReason } else { '' }
                    truncatedAtUtc       = if ($Audit.MonitorStop) { [string]$Audit.MonitorStop.TruncatedAtUtc } else { '' }
                    eventsTotalObserved  = if ($Audit.MonitorStop) { [int64]$Audit.MonitorStop.EventsTotalObserved } else { 0 }
                    eventsSaved          = if ($Audit.MonitorStop) { [int64]$Audit.MonitorStop.EventsSaved } else { 0 }
                    serializedBytesSaved = if ($Audit.MonitorStop) { [int64]$Audit.MonitorStop.SerializedBytesSaved } else { 0 }
                    pollFailures         = if ($Audit.MonitorStop) { [int]$Audit.MonitorStop.PollFailures } else { 0 }
                }
            }
            silentPeriod = $Audit.SilentPeriod
            A1 = $Audit.A1
            A2 = $Audit.A2
            A3 = $Audit.A3
            A4 = $Audit.A4
            A5 = $Audit.A5
        }
        Write-R1BJson -Path (Join-Path $Context.Evidence 'temp-audit.json') -Object $pre

        Complete-R1BTempAuditStage -Audit $Audit -Stage 'S_final'
        $Audit.A6 = Invoke-R1BA6 -Context $Context -Audit $Audit

        $Audit.TempVerdict = 'CLEAN'
        $verdictEpoch = [int]$Audit.ResidualEpoch
        foreach ($v in @($Audit.A1.verdict, $Audit.A2.verdict, $Audit.A3.verdict, $Audit.A4.verdict, $Audit.A5.verdict, $Audit.A6.verdict)) {
            if ($v -eq 'FAIL') { $Audit.TempVerdict = 'FAIL'; break }
            if ($v -eq 'INCONCLUSIVE') { $Audit.TempVerdict = 'INCONCLUSIVE' }
        }
        if (-not [bool]$epochBinding.Ok) {
            if ($Audit.TempVerdict -eq 'CLEAN') { $Audit.TempVerdict = 'INCONCLUSIVE' }
        }
        if (-not [bool]$addedCoverage.Ok) {
            $Audit.TempVerdict = 'FAIL'
            $Audit.Error = $Audit.Error + ' addedTemp coverage broken: ' + (@($addedCoverage.Missing) -join '; ')
        }
        $Audit.TempVerdictEpoch = $verdictEpoch

        $final = [pscustomobject]@{
            phase       = [string]$Context.Phase
            runId       = [string]$Context.RunId
            stagesState = (Get-R1BTempStagesStateObject -Audit $Audit)
            stageOrderViolation = [string]$Audit.StageOrderViolation
            residualEpoch = [int]$Audit.ResidualEpoch
            tempVerdictEpoch = [int]$Audit.TempVerdictEpoch
            finalSnapshotAt = [string]$Audit.FinalSnapshotAt
            finalSnapshotAfterSideEffects = [bool]$Audit.FinalSnapshotAfterSideEffects
            epochBinding = $epochBinding
            addedTempCoverage = $addedCoverage
            auditSurfaceWritesAfterSnapshot = @('evidence/**')
            monitor     = $pre.monitor
            silentPeriod = $Audit.SilentPeriod
            A1 = $Audit.A1
            A2 = $Audit.A2
            A3 = $Audit.A3
            A4 = $Audit.A4
            A5 = $Audit.A5
            A6 = $Audit.A6
            a6ScopeNote = 'A6 validated the pre-A6 temp-audit.json; this final append is independently verified'
            tempVerdict = [string]$Audit.TempVerdict
            completedAt = (Get-Date).ToString('o')
        }
        $appendError = ''
        try {
            Write-R1BJson -Path (Join-Path $Context.Evidence 'temp-audit.json') -Object $final
            $text = [System.IO.File]::ReadAllText((Join-Path $Context.Evidence 'temp-audit.json'), [System.Text.Encoding]::UTF8)
            $null = ConvertFrom-Json -InputObject $text -ErrorAction Stop
            $Audit.A6AppendOk = $true
        } catch {
            $appendError = $_.Exception.Message
            $Audit.A6AppendOk = $false
            $Audit.TempVerdict = 'FAIL'
        }
        if (-not $Audit.A6AppendOk) {
            $Audit.Error = $Audit.Error + ' a6 append failed: ' + $appendError
        }
    } catch {
        $Audit.Error = $Audit.Error + ' complete: ' + $_.Exception.Message
        if ($Audit.TempVerdict -ne 'FAIL') { $Audit.TempVerdict = 'INCONCLUSIVE' }
    }
    return $Audit
}

function Add-R1BTempVerdictCheck {
    param(
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][System.Collections.ArrayList]$Checks,
        [Parameter(Mandatory = $true)][ValidateSet('CLEAN', 'FAIL', 'INCONCLUSIVE')][string]$TempVerdict,
        [AllowNull()]$Audit = $null
    )
    $detail = 'tempVerdict=' + $TempVerdict
    if ($Audit) {
        $a1 = ''
        $a2 = ''
        $a3 = ''
        $a4 = ''
        $a5 = ''
        $a6 = ''
        if ($Audit.A1) { $a1 = [string]$Audit.A1.verdict }
        if ($Audit.A2) { $a2 = [string]$Audit.A2.verdict }
        if ($Audit.A3) { $a3 = [string]$Audit.A3.verdict }
        if ($Audit.A4) { $a4 = [string]$Audit.A4.verdict }
        if ($Audit.A5) { $a5 = [string]$Audit.A5.verdict }
        if ($Audit.A6) { $a6 = [string]$Audit.A6.verdict }
        $detail = $detail + ' A1=' + $a1 + ' A2=' + $a2 + ' A3=' + $a3 + ' A4=' + $a4 + ' A5=' + $a5 + ' A6=' + $a6
        if ($Audit.Error) { $detail = $detail + ' error=' + [string]$Audit.Error }
    }
    $failed = $false
    $inconclusive = $false
    if ($TempVerdict -eq 'FAIL') {
        $failed = [bool](Add-R1BCheckFailed -Checks $Checks -Name 'TEMP audit verdict' -Ok $false -Detail $detail)
    } else {
        [void](Add-R1BCheckFailed -Checks $Checks -Name 'TEMP audit verdict' -Ok $true -Detail $detail)
        if ($TempVerdict -eq 'INCONCLUSIVE') { $inconclusive = $true }
    }
    return [pscustomobject]@{
        Failed       = [bool]$failed
        Inconclusive = [bool]$inconclusive
        Verdict      = [string]$TempVerdict
        Detail       = [string]$detail
    }
}
