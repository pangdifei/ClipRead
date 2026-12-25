param(
    [string]$OutDir = '',
    [switch]$FailOnMismatch
)

$ErrorActionPreference = 'Stop'

$r1bRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $r1bRoot 'lib\R1B.Interop.ps1')
. (Join-Path $r1bRoot 'lib\R1B.Env.ps1')
. (Join-Path $r1bRoot 'lib\R1B.Evidence.ps1')
. (Join-Path $r1bRoot 'lib\R1B.TempAudit.ps1')

$script:BaseUtc = [datetime]::SpecifyKind([datetime]'2026-01-01T00:00:00', [System.DateTimeKind]::Utc)
$script:TargetReasons = @(
    'SAME_SAMPLE_IDENTITY_CONFLICT',
    'UNKNOWN_CREATION_RECORD',
    'IDENTITY_TIME_UNPROVEN',
    'HOST_IDENTITY_MISMATCH',
    'ANCESTRY_UNPROVEN',
    'ANCESTRY_CHAIN_NEVER_COMPLETE',
    'HOST_IDENTITY_UNPROVEN',
    'ROOT_IDENTITY_GAP'
)

function Get-FixtureIso {
    param([int]$Minutes)
    return $script:BaseUtc.AddMinutes($Minutes).ToString('o')
}

function Get-FixtureFileTime {
    param([int]$Minutes)
    return [int64]$script:BaseUtc.AddMinutes($Minutes).ToFileTimeUtc()
}

function New-HostIdentity {
    param(
        [int]$HostPid = 9000,
        [int]$Minutes = -60
    )
    $created = Get-FixtureFileTime -Minutes $Minutes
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

function New-Level {
    param(
        [int]$ProcessId,
        [int]$ParentPid,
        [int]$Minutes,
        [bool]$CreationOk = $true
    )
    $created = [int64]0
    if ($CreationOk) { $created = Get-FixtureFileTime -Minutes $Minutes }
    return [pscustomobject]@{
        Pid              = [int]$ProcessId
        ParentPid        = [int]$ParentPid
        CreationFileTime = [int64]$created
        CreationTimeOk   = [bool]$CreationOk
    }
}

function New-ChainLevels {
    param(
        [int]$ProcessId,
        [int]$Minutes,
        [int]$HostPid,
        [int]$HostMinutes
    )
    return @(
        (New-Level -ProcessId $ProcessId -ParentPid $HostPid -Minutes $Minutes),
        (New-Level -ProcessId $HostPid -ParentPid 0 -Minutes $HostMinutes)
    )
}

function New-Row {
    param(
        [int]$ProcessId,
        [int]$Minutes,
        [object[]]$Levels = @(),
        [bool]$AncestryOk = $false,
        [bool]$CreationOk = $true
    )
    return [pscustomobject]@{
        Pid              = [int]$ProcessId
        CreationFileTime = $(if ($CreationOk) { Get-FixtureFileTime -Minutes $Minutes } else { [int64]0 })
        CreationTimeOk   = [bool]$CreationOk
        AncestryOk       = [bool]$AncestryOk
        AncestryLevels   = @($Levels)
    }
}

function New-Sample {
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
        observedAtUtc = [string](Get-FixtureIso -Minutes $Minutes)
        edge          = [pscustomobject]@{
            Ok       = [bool]$EdgeOk
            Complete = [bool]$Complete
            Items    = @($Rows)
        }
    }
}

function New-FixtureItem {
    param(
        [string]$Name,
        [int]$Minutes,
        [string]$CreationText = ''
    )
    if ($CreationText -eq '') { $CreationText = Get-FixtureIso -Minutes $Minutes }
    return [pscustomobject]@{
        Kind            = 'temp'
        Name            = [string]$Name
        FullPath        = ('C:\Temp\' + [string]$Name)
        Directory       = $false
        Length          = [int64]1
        CreationTimeUtc = [string]$CreationText
        Modified        = ''
    }
}

function New-Case {
    param(
        $CaseId,
        [string]$Group,
        [string]$DesignLabel,
        [string]$Expected,
        $Item,
        [object[]]$Samples,
        [int]$HostPid,
        $HostIdentity,
        [string]$RootIdentityState = 'Missing',
        [long]$RootCreateTime = 0,
        [bool]$RootCreateTimeOk = $false,
        [string]$Note = ''
    )
    return [pscustomobject]@{
        caseId       = [string]$CaseId
        group        = [string]$Group
        designLabel  = [string]$DesignLabel
        expected     = [string]$Expected
        item         = $Item
        samples      = @($Samples)
        hostPid      = [int]$HostPid
        hostIdentity = $HostIdentity
        rootIdentityState = [string]$RootIdentityState
        rootCreateTime    = [int64]$RootCreateTime
        rootCreateTimeOk  = [bool]$RootCreateTimeOk
        note         = [string]$Note
    }
}

$script:HostPid = 9000
$script:HostMinutes = -60
$cases = @()

$fixtureHost = New-HostIdentity -HostPid $script:HostPid -Minutes $script:HostMinutes

$cases += New-Case -CaseId 'POS-01' -Group 'positive' -DesignLabel 'SAME_SAMPLE_CONFLICT' `
    -Expected 'SAME_SAMPLE_IDENTITY_CONFLICT' `
    -Item (New-FixtureItem -Name 'scoped_dir4242_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'pos01-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 4242 -Minutes -30 -Levels (New-ChainLevels -ProcessId 4242 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true),
            (New-Row -ProcessId 4242 -Minutes -25 -Levels (New-ChainLevels -ProcessId 4242 -Minutes -25 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'one observation carries two identities for the same pid'

$cases += New-Case -CaseId 'POS-02' -Group 'positive' -DesignLabel 'UNKNOWN_CREATION_RECORD' `
    -Expected 'UNKNOWN_CREATION_RECORD' `
    -Item (New-FixtureItem -Name 'scoped_dir5150_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'pos02-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 5150 -Minutes -30 -CreationOk $false)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'design label UNKNOWN_CREATION_RECORD; frozen code is distinct'

$mismatchSamples = @(
    (New-Sample -SampleId 'pos03-s1' -Minutes 0 -Rows @(
        (New-Row -ProcessId 6161 -Minutes -30 -Levels (New-ChainLevels -ProcessId 6161 -Minutes -30 -HostPid $script:HostPid -HostMinutes -120) -AncestryOk $true)
    ))
)
$cases += New-Case -CaseId 'POS-03' -Group 'positive' -DesignLabel 'HOST_INSTANCE_MISMATCH' `
    -Expected 'HOST_IDENTITY_MISMATCH' `
    -Item (New-FixtureItem -Name 'scoped_dir6161_1000' -Minutes -10) `
    -Samples $mismatchSamples -HostPid $script:HostPid `
    -HostIdentity (New-HostIdentity -HostPid $script:HostPid -Minutes -60) `
    -Note 'chain is internally consistent to pid 9000 at -120 min; independent host baseline says -60 min'

$cases += New-Case -CaseId 'POS-03C' -Group 'negative' -DesignLabel 'HOST_INSTANCE_MISMATCH' `
    -Expected 'ATTRIBUTED' `
    -Item (New-FixtureItem -Name 'scoped_dir6161_1000' -Minutes -10) `
    -Samples $mismatchSamples -HostPid $script:HostPid `
    -HostIdentity (New-HostIdentity -HostPid $script:HostPid -Minutes -120) `
    -Note 'control: only the independent host baseline changes; expected attribution'

$cases += New-Case -CaseId 'POS-04' -Group 'positive' -DesignLabel 'CHAIN_UNPROVEN' `
    -Expected 'ANCESTRY_UNPROVEN' `
    -Item (New-FixtureItem -Name 'scoped_dir7171_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'pos04-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 7171 -Minutes -30 -Levels @((New-Level -ProcessId 7171 -ParentPid 0 -Minutes -30)) -AncestryOk $false)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'alive after item, complete observation, chain stops at the instance'

$cases += New-Case -CaseId 'POS-05' -Group 'positive' -DesignLabel 'NEVER_COMPLETE' `
    -Expected 'ANCESTRY_CHAIN_NEVER_COMPLETE' `
    -Item (New-FixtureItem -Name 'scoped_dir8181_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'pos05-s1' -Minutes 0 -Complete $false -Rows @(
            (New-Row -ProcessId 8181 -Minutes -30 -Levels (New-ChainLevels -ProcessId 8181 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'no complete observation exists at or after the item'

$cases += New-Case -CaseId 'POS-06' -Group 'positive' -DesignLabel 'HOST_IDENTITY_GAP' `
    -Expected 'HOST_IDENTITY_UNPROVEN' `
    -Item (New-FixtureItem -Name 'scoped_dir9191_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'pos06-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 9191 -Minutes -30 -Levels (New-ChainLevels -ProcessId 9191 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $null `
    -Note 'chain itself is complete; only the host identity is untrusted'

$cases += New-Case -CaseId 'POS-07' -Group 'positive' -DesignLabel 'ROOT_IDENTITY_GAP' `
    -Expected 'ROOT_IDENTITY_GAP' `
    -Item (New-FixtureItem -Name 'scoped_dir9292_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'pos07-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 9292 -Minutes -30 -Levels (New-ChainLevels -ProcessId 9292 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -RootIdentityState 'Known' -RootCreateTime 0 -RootCreateTimeOk $false `
    -Note 'root identity Known but creation time unproven; root inputs supplied by fixture'

$cases += New-Case -CaseId 'NEG-01' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'NO_INSTANCE' `
    -Item (New-FixtureItem -Name 'scoped_dir1001_1000' -Minutes -10) `
    -Samples @() -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'empty sample set'

$cases += New-Case -CaseId 'NEG-02' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'NO_INSTANCE' `
    -Item (New-FixtureItem -Name 'scoped_dir1002_1000' -Minutes -10) `
    -Samples @((New-Sample -SampleId 'neg02-s1' -Minutes 0 -Rows @())) `
    -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'T37 shape: complete edges enumeration with zero rows'

$cases += New-Case -CaseId 'NEG-03' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'ATTRIBUTED' `
    -Item (New-FixtureItem -Name 'scoped_dir1003_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'neg03-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1003 -Minutes -30 -Levels (New-ChainLevels -ProcessId 1003 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'clean single chain'

$cases += New-Case -CaseId 'NEG-04' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'HOST_IDENTITY_UNPROVEN' `
    -Item (New-FixtureItem -Name 'scoped_dir1004_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'neg04-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1004 -Minutes -30 -Levels (New-ChainLevels -ProcessId 1004 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $null `
    -Note 'host identity missing must not be reported as mismatch or ancestry failure'

$cases += New-Case -CaseId 'NEG-05' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'ATTRIBUTED' `
    -Item (New-FixtureItem -Name 'scoped_dir1005_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'neg05-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1005 -Minutes -30 -Levels (New-ChainLevels -ProcessId 1005 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'root identity Missing must not trigger ROOT_IDENTITY_GAP'

$cases += New-Case -CaseId 'NEG-06' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'NO_CLUE' `
    -Item (New-FixtureItem -Name 'leftover.tmp' -Minutes -10) `
    -Samples @((New-Sample -SampleId 'neg06-s1' -Minutes 0 -Rows @())) `
    -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'no pid clue in the entry name'

$cases += New-Case -CaseId 'NEG-07' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'ITEM_TIME_UNPROVEN' `
    -Item (New-FixtureItem -Name 'scoped_dir1007_1000' -Minutes -10 -CreationText 'not-a-time') `
    -Samples @(
        (New-Sample -SampleId 'neg07-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1007 -Minutes -30 -Levels (New-ChainLevels -ProcessId 1007 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'item creation time is unparsable'

$cases += New-Case -CaseId 'NEG-08' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'ALL_INSTANCES_CREATED_AFTER_ITEM' `
    -Item (New-FixtureItem -Name 'scoped_dir1008_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'neg08-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1008 -Minutes -5 -Levels (New-ChainLevels -ProcessId 1008 -Minutes -5 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'the only instance is younger than the entry'

$cases += New-Case -CaseId 'NEG-09' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'PID_REUSE_AMBIGUOUS' `
    -Item (New-FixtureItem -Name 'scoped_dir1009_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'neg09-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1009 -Minutes -50 -Levels (New-ChainLevels -ProcessId 1009 -Minutes -50 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        )),
        (New-Sample -SampleId 'neg09-s2' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1009 -Minutes -40 -Levels (New-ChainLevels -ProcessId 1009 -Minutes -40 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'two proven instances share the pid'

$cases += New-Case -CaseId 'NEG-10' -Group 'negative' -DesignLabel 'NONE' `
    -Expected 'UNRESOLVED_COMPETING_INSTANCE' `
    -Item (New-FixtureItem -Name 'scoped_dir1010_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'neg10-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 1010 -Minutes -50 -Levels (New-ChainLevels -ProcessId 1010 -Minutes -50 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        )),
        (New-Sample -SampleId 'neg10-s2' -Minutes -20 -Rows @(
            (New-Row -ProcessId 1010 -Minutes -45 -Levels (New-ChainLevels -ProcessId 1010 -Minutes -45 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'one proven instance plus one unresolved competing instance'

$cases += New-Case -CaseId 'CMB-01' -Group 'combination' -DesignLabel 'D1_DISSOLUTION' `
    -Expected 'ATTRIBUTED' `
    -Item (New-FixtureItem -Name 'scoped_dir2021_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb01-s1' -Minutes -5 -Complete $false -Rows @(
            (New-Row -ProcessId 2021 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2021 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        )),
        (New-Sample -SampleId 'cmb01-s2' -Minutes 0 -Rows @(
            (New-Row -ProcessId 2021 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2021 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'incomplete observation first, then complete chain plus host'

$cases += New-Case -CaseId 'CMB-02' -Group 'combination' -DesignLabel 'D4_MISMATCH_PERSISTS' `
    -Expected 'HOST_IDENTITY_MISMATCH' `
    -Item (New-FixtureItem -Name 'scoped_dir2022_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb02-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 2022 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2022 -Minutes -30 -HostPid $script:HostPid -HostMinutes -120) -AncestryOk $true)
        )),
        (New-Sample -SampleId 'cmb02-s2' -Minutes 1 -Rows @(
            (New-Row -ProcessId 2022 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2022 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'a successful observation coexists with a mismatch observation'

$cases += New-Case -CaseId 'CMB-03' -Group 'combination' -DesignLabel 'D2_UNKNOWN_NOT_DISSOLVED' `
    -Expected 'UNKNOWN_CREATION_RECORD' `
    -Item (New-FixtureItem -Name 'scoped_dir2023_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb03-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 2023 -Minutes -30 -CreationOk $false),
            (New-Row -ProcessId 2024 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2024 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'unknown creation record for the clue pid while another pid has a proven chain'

$multiSamples = @(
    (New-Sample -SampleId 'cmb04-s1' -Minutes 0 -Rows @(
        (New-Row -ProcessId 2031 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2031 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true),
        (New-Row -ProcessId 2031 -Minutes -25 -Levels (New-ChainLevels -ProcessId 2031 -Minutes -25 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true),
        (New-Row -ProcessId 2032 -Minutes -30 -Levels @((New-Level -ProcessId 2032 -ParentPid 0 -Minutes -30)) -AncestryOk $false),
        (New-Row -ProcessId 2033 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2033 -Minutes -30 -HostPid $script:HostPid -HostMinutes -120) -AncestryOk $true)
    ))
)
$cases += New-Case -CaseId 'CMB-04A' -Group 'combination' -DesignLabel 'MULTI_REASON' `
    -Expected 'SAME_SAMPLE_IDENTITY_CONFLICT' `
    -Item (New-FixtureItem -Name 'scoped_dir2031_1000' -Minutes -10) `
    -Samples $multiSamples -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'multi-reason fixture item A'
$cases += New-Case -CaseId 'CMB-04B' -Group 'combination' -DesignLabel 'MULTI_REASON' `
    -Expected 'ANCESTRY_UNPROVEN' `
    -Item (New-FixtureItem -Name 'scoped_dir2032_1000' -Minutes -10) `
    -Samples $multiSamples -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'multi-reason fixture item B'
$cases += New-Case -CaseId 'CMB-04C' -Group 'combination' -DesignLabel 'MULTI_REASON' `
    -Expected 'HOST_IDENTITY_MISMATCH' `
    -Item (New-FixtureItem -Name 'scoped_dir2033_1000' -Minutes -10) `
    -Samples $multiSamples -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'multi-reason fixture item C'

$cases += New-Case -CaseId 'CMB-05A' -Group 'combination' -DesignLabel 'MULTI_ITEM_SAME_REASON' `
    -Expected 'SAME_SAMPLE_IDENTITY_CONFLICT' `
    -Item (New-FixtureItem -Name 'scoped_dir2041_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb05-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 2041 -Minutes -30 -Levels @((New-Level -ProcessId 2041 -ParentPid 0 -Minutes -30)) -AncestryOk $false),
            (New-Row -ProcessId 2041 -Minutes -25 -Levels @((New-Level -ProcessId 2041 -ParentPid 0 -Minutes -25)) -AncestryOk $false)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'same reason on item A of two'
$cases += New-Case -CaseId 'CMB-05B' -Group 'combination' -DesignLabel 'MULTI_ITEM_SAME_REASON' `
    -Expected 'SAME_SAMPLE_IDENTITY_CONFLICT' `
    -Item (New-FixtureItem -Name 'scoped_dir2042_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb05-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 2042 -Minutes -30 -Levels @((New-Level -ProcessId 2042 -ParentPid 0 -Minutes -30)) -AncestryOk $false),
            (New-Row -ProcessId 2042 -Minutes -25 -Levels @((New-Level -ProcessId 2042 -ParentPid 0 -Minutes -25)) -AncestryOk $false)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'same reason on item B of two'

$cases += New-Case -CaseId 'CMB-06A' -Group 'combination' -DesignLabel 'UNPROVEN_VS_NEVER_COMPLETE' `
    -Expected 'ANCESTRY_UNPROVEN' `
    -Item (New-FixtureItem -Name 'scoped_dir2051_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb06-s1' -Minutes 0 -Rows @(
            (New-Row -ProcessId 2051 -Minutes -30 -Levels @((New-Level -ProcessId 2051 -ParentPid 0 -Minutes -30)) -AncestryOk $false),
            (New-Row -ProcessId 2052 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2052 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'unproven chain item'
$cases += New-Case -CaseId 'CMB-06B' -Group 'combination' -DesignLabel 'UNPROVEN_VS_NEVER_COMPLETE' `
    -Expected 'ANCESTRY_CHAIN_NEVER_COMPLETE' `
    -Item (New-FixtureItem -Name 'scoped_dir2052_1000' -Minutes -10) `
    -Samples @(
        (New-Sample -SampleId 'cmb06-s1' -Minutes 0 -Complete $false -Rows @(
            (New-Row -ProcessId 2051 -Minutes -30 -Levels @((New-Level -ProcessId 2051 -ParentPid 0 -Minutes -30)) -AncestryOk $false),
            (New-Row -ProcessId 2052 -Minutes -30 -Levels (New-ChainLevels -ProcessId 2052 -Minutes -30 -HostPid $script:HostPid -HostMinutes $script:HostMinutes) -AncestryOk $true)
        ))
    ) -HostPid $script:HostPid -HostIdentity $fixtureHost `
    -Note 'never-complete item; must not merge with the unproven item'

function Invoke-FixtureCase {
    param([Parameter(Mandatory = $true)]$Case)
    $audit = [pscustomobject]@{
        ProcessSamples   = @($Case.samples)
        SelfReportedPids = @()
    }
    $index = Build-R1BProcessIdentityIndex -Samples @($Case.samples) -HostPid ([int]$Case.hostPid) -HostIdentity $Case.hostIdentity
    $cls = Get-R1BTempResidualClass -Item $Case.item -Audit $audit -HostPid ([int]$Case.hostPid) -HostIdentity $Case.hostIdentity -Epoch 1 -Index $index -RootIdentityState ([string]$Case.rootIdentityState) -RootCreateTime ([int64]$Case.rootCreateTime) -RootCreateTimeOk ([bool]$Case.rootCreateTimeOk)
    return $cls
}

$results = @()
foreach ($case in $cases) {
    $cls = Invoke-FixtureCase -Case $case
    $actual = [string]$cls.ReasonCode
    $foreign = [bool](($script:TargetReasons -contains $actual) -and ($actual -ne [string]$case.expected))
    $pass = [bool]($actual -eq [string]$case.expected)
    $failedAssertion = ''
    if (-not $pass) { $failedAssertion = ('expected ' + [string]$case.expected + ' got ' + $actual) }
    if ($foreign) { $failedAssertion = ($failedAssertion + '; targeted reason from a different family observed').Trim('; ') }
    $results += [pscustomobject]@{
        caseId          = [string]$case.caseId
        group           = [string]$case.group
        designLabel     = [string]$case.designLabel
        expectedReason  = [string]$case.expected
        actualReason    = $actual
        actualClass     = [string]$cls.Class
        detail          = [string]$cls.Detail
        pass            = [bool]$pass
        foreignReason   = [bool]$foreign
        failedAssertion = [string]$failedAssertion
        note            = [string]$case.note
        input           = [pscustomobject]@{
            item         = $case.item
            samples      = @($case.samples)
            hostPid      = [int]$case.hostPid
            hostIdentity = $case.hostIdentity
        }
    }
}

$positive = @($results | Where-Object { $_.group -eq 'positive' })
$isolationViolations = @()
foreach ($r in $positive) {
    foreach ($other in $positive) {
        if ([string]$other.caseId -eq [string]$r.caseId) { continue }
        if ([string]$other.expectedReason -eq [string]$r.expectedReason) { continue }
        if ([string]$r.actualReason -eq [string]$other.expectedReason) {
            $isolationViolations += [pscustomobject]@{ caseId = [string]$r.caseId; foreignTarget = [string]$other.expectedReason }
        }
    }
}

$byReason = @()
foreach ($reason in $script:TargetReasons) {
    $group = @($results | Where-Object { $_.expectedReason -eq $reason })
    $passed = @($group | Where-Object { $_.pass })
    $byReason += [pscustomobject]@{
        reason     = [string]$reason
        caseCount  = [int]$group.Count
        passCount  = [int]$passed.Count
        failCount  = [int]($group.Count - $passed.Count)
        cases      = @($group | ForEach-Object { [string]$_.caseId })
    }
}

$passCount = @($results | Where-Object { $_.pass }).Count
$failCount = [int]($results.Count - $passCount)

if ($OutDir -eq '') {
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    $OutDir = Join-Path $env:TEMP ('deveco\a1-v16-reason-fixtures-' + $stamp)
}
if (-not (Test-Path -LiteralPath $OutDir -PathType Container)) {
    [void](New-Item -ItemType Directory -Path $OutDir -Force)
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$jsonLines = @()
foreach ($r in $results) {
    $jsonLines += (ConvertTo-Json -InputObject $r -Compress -Depth 16)
}
[System.IO.File]::WriteAllText((Join-Path $OutDir 'cases.jsonl'), (($jsonLines -join "`r`n") + "`r`n"), $utf8)

$summary = [pscustomobject]@{
    generatedAtUtc    = (Get-Date).ToUniversalTime().ToString('o')
    fixtureScript     = [string]$PSCommandPath
    fixtureSha256     = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash
    classifierSha256  = (Get-FileHash -LiteralPath (Join-Path $r1bRoot 'lib\R1B.TempAudit.ps1') -Algorithm SHA256).Hash
    hostBaselineMode  = 'independent: host pid and creation time are case inputs, never derived from the validated chain'
    dedupOrderPolicy  = 'recorded only; per-item ordering and dedup key still unfrozen'
    total             = [int]$results.Count
    passCount         = [int]$passCount
    failCount         = [int]$failCount
    isolationViolations = @($isolationViolations)
    byReason          = @($byReason)
    results           = @($results)
}
[System.IO.File]::WriteAllText((Join-Path $OutDir 'summary.json'), (ConvertTo-Json -InputObject $summary -Depth 16), $utf8)

Write-Output ('cases=' + $results.Count + ' pass=' + $passCount + ' fail=' + $failCount)
foreach ($r in $results) {
    if (-not $r.pass) { Write-Output ('FAIL ' + $r.caseId + ' expected=' + $r.expectedReason + ' actual=' + $r.actualReason) }
}
if ($isolationViolations.Count -gt 0) {
    Write-Output ('isolationViolations=' + $isolationViolations.Count)
}
Write-Output ('out=' + $OutDir)

if ($FailOnMismatch -and $failCount -gt 0) { exit 2 }
exit 0
