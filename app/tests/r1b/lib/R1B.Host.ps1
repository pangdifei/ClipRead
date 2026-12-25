# R1-B Host launch / log / HTTP helpers.
# The Host is always launched in product mode: <exe> <webRoot> <outDir>, no mode flag.

function Start-R1BHost {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$ExePath
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = '"' + $Context.Web + '" "' + $Context.Out + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $psi.WorkingDirectory = $Context.Root
    $psi.EnvironmentVariables['APPDATA'] = $Context.AppData
    $psi.EnvironmentVariables['LOCALAPPDATA'] = $Context.LocalAppData
    $psi.EnvironmentVariables['TEMP'] = $Context.Temp
    $psi.EnvironmentVariables['TMP'] = $Context.Tmp

    $p = [System.Diagnostics.Process]::Start($psi)
    $stdoutTask = $p.StandardOutput.ReadToEndAsync()
    $stderrTask = $p.StandardError.ReadToEndAsync()
    try { $p.StandardInput.Close() } catch { }

    return [pscustomobject]@{
        Process    = $p
        StdoutTask = $stdoutTask
        StderrTask = $stderrTask
        ExePath    = $ExePath
    }
}

function Wait-R1BHostExit {
    param(
        [Parameter(Mandatory = $true)]$Run,
        [Parameter(Mandatory = $true)][int]$TimeoutSec
    )
    $ok = $Run.Process.WaitForExit($TimeoutSec * 1000)
    if ($ok) {
        try { $Run.Process.WaitForExit() } catch { }
    }
    return $ok
}

function Save-R1BHostOutput {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Run
    )
    $stdoutOk = $false
    $stderrOk = $false
    $stdoutError = ''
    $stderrError = ''
    $out = ''
    $err = ''
    try {
        if ($Run.StdoutTask.Wait(5000)) {
            try { $out = [string]$Run.StdoutTask.Result; $stdoutOk = $true }
            catch { $stdoutError = $_.Exception.Message }
        } else {
            $stdoutError = 'ReadToEndAsync timeout (5s)'
        }
    } catch { $stdoutError = $_.Exception.Message }
    try {
        if ($Run.StderrTask.Wait(5000)) {
            try { $err = [string]$Run.StderrTask.Result; $stderrOk = $true }
            catch { $stderrError = $_.Exception.Message }
        } else {
            $stderrError = 'ReadToEndAsync timeout (5s)'
        }
    } catch { $stderrError = $_.Exception.Message }

    $expectedStdoutBytes = [System.Text.Encoding]::UTF8.GetByteCount($out)
    $expectedStderrBytes = [System.Text.Encoding]::UTF8.GetByteCount($err)
    $stdoutFileBytes = -1
    $stderrFileBytes = -1
    $lengthsOk = $false
    $saveError = ''
    try {
        Write-R1BTextNoBom -Path $Context.HostStdout -Text $out
        Write-R1BTextNoBom -Path $Context.HostStderr -Text $err
        if (Test-Path -LiteralPath $Context.HostStdout -PathType Leaf) {
            $stdoutFileBytes = [int64](Get-Item -LiteralPath $Context.HostStdout).Length
        }
        if (Test-Path -LiteralPath $Context.HostStderr -PathType Leaf) {
            $stderrFileBytes = [int64](Get-Item -LiteralPath $Context.HostStderr).Length
        }
        $lengthsOk = ($stdoutFileBytes -eq $expectedStdoutBytes) -and ($stderrFileBytes -eq $expectedStderrBytes)
        if (-not $lengthsOk) {
            $saveError = 'output length mismatch or file missing: stdout=' + $stdoutFileBytes + '/' + $expectedStdoutBytes + ' stderr=' + $stderrFileBytes + '/' + $expectedStderrBytes
        }
    } catch { $saveError = $_.Exception.Message; $lengthsOk = $false }

    $savedOk = [bool]($stdoutOk -and $stderrOk -and $lengthsOk)
    if (-not $savedOk -and -not $saveError) {
        $saveError = 'output incomplete: stdoutOk=' + $stdoutOk + ' stderrOk=' + $stderrOk + ' lengthsOk=' + $lengthsOk
    }

    return [pscustomobject]@{
        StdoutOk          = [bool]$stdoutOk
        StderrOk          = [bool]$stderrOk
        StdoutError       = [string]$stdoutError
        StderrError       = [string]$stderrError
        StdoutBytes       = [int64]$expectedStdoutBytes
        StderrBytes       = [int64]$expectedStderrBytes
        StdoutFileBytes   = [int64]$stdoutFileBytes
        StderrFileBytes   = [int64]$stderrFileBytes
        LengthsOk         = [bool]$lengthsOk
        SavedOk           = [bool]$savedOk
        SaveError         = [string]$saveError
        OutputEncoding    = 'utf-8'
        Stdout            = $out
        Stderr            = $err
    }
}

function Get-R1BLogInfo {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return [pscustomobject]@{ Ok = $false; Text = ''; Error = 'host.log missing'; Bytes = 0 }
    }
    try {
        $text = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop
        return [pscustomobject]@{
            Ok = $true; Text = [string]$text; Error = '';
            Bytes = (Get-Item -LiteralPath $Path).Length
        }
    } catch {
        return [pscustomobject]@{ Ok = $false; Text = ''; Error = $_.Exception.Message; Bytes = 0 }
    }
}

function Get-R1BLogText {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Get-R1BLogInfo -Path $Path).Text
}

function Wait-R1BLogMatch {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Pattern,
        [int]$TimeoutSec = 30
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $readError = ''
    $readFailures = 0
    while ((Get-Date) -lt $deadline) {
        $info = Get-R1BLogInfo -Path $Path
        if ($info.Ok) {
            if ($info.Text) {
                $m = [regex]::Match($info.Text, $Pattern, [System.Text.RegularExpressions.RegexOptions]::Multiline)
                if ($m.Success) {
                    $lineStart = $info.Text.LastIndexOf("`n", $m.Index) + 1
                    $lineEnd = $info.Text.IndexOf("`n", $m.Index)
                    if ($lineEnd -lt 0) { $lineEnd = $info.Text.Length }
                    $line = $info.Text.Substring($lineStart, $lineEnd - $lineStart).TrimEnd("`r")
                    return [pscustomobject]@{
                        Ok = $true; Match = $m; Line = $line; TimedOut = $false; ReadError = $readError; ReadFailures = $readFailures
                    }
                }
            }
        } else {
            $readError = [string]$info.Error
            $readFailures = $readFailures + 1
        }
        Start-Sleep -Milliseconds 200
    }
    return [pscustomobject]@{
        Ok = $false; Match = $null; Line = ''; TimedOut = $true; ReadError = $readError; ReadFailures = $readFailures
    }
}

function Get-R1BLogCount {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Pattern
    )
    $text = (Get-R1BLogInfo -Path $Path).Text
    if (-not $text) { return 0 }
    return ([regex]::Matches($text, $Pattern, [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
}

function Wait-R1BProcessExit {
    param(
        [Parameter(Mandatory = $true)][int]$ProcessId,
        [int]$TimeoutSec = 20
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = 'Unknown'
    while ((Get-Date) -lt $deadline) {
        $state = [R1BWin32]::GetProcessState([uint32]$ProcessId)
        $last = [string]$state.State
        if ($last -eq 'Exited') { return 'Exited' }
        if ($last -eq 'Unknown') { return 'Unknown' }
        Start-Sleep -Milliseconds 100
    }
    return $last
}

function Wait-R1BWindowGone {
    param(
        [Parameter(Mandatory = $true)][IntPtr]$Hwnd,
        [int]$TimeoutSec = 20
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (-not [R1BWin32]::IsWindow($Hwnd)) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return $false
}

function Get-R1BHttpRoot {
    param(
        [Parameter(Mandatory = $true)][int]$Port,
        [int]$TimeoutMs = 5000,
        [int]$MaxBytes = 1048576
    )
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $connect = $client.ConnectAsync('127.0.0.1', $Port)
        if (-not $connect.Wait($TimeoutMs)) { throw ('HTTP connect timeout (' + $TimeoutMs + ' ms)') }
        $client.ReceiveTimeout = $TimeoutMs
        $client.SendTimeout = $TimeoutMs
        $stream = $client.GetStream()
        $stream.ReadTimeout = $TimeoutMs
        $stream.WriteTimeout = $TimeoutMs
        $request = "GET / HTTP/1.1`r`nHost: 127.0.0.1`r`nConnection: close`r`n`r`n"
        $bytes = [System.Text.Encoding]::ASCII.GetBytes($request)
        $sendMs = [int][Math]::Floor(($deadline - (Get-Date)).TotalMilliseconds)
        if ($sendMs -le 0) { throw ('HTTP send deadline exceeded (' + $TimeoutMs + ' ms total)') }
        $client.SendTimeout = $sendMs
        $stream.WriteTimeout = $sendMs
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
        if ((Get-Date) -ge $deadline) { throw ('HTTP send deadline exceeded (' + $TimeoutMs + ' ms total)') }

        $ms = New-Object System.IO.MemoryStream
        $buf = New-Object byte[] 4096
        while ($true) {
            $remainingMs = [int][Math]::Floor(($deadline - (Get-Date)).TotalMilliseconds)
            if ($remainingMs -le 0) { throw ('HTTP read deadline exceeded (' + $TimeoutMs + ' ms total)') }
            if ($remainingMs -lt $stream.ReadTimeout) { $stream.ReadTimeout = $remainingMs }
            $n = $stream.Read($buf, 0, $buf.Length)
            if ($n -le 0) { break }
            if (($ms.Length + $n) -gt $MaxBytes) {
                throw ('HTTP response exceeds ' + $MaxBytes + ' bytes')
            }
            $ms.Write($buf, 0, $n)
        }
        $raw = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
        $split = $raw.IndexOf("`r`n`r`n")
        if ($split -lt 0) {
            throw 'HTTP response header terminator (\r\n\r\n) not found'
        }
        $head = $raw.Substring(0, $split)
        $body = $raw.Substring($split + 4)
        $lines = $head -split "`r`n"
        $statusMatch = [regex]::Match($lines[0], '^HTTP/\d(?:\.\d)?\s+(?<code>\d{3})(?:\s+.*)?$')
        if (-not $statusMatch.Success) {
            throw ('HTTP status line malformed: ' + $lines[0])
        }
        $headers = @{}
        for ($i = 1; $i -lt $lines.Count; $i++) {
            $idx = $lines[$i].IndexOf(':')
            if ($idx -gt 0) {
                $k = $lines[$i].Substring(0, $idx).Trim().ToLowerInvariant()
                $v = $lines[$i].Substring($idx + 1).Trim()
                $headers[$k] = $v
            }
        }
        return [pscustomobject]@{
            Raw        = $raw
            StatusLine = $lines[0]
            StatusCode = [int]$statusMatch.Groups['code'].Value
            Headers    = $headers
            Body       = $body
            Bytes      = [int]$ms.Length
        }
    } catch {
        throw ('HTTP probe failed: ' + $_.Exception.Message)
    } finally {
        try { $client.Close() } catch { }
    }
}

function Get-R1BHostProcessInfo {
    param([Parameter(Mandatory = $true)]$Run)
    $pidValue = [uint32]$Run.Process.Id
    $times = [R1BWin32]::GetProcessTimesByPid($pidValue)
    $creation = $null
    if ($times.Ok) { $creation = $times.Creation }
    return [pscustomobject]@{
        Pid              = [int]$pidValue
        CreationFileTime = $creation
        CreationTimeOk   = [bool]$times.Ok
        ErrorCode        = [int]$times.ErrorCode
    }
}

function Stop-R1BHostCleanup {
    param(
        [Parameter(Mandatory = $true)]$Run,
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][System.Collections.ArrayList]$CleanupLog,
        [Parameter(Mandatory = $true)][string[]]$ProfilePaths,
        [int]$RootPid = 0,
        [long]$RootCreateTime = 0,
        [int]$HostPid = 0
    )
    if ($Run -and $Run.Process -and -not $Run.Process.HasExited) {
        try {
            $Run.Process.Kill()
            $Run.Process.WaitForExit(5000) | Out-Null
            [void]$CleanupLog.Add('host:kill')
        } catch {
            [void]$CleanupLog.Add('host:kill-failed:' + $_.Exception.Message)
        }
    }
    $edges = Get-R1BEdgeProcesses -Context $Context -ProfilePaths $ProfilePaths -RootPid $RootPid -RootCreateTime $RootCreateTime -HostPid $HostPid
    try {
        Write-R1BJson -Path (Join-Path $Context.Evidence 'cleanup-identity.json') -Object ([pscustomobject]@{
            runId          = $Context.RunId
            phase          = $Context.Phase
            capturedAt     = (Get-Date).ToString('o')
            hostPid        = [int]$HostPid
            rootPid        = [int]$RootPid
            rootCreateTime = [int64]$RootCreateTime
            profilePaths   = @($ProfilePaths)
            snapshotOk     = [bool]$edges.Ok
            snapshotError  = [string]$edges.Error
            items          = @($edges.Items)
            eligible       = @($edges.Eligible)
            ineligible     = @($edges.Ineligible)
        })
        [void]$CleanupLog.Add('edge:identity-recorded:' + @($edges.Items).Count)
    } catch {
        [void]$CleanupLog.Add('edge:identity-record-failed:' + $_.Exception.Message)
    }
    if (-not $edges.Ok) {
        [void]$CleanupLog.Add('edge:snapshot-failed:' + $edges.Error)
        return
    }
    foreach ($e in @($edges.Eligible)) {
        try {
            Stop-Process -Id $e.Pid -Force -ErrorAction Stop
            [void]$CleanupLog.Add('edge:kill:' + $e.Pid)
        } catch {
            [void]$CleanupLog.Add('edge:kill-failed:' + $e.Pid + ':' + $_.Exception.Message)
        }
    }
    foreach ($e in @($edges.Ineligible)) {
        [void]$CleanupLog.Add('edge:ineligible-left:' + $e.Pid)
    }
}
