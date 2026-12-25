# R1-B environment, isolation, hash and process snapshot helpers.
# PowerShell 5.1 compatible.

function New-R1BRunId {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $rand = (Get-Random -Minimum 0 -Maximum 16777215).ToString('x6')
    return "$stamp-$rand"
}

function New-R1BContext {
    param(
        [Parameter(Mandatory = $true)][string]$Phase,
        [string]$RunId
    )
    if (-not $RunId) { $RunId = New-R1BRunId }
    $root = Join-Path $env:TEMP ("clipread-r1b\" + $RunId)
    if (Test-Path -LiteralPath $root) {
        throw "R1-B run root already exists: $root"
    }
    return [pscustomobject]@{
        Phase          = $Phase
        RunId          = $RunId
        Root           = $root
        AppData        = Join-Path $root 'appdata'
        LocalAppData   = Join-Path $root 'localappdata'
        Temp           = Join-Path $root 'temp'
        Tmp            = Join-Path $root 'tmp'
        Out            = Join-Path $root 'out'
        Web            = Join-Path $root 'web'
        Evidence       = Join-Path $root 'evidence'
        HostLog        = Join-Path $root 'out\host.log'
        HostStdout     = Join-Path $root 'out\stdout.txt'
        HostStderr     = Join-Path $root 'out\stderr.txt'
        BaselineExe    = $null
        BaselineSha256 = $null
        CreatedAt      = (Get-Date).ToString('o')
    }
}

function Initialize-R1BContext {
    param([Parameter(Mandatory = $true)]$Context)
    $dirs = @(
        $Context.Root, $Context.AppData, $Context.LocalAppData,
        $Context.Temp, $Context.Tmp, $Context.Out, $Context.Web, $Context.Evidence,
        (Join-Path $Context.AppData 'ClipRead'),
        (Join-Path $Context.LocalAppData 'ClipRead'),
        (Join-Path $Context.LocalAppData 'ClipRead\EdgeProfile'),
        (Join-Path $Context.LocalAppData 'ClipRead\EdgeProfile2'),
        (Join-Path $Context.LocalAppData 'ClipRead\EdgeProfile3')
    )
    foreach ($d in $dirs) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

function Get-R1BSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Write-R1BTextNoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $enc)
}

function Write-R1BJson {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Object
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $tmp = $Path + '.tmp-' + [guid]::NewGuid().ToString('N')
    $json = $Object | ConvertTo-Json -Depth 14
    try {
        Write-R1BTextNoBom -Path $tmp -Text $json
        $null = Get-Content -LiteralPath $tmp -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        Move-Item -LiteralPath $tmp -Destination $Path -Force -ErrorAction Stop
    } catch {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        throw ("evidence JSON write/verify failed: " + $Path + " : " + $_.Exception.Message)
    }
}

function Get-R1BRealConfigSnapshot {
    $path = Join-Path $env:APPDATA 'ClipRead\config.json'
    return [pscustomobject]@{
        Path   = $path
        Exists = (Test-Path -LiteralPath $path -PathType Leaf)
        Sha256 = (Get-R1BSha256 -Path $path)
    }
}

function Get-R1BTempTopLevelSnapshot {
    if (-not $env:TEMP -or -not (Test-Path -LiteralPath $env:TEMP)) {
        return [pscustomobject]@{
            Ok = $false; Exists = $false; Error = 'TEMP is missing'; Items = @()
        }
    }
    try {
        $items = @(Get-ChildItem -LiteralPath $env:TEMP -Force -ErrorAction Stop |
            Where-Object { $_.Name -ne 'clipread-r1b' } |
            ForEach-Object {
                [pscustomobject]@{
                    Name            = $_.Name
                    FullPath        = $_.FullName
                    Directory       = $_.PSIsContainer
                    Length          = [int64]$_.Length
                    CreationTimeUtc = $_.CreationTimeUtc.ToString('o')
                    Modified        = $_.LastWriteTimeUtc.ToString('o')
                }
            })
        return [pscustomobject]@{
            Ok = $true; Exists = $true; Error = ''; Items = $items
        }
    } catch {
        return [pscustomobject]@{
            Ok = $false; Exists = $true; Error = $_.Exception.Message; Items = @()
        }
    }
}

function Get-R1BTreeSnapshot {
    param([Parameter(Mandatory = $true)][string]$Root)
    $rows = @()
    if (-not (Test-Path -LiteralPath $Root)) {
        return [pscustomobject]@{
            Ok = $true; Exists = $false; Error = ''; Items = @()
        }
    }
    try {
        $items = @(Get-ChildItem -LiteralPath $Root -Force -ErrorAction Stop | ForEach-Object {
            [pscustomobject]@{
                Name            = $_.Name
                FullPath        = $_.FullName
                Directory       = $_.PSIsContainer
                Length          = [int64]$_.Length
                CreationTimeUtc = $_.CreationTimeUtc.ToString('o')
                Modified        = $_.LastWriteTimeUtc.ToString('o')
            }
        })
        return [pscustomobject]@{
            Ok = $true; Exists = $true; Error = ''; Items = $items
        }
    } catch {
        return [pscustomobject]@{
            Ok = $false; Exists = $true; Error = $_.Exception.Message; Items = @()
        }
    }
}

function Compare-R1BSnapshot {
    param(
        [AllowEmptyCollection()]$Before = @(),
        [AllowEmptyCollection()]$After = @()
    )
    $beforeRows = @($Before)
    $afterRows = @($After)
    $beforeByName = @{}
    foreach ($b in $beforeRows) { $beforeByName[[string]$b.Name] = $b }
    $afterByName = @{}
    foreach ($a in $afterRows) { $afterByName[[string]$a.Name] = $a }
    $added = @()
    $removed = @()
    $recreated = @()
    $modified = @()
    foreach ($a in $afterRows) {
        $name = [string]$a.Name
        if (-not $beforeByName.ContainsKey($name)) {
            $added += $a
            continue
        }
        $b = $beforeByName[$name]
        if ([string]$a.CreationTimeUtc -ne [string]$b.CreationTimeUtc) {
            $recreated += [pscustomobject]@{
                Name              = $name
                BeforeCreationUtc = [string]$b.CreationTimeUtc
                AfterCreationUtc  = [string]$a.CreationTimeUtc
                Directory         = [bool]$a.Directory
            }
            continue
        }
        if ([bool]$a.Directory -ne [bool]$b.Directory -or
            [int64]$a.Length -ne [int64]$b.Length -or
            [string]$a.Modified -ne [string]$b.Modified) {
            $modified += [pscustomobject]@{
                Name       = $name
                BeforeSize = [int64]$b.Length
                AfterSize  = [int64]$a.Length
                BeforeUtc  = [string]$b.Modified
                AfterUtc   = [string]$a.Modified
            }
        }
    }
    foreach ($b in $beforeRows) {
        if (-not $afterByName.ContainsKey([string]$b.Name)) {
            $removed += $b
        }
    }
    return [pscustomobject]@{
        Added     = @($added)
        Removed   = @($removed)
        Recreated = @($recreated)
        Modified  = @($modified)
        Changed   = [bool](@($added).Count + @($removed).Count + @($recreated).Count + @($modified).Count -gt 0)
    }
}

function Get-R1BRunParentSnapshot {
    $parent = Join-Path $env:TEMP 'clipread-r1b'
    $items = @()
    if (Test-Path -LiteralPath $parent) {
        $items = @(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue |
            ForEach-Object {
                [pscustomobject]@{
                    Name     = $_.Name
                    Modified = $_.LastWriteTimeUtc.ToString('o')
                }
            })
    }
    if ($items.Count -eq 0) { return ,@() }
    return $items
}

function Redact-R1BCommandLine {
    param([AllowEmptyString()][string]$Text)
    if (-not $Text) { return '' }
    $s = $Text -replace '#token=[0-9a-fA-F]{64}', '#token=<redacted>'
    $s = $s -replace '\?token=[0-9a-fA-F]{64}', '?token=<redacted>'
    return $s
}

function Get-R1BProcessParentInfo {
    param(
        [Parameter(Mandatory = $true)][int]$ProcessId,
        [int]$CimParentPid = -1
    )
    $p = [R1BWin32]::GetProcessParent([uint32]$ProcessId)
    $cimOk = $true
    $cimNotFound = $false
    $cimParent = $CimParentPid
    $cimError = 0
    if ($CimParentPid -lt 0) {
        try {
            $cp = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $ProcessId) -ErrorAction Stop
            if (-not $cp) { $cimOk = $false; $cimNotFound = $true; $cimError = 1168 }
            else { $cimParent = [int]$cp.ParentProcessId }
        } catch { $cimOk = $false; $cimError = -1 }
    }
    $consistent = [bool]($p.Ok -and $cimOk -and ([int]$p.ParentPid -eq $cimParent))
    $cimQueryFailed = [bool]((-not $cimOk) -and (-not $cimNotFound))
    $notFound = [bool]($p.NotFound -or $cimNotFound)
    $queryFailed = [bool]($p.QueryFailed -or $cimQueryFailed)
    $err = 0
    if ($notFound) { $err = 1168 }
    elseif (-not $cimOk) { $err = $cimError }
    else { $err = [int]$p.ErrorCode }
    return [pscustomobject]@{
        Ok                   = [bool]($p.Ok -and $cimOk -and $consistent)
        QueryFailed          = $queryFailed
        NotFound             = $notFound
        ToolhelpQueryFailed  = [bool]$p.QueryFailed
        ToolhelpNotFound     = [bool]$p.NotFound
        CimQueryFailed       = $cimQueryFailed
        CimNotFound          = [bool]$cimNotFound
        Pid                  = [int]$p.Pid
        ParentPid            = [int]$p.ParentPid
        CimParentPid         = [int]$cimParent
        ToolhelpParentPid    = [int]$p.ParentPid
        Consistent           = $consistent
        ErrorCode            = [int]$err
        ToolhelpErrorCode    = [int]$p.RawErrorCode
        CimErrorCode         = [int]$cimError
    }
}

function Test-R1BAncestryLevels {
    param(
        [AllowEmptyCollection()][object[]]$Levels = @(),
        [Parameter(Mandatory = $true)][int]$HostPid
    )
    $list = @($Levels)
    $hostObserved = [bool](@($list | Where-Object { [int]$_.Pid -eq [int]$HostPid }).Count -gt 0)
    if ($list.Count -eq 0) {
        return [pscustomobject]@{ Ok = $false; HostPidObserved = $false; ReachedHost = $false; Error = 'no ancestry levels' }
    }
    foreach ($level in $list) {
        if (-not [bool]$level.CreationTimeOk -or $null -eq $level.CreationFileTime) {
            return [pscustomobject]@{ Ok = $false; HostPidObserved = $hostObserved; ReachedHost = $false; Error = 'creation time unavailable at pid ' + [int]$level.Pid }
        }
    }
    $last = $list[$list.Count - 1]
    if ([int]$last.Pid -ne [int]$HostPid) {
        return [pscustomobject]@{ Ok = $false; HostPidObserved = $hostObserved; ReachedHost = $false; Error = 'last ancestry level is not host' }
    }
    for ($i = 0; $i -lt $list.Count - 1; $i++) {
        if ([int]$list[$i].ParentPid -ne [int]$list[$i + 1].Pid) {
            return [pscustomobject]@{ Ok = $false; HostPidObserved = $hostObserved; ReachedHost = $false; Error = 'parent link mismatch at pid ' + [int]$list[$i].Pid }
        }
        if ([int64]$list[$i + 1].CreationFileTime -gt [int64]$list[$i].CreationFileTime) {
            return [pscustomobject]@{ Ok = $false; HostPidObserved = $hostObserved; ReachedHost = $false; Error = 'parent creation time after child at pid ' + [int]$list[$i].Pid }
        }
    }
    return [pscustomobject]@{ Ok = $true; HostPidObserved = $hostObserved; ReachedHost = [bool]$hostObserved; Error = '' }
}

function Get-R1BProcessAncestry {
    param(
        [Parameter(Mandatory = $true)][int]$ProcessId,
        [Parameter(Mandatory = $true)][int]$HostPid,
        [int]$MaxDepth = 16,
        [AllowNull()][scriptblock]$ProcessFactProvider = $null
    )
    $levels = @()
    $seen = @{}
    $current = $ProcessId
    $ok = $true
    $errorText = ''
    $reachedHost = $false
    if ($ProcessId -le 0) {
        return [pscustomobject]@{
            Ok = $false; ReachedHost = $false; Levels = @(); Error = 'pid is missing'
        }
    }
    for ($depth = 0; $depth -lt $MaxDepth; $depth++) {
        if ($current -le 0) {
            $ok = $false
            $errorText = 'parent pid is missing'
            break
        }
        if ($seen.ContainsKey($current)) {
            $ok = $false
            $errorText = 'parent chain cycle detected'
            break
        }
        $seen[$current] = $true
        $parentPid = -1
        $creation = $null
        $creationOk = $false
        $creationError = 0
        if ($null -ne $ProcessFactProvider) {
            $fact = $null
            try {
                $fact = & $ProcessFactProvider ([int]$current)
            } catch {
                $ok = $false
                $errorText = 'fact provider failed: ' + $_.Exception.Message
                break
            }
            if ($null -eq $fact) {
                $ok = $false
                $errorText = 'fact provider returned nothing: ' + $current
                break
            }
            if (-not [bool]$fact.LookupOk) {
                $ok = $false
                if ([bool]$fact.NotFound) { $errorText = 'process not found: ' + $current }
                else { $errorText = 'cim query failed: ' + [string]$fact.LookupError }
                break
            }
            $parentPid = [int]$fact.ParentPid
            $creationOk = [bool]$fact.CreationTimeOk
            $creationError = [int]$fact.CreationError
            if ($creationOk) { $creation = [int64]$fact.CreationFileTime }
        } else {
            try {
                $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $current) -ErrorAction Stop
            } catch {
                $ok = $false
                $errorText = 'cim query failed: ' + $_.Exception.Message
                break
            }
            if (-not $p) {
                $ok = $false
                $errorText = 'process not found: ' + $current
                break
            }
            $parentPid = [int]$p.ParentProcessId
            $times = [R1BWin32]::GetProcessTimesByPid([uint32]$current)
            $creationOk = [bool]$times.Ok
            $creationError = [int]$times.ErrorCode
            if ($creationOk) { $creation = [int64]$times.Creation }
        }
        $levels += [pscustomobject]@{
            Pid              = [int]$current
            ParentPid        = $parentPid
            CreationFileTime = $creation
            CreationTimeOk   = [bool]$creationOk
            CreationError    = [int]$creationError
        }
        if (-not $creationOk) {
            $ok = $false
            $errorText = 'creation time unavailable: ' + $current
            break
        }
        if ($current -eq $HostPid) {
            $reachedHost = $true
            break
        }
        if ($depth -eq ($MaxDepth - 1)) {
            $ok = $false
            $errorText = 'max depth reached'
            break
        }
        $next = [int]$parentPid
        if ($next -le 0) {
            $ok = $false
            $errorText = 'host not reached before parent 0'
            break
        }
        $current = $next
    }
    $validation = Test-R1BAncestryLevels -Levels @($levels) -HostPid $HostPid
    if (-not $validation.Ok) {
        $ok = $false
        if ($validation.Error) { $errorText = $validation.Error }
    }
    $reachedHost = [bool]$validation.ReachedHost
    if (-not $reachedHost -and -not $errorText) { $errorText = 'host not reached' }
    return [pscustomobject]@{
        Ok              = [bool]$ok
        ReachedHost     = [bool]$reachedHost
        HostPidObserved = [bool]$validation.HostPidObserved
        Levels          = @($levels)
        Error           = [string]$errorText
    }
}

function Get-R1BWin32ProcessSnapshot {
    param([Parameter(Mandatory = $true)][string]$Name)
    $rows = @()
    $cim = @(Get-CimInstance Win32_Process -Filter ("Name='" + $Name + "'") -ErrorAction Stop)
    foreach ($p in $cim) {
        $times = [R1BWin32]::GetProcessTimesByPid([uint32]$p.ProcessId)
        $creation = $null
        if ($times.Ok) { $creation = $times.Creation }
        $cimParent = [int]$p.ParentProcessId
        $parent = Get-R1BProcessParentInfo -ProcessId ([int]$p.ProcessId) -CimParentPid $cimParent
        $toolParent = [int]$parent.ParentPid
        $parentConsistent = [bool]$parent.Consistent
        $rows += [pscustomobject]@{
            Pid                 = [int]$p.ProcessId
            ParentPid           = $cimParent
            CimParentPid        = $cimParent
            ToolhelpParentPid   = $toolParent
            ParentOk            = [bool]$parent.Ok
            ParentConsistent    = $parentConsistent
            ParentQueryFailed   = [bool]$parent.QueryFailed
            ParentNotFound      = [bool]$parent.NotFound
            ParentErrorCode     = [int]$parent.ErrorCode
            ParentToolhelpQueryFailed = [bool]$parent.ToolhelpQueryFailed
            ParentToolhelpNotFound    = [bool]$parent.ToolhelpNotFound
            ParentToolhelpErrorCode   = [int]$parent.ToolhelpErrorCode
            ParentCimQueryFailed      = [bool]$parent.CimQueryFailed
            ParentCimNotFound         = [bool]$parent.CimNotFound
            ParentCimErrorCode        = [int]$parent.CimErrorCode
            CreationFileTime    = $creation
            CreationTimeOk      = [bool]$times.Ok
            CreationErrorCode   = [int]$times.ErrorCode
            CommandLine         = (Redact-R1BCommandLine -Text ([string]$p.CommandLine))
        }
    }
    if ($rows.Count -eq 0) { return ,@() }
    return $rows
}

function Get-R1BMsEdgeSnapshot {
    try {
        $rows = @(Get-R1BWin32ProcessSnapshot -Name 'msedge.exe')
        if ($rows.Count -eq 0) { return ,@() }
        return $rows
    } catch {
        return $null
    }
}

function Get-R1BProcessCommandLineInfo {
    param([Parameter(Mandatory = $true)][int]$ProcessId)
    try {
        $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $ProcessId) -ErrorAction Stop
        if (-not $p) {
            return [pscustomobject]@{
                Ok = $true; Exists = $false; ErrorCode = 0;
                ErrorMessage = 'process not found'; CommandLine = ''
            }
        }
        return [pscustomobject]@{
            Ok           = $true
            Exists       = $true
            ErrorCode    = 0
            ErrorMessage = ''
            CommandLine  = (Redact-R1BCommandLine -Text ([string]$p.CommandLine))
        }
    } catch {
        return [pscustomobject]@{
            Ok = $false; Exists = $null; ErrorCode = -1;
            ErrorMessage = $_.Exception.Message; CommandLine = ''
        }
    }
}

function Get-R1BProfilePaths {
    param([Parameter(Mandatory = $true)]$Context)
    return @(
        (Join-Path $Context.LocalAppData 'ClipRead\EdgeProfile'),
        (Join-Path $Context.LocalAppData 'ClipRead\EdgeProfile2'),
        (Join-Path $Context.LocalAppData 'ClipRead\EdgeProfile3')
    )
}

function Test-R1BProfileCommandLine {
    param(
        [AllowEmptyString()][string]$CommandLine,
        [Parameter(Mandatory = $true)][string[]]$ProfilePaths
    )
    if (-not $CommandLine) { return $false }
    foreach ($p in $ProfilePaths) {
        if (-not $p) { continue }
        # Quoted form: require the full quoted path (closing quote is the boundary).
        $quoted = '--user-data-dir="' + $p + '"'
        if ($CommandLine.IndexOf($quoted, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
        # Unquoted form: require whitespace or end-of-string after the complete path.
        $pattern = '(?i)--user-data-dir=' + [regex]::Escape($p) + '(?=\s|$)'
        if ([regex]::IsMatch($CommandLine, $pattern)) { return $true }
    }
    return $false
}

function Get-R1BEdgeProcesses {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string[]]$ProfilePaths,
        [int]$RootPid = 0,
        [long]$RootCreateTime = 0,
        [int]$HostPid = 0
    )
    $observedStartUtc = [DateTime]::UtcNow.ToString('o')
    $all = Get-R1BMsEdgeSnapshot
    if ($null -eq $all) {
        return [pscustomobject]@{
            Ok = $false; Error = 'msedge snapshot failed'; Complete = $false;
            ObservedStartUtc = $observedStartUtc; ObservedCompletedUtc = [DateTime]::UtcNow.ToString('o');
            Items = @(); Eligible = @(); Ineligible = @()
        }
    }
    $items = @()
    $eligible = @()
    $ineligible = @()
    $complete = $true
    foreach ($p in $all) {
        if (-not (Test-R1BProfileCommandLine -CommandLine $p.CommandLine -ProfilePaths $ProfilePaths)) {
            continue
        }
        $isRoot = (
            $RootPid -gt 0 -and [int]$p.Pid -eq $RootPid -and
            [bool]$p.CreationTimeOk -and [int64]$p.CreationFileTime -eq [int64]$RootCreateTime -and
            [bool]$p.ParentOk -and [bool]$p.ParentConsistent -and
            [int]$p.ToolhelpParentPid -eq $HostPid
        )
        $row = [pscustomobject]@{
            Pid               = [int]$p.Pid
            ParentPid         = [int]$p.ParentPid
            CimParentPid      = [int]$p.CimParentPid
            ToolhelpParentPid = [int]$p.ToolhelpParentPid
            ParentOk          = [bool]$p.ParentOk
            ParentConsistent  = [bool]$p.ParentConsistent
            ParentQueryFailed = [bool]$p.ParentQueryFailed
            CreationFileTime  = $p.CreationFileTime
            CreationTimeOk    = [bool]$p.CreationTimeOk
            CommandLine       = [string]$p.CommandLine
            IsRoot            = [bool]$isRoot
            Eligible          = [bool]$isRoot
        }
        $items += $row
        if (-not [bool]$p.CreationTimeOk -or [bool]$p.ParentQueryFailed) { $complete = $false }
        if ($isRoot) { $eligible += $row } else { $ineligible += $row }
    }
    return [pscustomobject]@{
        Ok                   = $true
        Complete             = $complete
        Error                = ''
        ObservedStartUtc     = $observedStartUtc
        ObservedCompletedUtc = [DateTime]::UtcNow.ToString('o')
        Items                = $items
        Eligible             = $eligible
        Ineligible           = $ineligible
    }
}

function Resolve-R1BBaselineExe {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$ExpectedSha256
    )
    $full = [System.IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
        throw "BaselineExe not found: $full"
    }
    $repoFull = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\') + '\'
    $forbidden = @(
        (Join-Path $repoFull 'app\build'),
        (Join-Path $repoFull 'bin')
    )
    foreach ($prefix in $forbidden) {
        $pfx = [System.IO.Path]::GetFullPath($prefix).TrimEnd('\') + '\'
        if ($full.StartsWith($pfx, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing stale/main-repo host binary; build from a clean a6a195d worktree and pass the copied BaselineExe. Path: $full"
        }
    }
    $hash = Get-R1BSha256 -Path $full
    if ($hash -ne $ExpectedSha256) {
        throw ("BaselineExe SHA256 mismatch: expected " + $ExpectedSha256 + " actual " + $hash)
    }
    return [pscustomobject]@{
        Path   = $full
        Sha256 = $hash
    }
}

function Get-R1BHarnessManifest {
    param([Parameter(Mandatory = $true)][string]$HarnessRoot)
    $rows = @()
    Get-ChildItem -LiteralPath $HarnessRoot -Recurse -File | ForEach-Object {
        $rows += [pscustomobject]@{
            Path   = $_.FullName
            Sha256 = (Get-R1BSha256 -Path $_.FullName)
            Bytes  = $_.Length
        }
    }
    return $rows
}

function ConvertTo-R1BCommandLineArg {
    param([AllowEmptyString()][string]$Value)
    if ($null -eq $Value -or $Value -eq '') { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }
    return '"' + ($Value -replace '"', '\"') + '"'
}

function Invoke-R1BGitCapture {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$CaptureDir
    )
    New-Item -ItemType Directory -Path $CaptureDir -Force | Out-Null
    $id = [guid]::NewGuid().ToString('N')
    $outFile = Join-Path $CaptureDir ($id + '.out')
    $errFile = Join-Path $CaptureDir ($id + '.err')
    $argLine = (@($Arguments | ForEach-Object { ConvertTo-R1BCommandLineArg -Value $_ }) -join ' ')
    try {
        $p = Start-Process -FilePath 'git' -ArgumentList $argLine -NoNewWindow -Wait -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    } catch {
        return [pscustomobject]@{
            Ok = $false; ExitCode = -1; Out = ''; Err = ('git start failed: ' + $_.Exception.Message);
            OutOk = $false; ErrOk = $false
        }
    }
    $out = ''
    $err = ''
    $outOk = $false
    $errOk = $false
    $outError = ''
    $errError = ''
    try {
        if (Test-Path -LiteralPath $outFile) {
            $out = Get-Content -LiteralPath $outFile -Raw -ErrorAction Stop
            $outOk = $true
        } else {
            $outError = 'stdout file missing'
        }
    } catch { $outError = 'stdout read failed: ' + $_.Exception.Message }
    try {
        if (Test-Path -LiteralPath $errFile) {
            $err = Get-Content -LiteralPath $errFile -Raw -ErrorAction Stop
            $errOk = $true
        } else {
            $errError = 'stderr file missing'
        }
    } catch { $errError = 'stderr read failed: ' + $_.Exception.Message }
    $diagnostic = [string]$err
    if ($outError) { $diagnostic = $diagnostic + ' [stdoutError=' + $outError + ']' }
    if ($errError) { $diagnostic = $diagnostic + ' [stderrError=' + $errError + ']' }
    return [pscustomobject]@{
        Ok       = ([int]$p.ExitCode -eq 0) -and $outOk -and $errOk
        ExitCode = [int]$p.ExitCode
        Out      = [string]$out
        Err      = $diagnostic
        OutOk    = [bool]$outOk
        ErrOk    = [bool]$errOk
        OutError = [string]$outError
        ErrError = [string]$errError
    }
}

function Get-R1BGitSnapshot {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$CaptureDir
    )
    $head = Invoke-R1BGitCapture -Arguments @('-C', $RepoRoot, 'rev-parse', 'HEAD') -CaptureDir $CaptureDir
    $status = Invoke-R1BGitCapture -Arguments @('-C', $RepoRoot, 'status', '--porcelain=v1') -CaptureDir $CaptureDir
    $worktrees = Invoke-R1BGitCapture -Arguments @('-C', $RepoRoot, 'worktree', 'list', '--porcelain') -CaptureDir $CaptureDir
    $ok = $head.Ok -and $status.Ok -and $worktrees.Ok
    $errors = @()
    if (-not $head.Ok) { $errors += ('rev-parse:' + $head.ExitCode + ':' + $head.Err) }
    if (-not $status.Ok) { $errors += ('status:' + $status.ExitCode + ':' + $status.Err) }
    if (-not $worktrees.Ok) { $errors += ('worktree:' + $worktrees.ExitCode + ':' + $worktrees.Err) }
    return [pscustomobject]@{
        Ok        = [bool]$ok
        Head      = [string]$head.Out.Trim()
        Status    = @($status.Out -split "`r?`n" | Where-Object { $_ -ne '' })
        Worktrees = @($worktrees.Out -split "`r?`n" | Where-Object { $_ -ne '' })
        Errors    = $errors
    }
}
