param(
    [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'

$testsRoot = $PSScriptRoot
$r1bRoot = Split-Path -Parent $testsRoot
. (Join-Path $r1bRoot 'lib\R1B.Interop.ps1')
. (Join-Path $r1bRoot 'lib\R1B.Env.ps1')
. (Join-Path $r1bRoot 'lib\R1B.Evidence.ps1')
. (Join-Path $r1bRoot 'lib\R1B.TempAudit.ps1')

$script:BaseUtc = [datetime]::SpecifyKind([datetime]'2026-01-01T00:00:00', [System.DateTimeKind]::Utc)
$script:Assertions = 0
$script:FailureList = @()
$script:Cases = @()

function Get-TestIso {
    param([int]$Minutes)
    return $script:BaseUtc.AddMinutes($Minutes).ToString('o')
}

function Get-TestFileTime {
    param([int]$Minutes)
    return [int64]$script:BaseUtc.AddMinutes($Minutes).ToFileTimeUtc()
}

function New-TestHostIdentity {
    param([int]$HostPid = 9000, [int]$Minutes = -60)
    $created = Get-TestFileTime -Minutes $Minutes
    return [pscustomobject]@{
        Pid               = [int]$HostPid
        CreationFileTime  = [int64]$created
        CreationTimeOk    = $true
        StartTimeFileTime = [int64]$created
        QueryFileTime     = [int64]$created
        Source            = 'launch-handle+pid-query'
        Consistent        = $true
        Error             = ''
    }
}

function New-TestLevel {
    param([int]$ProcessId, [int]$ParentProcessId, [int]$Minutes, [bool]$CreationOk = $true)
    $created = [int64]0
    if ($CreationOk) { $created = Get-TestFileTime -Minutes $Minutes }
    return [pscustomobject]@{
        Pid              = [int]$ProcessId
        ParentPid        = [int]$ParentProcessId
        CreationFileTime = [int64]$created
        CreationTimeOk   = [bool]$CreationOk
    }
}

function New-TestChain {
    param([int]$ProcessId, [int]$Minutes, [int]$HostPid, [int]$HostMinutes)
    return @(
        (New-TestLevel -ProcessId $ProcessId -ParentProcessId $HostPid -Minutes $Minutes),
        (New-TestLevel -ProcessId $HostPid -ParentProcessId 0 -Minutes $HostMinutes)
    )
}

function New-TestRow {
    param(
        [int]$ProcessId,
        [int]$Minutes,
        [object[]]$Levels = @(),
        [bool]$AncestryOk = $false,
        [bool]$CreationOk = $true
    )
    return [pscustomobject]@{
        Pid              = [int]$ProcessId
        CreationFileTime = $(if ($CreationOk) { Get-TestFileTime -Minutes $Minutes } else { [int64]0 })
        CreationTimeOk   = [bool]$CreationOk
        AncestryOk       = [bool]$AncestryOk
        AncestryLevels   = @($Levels)
    }
}

function New-TestUnknownRow {
    param(
        [int]$ProcessId = 5000,
        [string]$SampleId = 's1',
        [int]$Minutes = 0,
        [bool]$EdgeOk = $true,
        [bool]$Complete = $false,
        [bool]$RowPresent = $true,
        [bool]$CreationTimeOk = $false
    )
    return [pscustomobject]@{
        pid              = [int]$ProcessId
        sampleId         = [string]$SampleId
        observedAtUtc    = [string](Get-TestIso -Minutes $Minutes)
        observedTicks    = [int64]$script:BaseUtc.AddMinutes($Minutes).Ticks
        edgeEnumOk       = [bool]$EdgeOk
        edgeEnumComplete = [bool]$Complete
        rowPresent       = [bool]$RowPresent
        creationTimeOk   = [bool]$CreationTimeOk
    }
}

function New-TestSample {
    param(
        [string]$SampleId,
        [int]$Minutes,
        [object[]]$Rows = @(),
        [bool]$Complete = $true,
        [bool]$EdgeOk = $true
    )
    return [pscustomobject]@{
        sampleId      = [string]$SampleId
        epoch         = 1
        observedAtUtc = [string](Get-TestIso -Minutes $Minutes)
        edge          = [pscustomobject]@{
            Ok       = [bool]$EdgeOk
            Complete = [bool]$Complete
            Items    = @($Rows)
        }
    }
}

function New-TestItem {
    param(
        [string]$Name,
        [int]$Minutes,
        [string]$Kind = 'temp',
        [string]$FullPath = '',
        [int64]$Length = 1,
        [string]$Modified = '',
        [string]$CreationText = ''
    )
    if ($CreationText -eq '') { $CreationText = Get-TestIso -Minutes $Minutes }
    if ($FullPath -eq '') { $FullPath = ('C:\Temp\' + $Name) }
    return [pscustomobject]@{
        Kind            = [string]$Kind
        Name            = [string]$Name
        FullPath        = [string]$FullPath
        Directory       = $false
        Length          = [int64]$Length
        CreationTimeUtc = [string]$CreationText
        Modified        = [string]$Modified
    }
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    $script:Assertions = $script:Assertions + 1
    if (-not $Condition) {
        $script:FailureList += [string]$Message
        return $false
    }
    return $true
}

function Assert-Equal {
    param($Expected, $Actual, [string]$Message)
    $script:Assertions = $script:Assertions + 1
    if ([string]$Expected -ne [string]$Actual) {
        $script:FailureList += ([string]$Message + ' (expected=' + [string]$Expected + ' actual=' + [string]$Actual + ')')
        return $false
    }
    return $true
}

function Invoke-TestCase {
    param([string]$Name, [scriptblock]$Body)
    $before = $script:FailureList.Count
    $errorText = ''
    try {
        $null = & $Body
    } catch {
        $errorText = $_.Exception.Message
        $script:FailureList += ([string]$Name + ' threw: ' + [string]$errorText)
    }
    $after = $script:FailureList.Count
    $script:Cases += [pscustomobject]@{
        name       = [string]$Name
        pass       = [bool]($after -eq $before)
        failures   = [int]($after - $before)
        error      = [string]$errorText
    }
}

function Get-TestClassification {
    param(
        $Item,
        [object[]]$Samples,
        [AllowNull()]$HostIdentity,
        [int]$HostPid = 9000,
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false,
        [AllowNull()]$Index = $null
    )
    $audit = [pscustomobject]@{
        ProcessSamples   = @($Samples)
        SelfReportedPids = @()
    }
    return Get-R1BTempResidualClass -Item $Item -Audit $audit -HostPid $HostPid -HostIdentity $HostIdentity -Epoch 1 -Index $Index -RootIdentityState $RootIdentityState -RootCreateTime $RootCreateTime -RootCreateTimeOk $RootCreateTimeOk
}

function New-TestAudit {
    param([object[]]$Items, [object[]]$Samples, [object[]]$TmpItems = @())
    $audit = New-R1BTempAudit -Phase 'offline-test'
    $audit.ResidualEpoch = 1
    $audit.ResidualIsolation = [pscustomobject]@{
        Temp = [pscustomobject]@{ Ok = $true; Items = @($Items) }
        Tmp  = [pscustomobject]@{ Ok = $true; Items = @($TmpItems) }
    }
    foreach ($sample in @($Samples)) { [void]$audit.ProcessSamples.Add($sample) }
    $audit.SelfReportedPids = @()
    return $audit
}

function Invoke-TestA1 {
    param(
        [object[]]$Items,
        [object[]]$Samples,
        $HostIdentity,
        [object[]]$TmpItems = @(),
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false
    )
    $audit = New-TestAudit -Items $Items -Samples $Samples -TmpItems $TmpItems
    $edge = [pscustomobject]@{
        Ok       = $true
        Complete = $true
        Error    = ''
        Items    = @($Items) + @($TmpItems)
    }
    return Invoke-R1BTempA1 -Audit $audit -HostIdentity $HostIdentity -HostPid 9000 `
        -HostState 'Gone' -HostStateOk $true -HostIdentityState 'Known' `
        -RootPid 0 -RootState 'Gone' -RootStateOk $true -RootIdentityState $RootIdentityState `
        -RootCreateTime $RootCreateTime -RootCreateTimeOk $RootCreateTimeOk `
        -EdgeResidual $edge -Epoch 1
}

$hostIdentity = New-TestHostIdentity -HostPid 9000 -Minutes -60

Invoke-TestCase -Name 'registry-same-sample-conflict' -Body {
    $item = New-TestItem -Name 'scoped_dir4242_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 4242 -Minutes -30 -Levels (New-TestChain -ProcessId 4242 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true),
            (New-TestRow -ProcessId 4242 -Minutes -25 -Levels (New-TestChain -ProcessId 4242 -Minutes -25 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'SAME_SAMPLE_IDENTITY_CONFLICT' $cls.ReasonCode 'same-sample reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'same-sample class'
}

Invoke-TestCase -Name 'registry-unknown-creation' -Body {
    $item = New-TestItem -Name 'scoped_dir5150_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 5150 -Minutes -30 -CreationOk $false)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'UNKNOWN_CREATION_RECORD' $cls.ReasonCode 'unknown-creation reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'unknown-creation class'
}

Invoke-TestCase -Name 'registry-unknown-not-dissolved-by-other-pid' -Body {
    $item = New-TestItem -Name 'scoped_dir5151_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 5151 -Minutes -30 -CreationOk $false),
            (New-TestRow -ProcessId 5152 -Minutes -30 -Levels (New-TestChain -ProcessId 5152 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'UNKNOWN_CREATION_RECORD' $cls.ReasonCode 'unknown survives other-pid proof'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'unknown class'
}

Invoke-TestCase -Name 'gate-host-unproven' -Body {
    $item = New-TestItem -Name 'scoped_dir9191_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 9191 -Minutes -30 -Levels (New-TestChain -ProcessId 9191 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $null
    Assert-Equal 'HOST_IDENTITY_UNPROVEN' $cls.ReasonCode 'host gate reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'host gate class'
}

Invoke-TestCase -Name 'gate-root-gap' -Body {
    $item = New-TestItem -Name 'scoped_dir9292_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 9292 -Minutes -30 -Levels (New-TestChain -ProcessId 9292 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity -RootIdentityState 'Known' -RootCreateTimeOk $false
    Assert-Equal 'ROOT_IDENTITY_GAP' $cls.ReasonCode 'root gap reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'root gap class'
}

Invoke-TestCase -Name 'gate-root-missing-does-not-trigger' -Body {
    $item = New-TestItem -Name 'scoped_dir9293_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 9293 -Minutes -30 -Levels (New-TestChain -ProcessId 9293 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity -RootIdentityState 'Missing'
    Assert-Equal 'ATTRIBUTED' $cls.ReasonCode 'root missing attribution'
    Assert-Equal 'ATTRIBUTED_UNVERIFIED_CREATOR' $cls.Class 'root missing class'
}

Invoke-TestCase -Name 'multiplicity-pid-reuse' -Body {
    $item = New-TestItem -Name 'scoped_dir3101_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3101 -Minutes -50 -Levels (New-TestChain -ProcessId 3101 -Minutes -50 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3101 -Minutes -40 -Levels (New-TestChain -ProcessId 3101 -Minutes -40 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'PID_REUSE_AMBIGUOUS' $cls.ReasonCode 'pid reuse reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'pid reuse class'
}

Invoke-TestCase -Name 'multiplicity-same-pid-competition' -Body {
    $item = New-TestItem -Name 'scoped_dir3102_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3102 -Minutes -30 -Levels (New-TestChain -ProcessId 3102 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 1 -Rows @(
            (New-TestRow -ProcessId 3102 -Minutes -30 -CreationOk $false)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'UNRESOLVED_COMPETING_INSTANCE' $cls.ReasonCode 'competition reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'competition class'
    Assert-Equal 'unknown_creation_competitor' $cls.PidReuseCheck 'competition source'
}

Invoke-TestCase -Name 'chain-unproven-item-relative-complete' -Body {
    $item = New-TestItem -Name 'scoped_dir3201_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3201 -Minutes -30 -Levels @((New-TestLevel -ProcessId 3201 -ParentProcessId 0 -Minutes -30)) -AncestryOk $false)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ANCESTRY_UNPROVEN' $cls.ReasonCode 'chain unproven reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'chain unproven class'
}

Invoke-TestCase -Name 'chain-never-complete' -Body {
    $item = New-TestItem -Name 'scoped_dir3202_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Complete $false -Rows @(
            (New-TestRow -ProcessId 3202 -Minutes -30 -Levels (New-TestChain -ProcessId 3202 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ANCESTRY_CHAIN_NEVER_COMPLETE' $cls.ReasonCode 'never complete reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'never complete class'
}

Invoke-TestCase -Name 'r4-pre-item-closure-does-not-dissolve' -Body {
    $item = New-TestItem -Name 'scoped_dir3203_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes -20 -Rows @(
            (New-TestRow -ProcessId 3203 -Minutes -30 -Levels (New-TestChain -ProcessId 3203 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3203 -Minutes -30 -Levels @((New-TestLevel -ProcessId 3203 -ParentProcessId 0 -Minutes -30)) -AncestryOk $false)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ANCESTRY_UNPROVEN' $cls.ReasonCode 'pre-item closure boundary'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'pre-item closure class'
}

Invoke-TestCase -Name 'r4-stale-complete-only' -Body {
    $item = New-TestItem -Name 'scoped_dir3204_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes -20 -Rows @(
            (New-TestRow -ProcessId 3204 -Minutes -30 -Levels (New-TestChain -ProcessId 3204 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 0 -Complete $false -Rows @(
            (New-TestRow -ProcessId 3204 -Minutes -30 -Levels (New-TestChain -ProcessId 3204 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'BLIND_AFTER_LAST_OBSERVATION' $cls.ReasonCode 'stale complete boundary'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'stale complete class'
}

Invoke-TestCase -Name 'd1-complete-after-item-dissolves' -Body {
    $item = New-TestItem -Name 'scoped_dir3205_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Complete $false -Rows @(
            (New-TestRow -ProcessId 3205 -Minutes -30 -Levels (New-TestChain -ProcessId 3205 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 1 -Rows @(
            (New-TestRow -ProcessId 3205 -Minutes -30 -Levels (New-TestChain -ProcessId 3205 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ATTRIBUTED' $cls.ReasonCode 'd1 dissolution reason'
    Assert-Equal 'ATTRIBUTED_UNVERIFIED_CREATOR' $cls.Class 'd1 dissolution class'
}

Invoke-TestCase -Name 'd4-mismatch-persists' -Body {
    $item = New-TestItem -Name 'scoped_dir3206_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3206 -Minutes -30 -Levels (New-TestChain -ProcessId 3206 -Minutes -30 -HostPid 9000 -HostMinutes -120) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 1 -Rows @(
            (New-TestRow -ProcessId 3206 -Minutes -30 -Levels (New-TestChain -ProcessId 3206 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'HOST_IDENTITY_MISMATCH' $cls.ReasonCode 'd4 mismatch reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'd4 mismatch class'
    Assert-Equal 's1' $cls.EvidenceSampleId 'd4 mismatch source sample'
}

Invoke-TestCase -Name 'guard-identity-time-unproven' -Body {
    $item = New-TestItem -Name 'scoped_dir3301_1000' -Minutes -10
    $inst = [pscustomobject]@{
        key              = '3301|0'
        pid              = 3301
        creationFileTime = [int64]0
        observations     = @()
    }
    $index = [pscustomobject]@{
        SameSampleConflicts = @()
        UnknownRecords      = @()
        Observations        = @()
        InstancesByPid      = @{ 3301 = @($inst) }
        HostIdentityOk      = $true
        HostIdentityError   = ''
    }
    $cls = Get-TestClassification -Item $item -Samples @() -HostIdentity $hostIdentity -Index $index
    Assert-Equal 'IDENTITY_TIME_UNPROVEN' $cls.ReasonCode 'guard reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'guard class'
}

Invoke-TestCase -Name 'structural-item-time-unproven' -Body {
    $item = New-TestItem -Name 'scoped_dir3302_1000' -Minutes -10 -CreationText 'not-a-time'
    $cls = Get-TestClassification -Item $item -Samples @() -HostIdentity $hostIdentity
    Assert-Equal 'ITEM_TIME_UNPROVEN' $cls.ReasonCode 'item time reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'item time class'
}

Invoke-TestCase -Name 'structural-all-created-after' -Body {
    $item = New-TestItem -Name 'scoped_dir3303_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3303 -Minutes -5 -Levels (New-TestChain -ProcessId 3303 -Minutes -5 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ALL_INSTANCES_CREATED_AFTER_ITEM' $cls.ReasonCode 'created-after reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'created-after class'
}

Invoke-TestCase -Name 'structural-no-instance' -Body {
    $item = New-TestItem -Name 'scoped_dir3304_1000' -Minutes -10
    $cls = Get-TestClassification -Item $item -Samples @() -HostIdentity $hostIdentity
    Assert-Equal 'NO_INSTANCE' $cls.ReasonCode 'no instance reason'
    Assert-Equal 'IDENTITY_UNAVAILABLE' $cls.Class 'no instance class'
}

Invoke-TestCase -Name 'structural-no-clue' -Body {
    $item = New-TestItem -Name 'leftover.tmp' -Minutes -10
    $cls = Get-TestClassification -Item $item -Samples @() -HostIdentity $hostIdentity
    Assert-Equal 'NO_CLUE' $cls.ReasonCode 'no clue reason'
    Assert-Equal 'UNATTRIBUTED' $cls.Class 'no clue class'
}

Invoke-TestCase -Name 'structural-attributed' -Body {
    $item = New-TestItem -Name 'scoped_dir3305_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 3305 -Minutes -30 -Levels (New-TestChain -ProcessId 3305 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ATTRIBUTED' $cls.ReasonCode 'attributed reason'
    Assert-Equal 'ATTRIBUTED_UNVERIFIED_CREATOR' $cls.Class 'attributed class'
    Assert-Equal '3305|134116974000000000' ([string]$cls.IdentityKey) 'attributed identity key'
}

Invoke-TestCase -Name 't110-zero-residual-clean' -Body {
    $a1 = Invoke-TestA1 -Items @() -Samples @() -HostIdentity $hostIdentity -RootIdentityState 'NotCreated'
    Assert-Equal 0 @($a1.classification).Count 't110 classification count'
    Assert-Equal 'CLEAN' ([string]$a1.rawVerdict) 't110 raw'
    Assert-Equal 'CLEAN' ([string]$a1.effectiveBaseVerdict) 't110 effective'
    Assert-Equal 'CLEAN' ([string]$a1.finalVerdict) 't110 final'
}

Invoke-TestCase -Name 't111-single-residual-inconclusive' -Body {
    $item = New-TestItem -Name 'scoped_dir999_1' -Minutes -10 -FullPath 'x'
    $audit = New-TestAudit -Items @($item) -Samples @()
    $edge = [pscustomobject]@{ Ok = $true; Complete = $true; Error = ''; Items = @() }
    $a1 = Invoke-R1BTempA1 -Audit $audit -HostIdentity $hostIdentity -HostPid 9000 `
        -HostState 'Gone' -HostStateOk $true -HostIdentityState 'Known' `
        -RootPid 0 -RootState 'Gone' -RootStateOk $true -RootIdentityState 'NotCreated' `
        -RootCreateTime 0 -RootCreateTimeOk $false -EdgeResidual $edge -Epoch 1
    Assert-Equal 1 @($a1.classification).Count 't111 classification count'
    Assert-Equal 'IDENTITY_UNAVAILABLE' ([string]$a1.classification[0].class) 't111 class'
    Assert-Equal 'INCONCLUSIVE' ([string]$a1.rawVerdict) 't111 raw'
    Assert-Equal 'INCONCLUSIVE' ([string]$a1.effectiveBaseVerdict) 't111 effective'
    Assert-Equal 'INCONCLUSIVE' ([string]$a1.finalVerdict) 't111 final'
}

Invoke-TestCase -Name 't112-classification-implies-not-clean' -Body {
    $zero = Invoke-TestA1 -Items @() -Samples @() -HostIdentity $hostIdentity -RootIdentityState 'NotCreated'
    $item = New-TestItem -Name 'scoped_dir998_1' -Minutes -10 -FullPath 'x'
    $audit = New-TestAudit -Items @($item) -Samples @()
    $edge = [pscustomobject]@{ Ok = $true; Complete = $true; Error = ''; Items = @() }
    $one = Invoke-R1BTempA1 -Audit $audit -HostIdentity $hostIdentity -HostPid 9000 `
        -HostState 'Gone' -HostStateOk $true -HostIdentityState 'Known' `
        -RootPid 0 -RootState 'Gone' -RootStateOk $true -RootIdentityState 'NotCreated' `
        -RootCreateTime 0 -RootCreateTimeOk $false -EdgeResidual $edge -Epoch 1
    Assert-True (($zero.rawVerdict -eq 'CLEAN') -and (@($zero.classification).Count -eq 0)) 't112 zero residual clean'
    Assert-True (($one.rawVerdict -ne 'CLEAN') -and (@($one.classification).Count -gt 0)) 't112 classification not clean'
    Assert-True (-not (($one.rawVerdict -eq 'CLEAN') -and (@($one.classification).Count -gt 0))) 't112 no clean with classification'
}

Invoke-TestCase -Name 'v3c1-unknown-duplicate-single-group' -Body {
    $item = New-TestItem -Name 'scoped_dir5001_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's3' -Minutes 2 -Rows @((New-TestRow -ProcessId 5001 -Minutes 0 -CreationOk $false))),
        (New-TestSample -SampleId 's2' -Minutes 1 -Rows @((New-TestRow -ProcessId 5001 -Minutes 0 -CreationOk $false))),
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @((New-TestRow -ProcessId 5001 -Minutes 0 -CreationOk $false)))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'UNKNOWN_CREATION_RECORD' $cls.ReasonCode 'duplicate unknown reason'
    Assert-Equal 3 @($cls.UnknownCompetitors).Count 'duplicate unknown evidence rows'
    Assert-Equal 's1' ([string]$cls.EvidenceSampleId) 'duplicate unknown representative'
    $index = Build-R1BProcessIdentityIndex -Samples $samples -HostPid 9000 -HostIdentity $hostIdentity
    $view = Get-R1BTempUnknownView -Item $item -PidClue 5001 -Rows @($index.UnknownRecords)
    Assert-True ([bool]$view.HasRows) 'duplicate unknown view has rows'
    Assert-Equal 3 @($view.Rows).Count 'duplicate unknown view row count'
    Assert-Equal 's1' ([string]$view.Representative.sampleId) 'duplicate unknown view representative'
}

Invoke-TestCase -Name 'v3c1-two-items-same-pid-keys-differ' -Body {
    $itemA = New-TestItem -Name 'scoped_dir5002_1000' -Minutes -10 -FullPath 'C:\Temp\a\scoped_dir5002_1000'
    $itemB = New-TestItem -Name 'scoped_dir5002_1000' -Minutes -10 -FullPath 'C:\Temp\b\scoped_dir5002_1000'
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @((New-TestRow -ProcessId 5002 -Minutes 0 -CreationOk $false)))
    )
    $index = Build-R1BProcessIdentityIndex -Samples $samples -HostPid 9000 -HostIdentity $hostIdentity
    $viewA = Get-R1BTempUnknownView -Item $itemA -PidClue 5002 -Rows @($index.UnknownRecords)
    $viewB = Get-R1BTempUnknownView -Item $itemB -PidClue 5002 -Rows @($index.UnknownRecords)
    Assert-True ([string]$viewA.Key -ne [string]$viewB.Key) 'item key separates groups'
    Assert-Equal 1 @($viewA.Rows).Count 'group A rows'
    Assert-Equal 1 @($viewB.Rows).Count 'group B rows'
    $a1 = Invoke-TestA1 -Items @($itemA, $itemB) -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 2 @($a1.classification | Where-Object { [string]$_.reasonCode -eq 'UNKNOWN_CREATION_RECORD' }).Count 'two items two unknown reasons'
}

Invoke-TestCase -Name 'v3c1-special-path-keys' -Body {
    $itemA = New-TestItem -Name 'scoped_dir5003_1000' -Minutes -10 -FullPath 'C:\Temp\a|b\scoped_dir5003_1000'
    $itemB = New-TestItem -Name 'scoped_dir5003_1000' -Minutes -10 -FullPath 'C:\Temp\a\scoped_dir5003_1000'
    $itemC = New-TestItem -Name 'scoped_dir5003_1000' -Minutes -10 -FullPath 'C:\Temp\q"x\scoped_dir5003_1000'
    $viewA = Get-R1BTempUnknownView -Item $itemA -PidClue 5003 -Rows @()
    $viewB = Get-R1BTempUnknownView -Item $itemB -PidClue 5003 -Rows @()
    $viewC = Get-R1BTempUnknownView -Item $itemC -PidClue 5003 -Rows @()
    Assert-True ([string]$viewA.Key -ne [string]$viewB.Key) 'pipe path key differs'
    Assert-True ([string]$viewB.Key -ne [string]$viewC.Key) 'quote path key differs'
    Assert-True ([string]$viewA.Key -ne [string]$viewC.Key) 'pipe and quote keys differ'
}

Invoke-TestCase -Name 'v3c1-representative-total-order' -Body {
    $rowA = New-TestUnknownRow -SampleId 'b' -Minutes 2
    $rowB = New-TestUnknownRow -SampleId 'a' -Minutes 0
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal 'a' ([string]$rep.sampleId) 'representative sampleId ordinal'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 5
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 4
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal ([int64]$rowB.observedTicks) ([int64]$rep.observedTicks) 'representative ticks numeric'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0
    $rowA.observedAtUtc = 'b'
    $rowB.observedAtUtc = 'a'
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal 'a' ([string]$rep.observedAtUtc) 'representative observedAt ordinal'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0 -EdgeOk $true
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0 -EdgeOk $false
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal $false ([bool]$rep.edgeEnumOk) 'representative edgeEnumOk false first'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0 -Complete $true
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0 -Complete $false
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal $false ([bool]$rep.edgeEnumComplete) 'representative edgeEnumComplete false first'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0 -RowPresent $true
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0 -RowPresent $false
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal $false ([bool]$rep.rowPresent) 'representative rowPresent false first'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0 -CreationTimeOk $true
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0 -CreationTimeOk $false
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal $false ([bool]$rep.creationTimeOk) 'representative creationTimeOk false first'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0 -ProcessId 2
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0 -ProcessId 1
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-Equal 1 ([int]$rep.pid) 'representative pid numeric'

    $rowA = New-TestUnknownRow -SampleId 's1' -Minutes 0
    $rowB = New-TestUnknownRow -SampleId 's1' -Minutes 0
    $rep = Select-R1BTempRepresentative -Rows @($rowA, $rowB)
    Assert-True ([object]::ReferenceEquals($rep, $rowA) -or [object]::ReferenceEquals($rep, $rowB)) 'representative is original reference'
}

Invoke-TestCase -Name 'v3c1-r8-unknown-row-count-not-competitors' -Body {
    $item = New-TestItem -Name 'scoped_dir5005_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's0' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 5005 -Minutes -30 -Levels (New-TestChain -ProcessId 5005 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's1' -Minutes 1 -Rows @((New-TestRow -ProcessId 5005 -Minutes 0 -CreationOk $false))),
        (New-TestSample -SampleId 's2' -Minutes 2 -Rows @((New-TestRow -ProcessId 5005 -Minutes 0 -CreationOk $false))),
        (New-TestSample -SampleId 's3' -Minutes 3 -Rows @((New-TestRow -ProcessId 5005 -Minutes 0 -CreationOk $false)))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'UNRESOLVED_COMPETING_INSTANCE' $cls.ReasonCode 'r8 with three unknown rows'
    Assert-Equal 'unknown_creation_competitor' ([string]$cls.PidReuseCheck) 'r8 competition source'
    Assert-Equal 3 @($cls.UnknownCompetitors).Count 'r8 keeps all unknown rows'
}

Invoke-TestCase -Name 'v3c1-pid-reuse-before-unknown-competition' -Body {
    $item = New-TestItem -Name 'scoped_dir5006_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 5006 -Minutes -50 -Levels (New-TestChain -ProcessId 5006 -Minutes -50 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 5006 -Minutes -40 -Levels (New-TestChain -ProcessId 5006 -Minutes -40 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's3' -Minutes 1 -Rows @((New-TestRow -ProcessId 5006 -Minutes 0 -CreationOk $false)))
    )
    $cls = Get-TestClassification -Item $item -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'PID_REUSE_AMBIGUOUS' $cls.ReasonCode 'pid reuse precedes unknown competition'
    Assert-Equal 1 @($cls.UnknownCompetitors).Count 'pid reuse keeps unknown evidence'
}

Invoke-TestCase -Name 'v3c1-item-key-type-stability' -Body {
    $itemA = New-TestItem -Name 'scoped_dir5007_1000' -Minutes -10 -Length 7
    $itemB = New-TestItem -Name 'scoped_dir5007_1000' -Minutes -10 -Length 7
    $keyA = Get-R1BTempItemIdentityKey -Item $itemA
    $keyB = Get-R1BTempItemIdentityKey -Item $itemB
    Assert-Equal ([string]$keyA) ([string]$keyB) 'item key stable'
    Assert-True ($keyA -match '"ticks":\d+') 'ticks is numeric json'
    Assert-True (-not ($keyA -match '"ticks":"')) 'ticks is not string json'
    Assert-True ($keyA -match '"kindOrdinal":\d+') 'kindOrdinal is numeric json'
}

Invoke-TestCase -Name 'v3c1-a1-identity-summary-keeps-rows' -Body {
    $item = New-TestItem -Name 'scoped_dir5008_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @((New-TestRow -ProcessId 5008 -Minutes 0 -CreationOk $false))),
        (New-TestSample -SampleId 's2' -Minutes 1 -Rows @((New-TestRow -ProcessId 5008 -Minutes 0 -CreationOk $false)))
    )
    $a1 = Invoke-TestA1 -Items @($item) -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'UNKNOWN_CREATION_RECORD' ([string]$a1.classification[0].reasonCode) 'a1 unknown reason'
    Assert-Equal 2 @($a1.classification[0].unknownCompetitors).Count 'a1 classification unknown rows'
    Assert-Equal 2 @($a1.identitySummary.unknownCreationRecords).Count 'a1 identity summary unknown rows'
}

Invoke-TestCase -Name 'a1-sort-ordinal-and-kind' -Body {
    $items = @(
        (New-TestItem -Name 'scoped_dir4001_1000' -Minutes -10 -Kind 'temp' -FullPath 'C:\Temp\z\scoped_dir4001_1000'),
        (New-TestItem -Name 'scoped_dir4003_1000' -Minutes -10 -Kind 'temp' -FullPath 'C:\Temp\a\scoped_dir4003_1000')
    )
    $tmpItems = @(
        (New-TestItem -Name 'scoped_dir4002_1000' -Minutes -10 -Kind 'tmp' -FullPath 'C:\Temp\b\scoped_dir4002_1000')
    )
    $a1 = Invoke-TestA1 -Items $items -TmpItems $tmpItems -Samples @() -HostIdentity $hostIdentity
    Assert-Equal 3 @($a1.classification).Count 'sorted classification count'
    Assert-Equal 'temp' ([string]$a1.classification[0].kind) 'kind ordinal first'
    Assert-Equal 'C:\Temp\a\scoped_dir4003_1000' ([string]$a1.classification[0].fullPath) 'ordinal path first'
    Assert-Equal 'C:\Temp\z\scoped_dir4001_1000' ([string]$a1.classification[1].fullPath) 'ordinal path second'
    Assert-Equal 'tmp' ([string]$a1.classification[2].kind) 'kind ordinal last'
}

Invoke-TestCase -Name 'a1-dedup-representative-and-variants' -Body {
    $items = @(
        (New-TestItem -Name 'scoped_dir4004_1000' -Minutes -10 -Length 2 -Modified 'b'),
        (New-TestItem -Name 'scoped_dir4004_1000' -Minutes -10 -Length 1 -Modified 'a'),
        (New-TestItem -Name 'scoped_dir4004_1000' -Minutes -10 -Length 3 -Modified 'c')
    )
    $a1 = Invoke-TestA1 -Items $items -Samples @() -HostIdentity $hostIdentity
    Assert-Equal 1 @($a1.classification).Count 'dedup classification count'
    Assert-Equal 1 ([int64]$a1.classification[0].length) 'dedup representative length'
    $detail = [string]$a1.classification[0].detail
    Assert-True ($detail -match 'duplicateItemVariants=3') 'dedup variant count in detail'
    Assert-True ($detail -match '"length":1') 'dedup variants contain length 1'
    Assert-True ($detail -match '"length":2') 'dedup variants contain length 2'
    Assert-True ($detail -match '"length":3') 'dedup variants contain length 3'
}

Invoke-TestCase -Name 'a1-raw-effective-never-complete' -Body {
    $item = New-TestItem -Name 'scoped_dir4101_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Complete $false -Rows @(
            (New-TestRow -ProcessId 4101 -Minutes -30 -Levels (New-TestChain -ProcessId 4101 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $a1 = Invoke-TestA1 -Items @($item) -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'ANCESTRY_CHAIN_NEVER_COMPLETE' ([string]$a1.classification[0].reasonCode) 'a1 never-complete reason'
    Assert-Equal 'INCONCLUSIVE' ([string]$a1.rawVerdict) 'a1 never-complete raw'
    Assert-Equal ([string]$a1.rawVerdict) ([string]$a1.effectiveBaseVerdict) 'a1 never-complete effective parity'
    Assert-Equal ([string]$a1.finalVerdict) ([string]$a1.effectiveBaseVerdict) 'a1 never-complete final parity'
}

Invoke-TestCase -Name 'a1-raw-effective-root-gap' -Body {
    $item = New-TestItem -Name 'scoped_dir4102_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 4102 -Minutes -30 -Levels (New-TestChain -ProcessId 4102 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $a1 = Invoke-TestA1 -Items @($item) -Samples $samples -HostIdentity $hostIdentity -RootIdentityState 'Known' -RootCreateTimeOk $false
    Assert-Equal 'ROOT_IDENTITY_GAP' ([string]$a1.classification[0].reasonCode) 'a1 root reason'
    Assert-Equal 'FAIL' ([string]$a1.rawVerdict) 'a1 root raw'
    Assert-Equal ([string]$a1.rawVerdict) ([string]$a1.effectiveBaseVerdict) 'a1 root effective parity'
}

Invoke-TestCase -Name 'a1-raw-effective-host-mismatch' -Body {
    $item = New-TestItem -Name 'scoped_dir4103_1000' -Minutes -10
    $samples = @(
        (New-TestSample -SampleId 's1' -Minutes 0 -Rows @(
            (New-TestRow -ProcessId 4103 -Minutes -30 -Levels (New-TestChain -ProcessId 4103 -Minutes -30 -HostPid 9000 -HostMinutes -120) -AncestryOk $true)
        )),
        (New-TestSample -SampleId 's2' -Minutes 1 -Rows @(
            (New-TestRow -ProcessId 4103 -Minutes -30 -Levels (New-TestChain -ProcessId 4103 -Minutes -30 -HostPid 9000 -HostMinutes -60) -AncestryOk $true)
        ))
    )
    $a1 = Invoke-TestA1 -Items @($item) -Samples $samples -HostIdentity $hostIdentity
    Assert-Equal 'HOST_IDENTITY_MISMATCH' ([string]$a1.classification[0].reasonCode) 'a1 mismatch reason'
    Assert-Equal 'INCONCLUSIVE' ([string]$a1.rawVerdict) 'a1 mismatch raw'
    Assert-Equal ([string]$a1.rawVerdict) ([string]$a1.effectiveBaseVerdict) 'a1 mismatch effective parity'
}

Invoke-TestCase -Name 'a1-raw-effective-clean-empty' -Body {
    $a1 = Invoke-TestA1 -Items @() -Samples @() -HostIdentity $hostIdentity -RootIdentityState 'Known' -RootCreateTime (Get-TestFileTime -Minutes -120) -RootCreateTimeOk $true
    Assert-Equal 0 @($a1.classification).Count 'a1 clean classification count'
    Assert-Equal 'CLEAN' ([string]$a1.rawVerdict) 'a1 clean raw'
    Assert-Equal 'CLEAN' ([string]$a1.effectiveBaseVerdict) 'a1 clean effective'
    Assert-Equal 'CLEAN' ([string]$a1.finalVerdict) 'a1 clean final'
}

$failCount = $script:FailureList.Count
$passCount = @($script:Cases | Where-Object { $_.pass }).Count

if ($OutDir -eq '') {
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    $OutDir = Join-Path $env:TEMP ('deveco\a1-p1-reason-tests-' + $stamp)
}
if (-not (Test-Path -LiteralPath $OutDir -PathType Container)) {
    [void](New-Item -ItemType Directory -Path $OutDir -Force)
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
$summary = [pscustomobject]@{
    generatedAtUtc   = (Get-Date).ToUniversalTime().ToString('o')
    testFile         = [string]$PSCommandPath
    testFileSha256   = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash
    classifierFile   = (Join-Path $r1bRoot 'lib\R1B.TempAudit.ps1')
    classifierSha256 = (Get-FileHash -LiteralPath (Join-Path $r1bRoot 'lib\R1B.TempAudit.ps1') -Algorithm SHA256).Hash
    caseCount        = [int]$script:Cases.Count
    passCount        = [int]$passCount
    failCount        = [int]($script:Cases.Count - $passCount)
    assertionCount   = [int]$script:Assertions
    assertionFailureCount = [int]$script:FailureList.Count
    failures         = @($script:FailureList)
    cases            = @($script:Cases)
}
[System.IO.File]::WriteAllText((Join-Path $OutDir 'results.json'), (ConvertTo-Json -InputObject $summary -Depth 8), $utf8)
Write-Output ('cases=' + $summary.caseCount + ' pass=' + $summary.passCount + ' fail=' + $summary.failCount + ' assertions=' + $summary.assertionCount + ' assertionFailures=' + $summary.assertionFailureCount)
foreach ($failure in $script:FailureList) { Write-Output ('FAIL ' + $failure) }
Write-Output ('out=' + $OutDir)
if ($summary.failCount -gt 0) { exit 2 }
exit 0
