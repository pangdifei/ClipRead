# R1-B P2: three exclusively held profile lockfiles must make every
# edgeLaunch() attempt fail, then LAUNCH_FATAL / exit=2, without writing config.
# This script is NOT executed by Stage A.

function Test-R1BLockBlocked {
    param([Parameter(Mandatory = $true)][string]$Path)
    [R1BWin32]::SetLastError(0)
    $probe = [R1BWin32]::CreateFileW(
        $Path, [uint32]2147483648, [uint32]0, [IntPtr]::Zero,
        [uint32]3, [uint32]0x80, [IntPtr]::Zero)
    $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $invalid = ($probe.ToInt64() -eq -1)
    $closeOk = $false
    $closeErr = 0
    if (-not $invalid) {
        [R1BWin32]::SetLastError(0)
        $closeOk = [bool][R1BWin32]::CloseHandle($probe)
        $closeErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    }
    return [pscustomobject]@{
        blocked    = [bool]($invalid -and ($err -eq 32))
        invalid    = [bool]$invalid
        error      = [int]$err
        apiOk      = [bool]$invalid
        closeOk    = [bool]$closeOk
        closeError = [int]$closeErr
    }
}

function Invoke-R1BP2 {
    param([Parameter(Mandatory = $true)]$Context)

    $checks = New-R1BCheckList
    $fail = $false
    $inconclusive = $false
    $run = $null
    $locks = @()
    $cleanupLog = New-Object System.Collections.ArrayList
    $probes = @()
    $probeSeq = 0
    $hostStartedAt = ''
    $hostCreationOk = $false
    $hostIdentity = $null
    $exceptionText = ''
    $configBefore = $null
    $configAfter = $null
    $realCfgBefore = $null
    $runParentBefore = @()
    $edgeBefore = $null
    $locksReady = $false
    $outputInfo = $null
    $logInfo = $null
    $tempAudit = $null
    $tempVerdictResult = $null
    $tempAfter = @()

    try {
        $realCfgBefore = Get-R1BRealConfigSnapshot
        $runParentBefore = Get-R1BRunParentSnapshot
        $edgeBefore = Get-R1BMsEdgeSnapshot
        Write-R1BJson -Path (Join-Path $Context.Evidence 'real-config-before.json') -Object $realCfgBefore
        Write-R1BJson -Path (Join-Path $Context.Evidence 'r1b-parent-before.json') -Object $runParentBefore
        if ($null -eq $edgeBefore) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'baseline msedge snapshot' -Ok $false -Detail 'Win32_Process snapshot failed'; $fail = $fail -or $chkFail
        } else {
            Write-R1BJson -Path (Join-Path $Context.Evidence 'msedge-before.json') -Object $edgeBefore
        }
        $tempAudit = Start-R1BTempAudit -Context $Context

        $profiles = @('EdgeProfile', 'EdgeProfile2', 'EdgeProfile3')
        foreach ($name in $profiles) {
            $dir = Join-Path $Context.LocalAppData ('ClipRead\' + $name)
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
            $lockPath = Join-Path $dir 'lockfile'
            Write-R1BTextNoBom -Path $lockPath -Text ''
            [R1BWin32]::SetLastError(0)
            $handle = [R1BWin32]::CreateFileW(
                $lockPath, [uint32]3221225472, [uint32]0, [IntPtr]::Zero,
                [uint32]4, [uint32]0x80, [IntPtr]::Zero)
            $openErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            $opened = ($handle.ToInt64() -ne -1)
            if ($opened) {
                $locks += [pscustomobject]@{ name = $name; path = $lockPath; handle = $handle; openedAt = (Get-Date).ToString('o') }
            }
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('lock open: ' + $name) -Ok $opened -Detail ('lastError=' + $openErr + ' path=' + $lockPath); $fail = $fail -or $chkFail
        }

        $locksReady = ($locks.Count -eq 3)
        if ($locksReady) {
            foreach ($l in $locks) {
                $p = Test-R1BLockBlocked -Path $l.path
                $probeSeq = $probeSeq + 1
                $probes += [pscustomobject]@{ seq = $probeSeq; at = (Get-Date).ToString('o'); time = 'before-launch'; name = $l.name; hostPid = 0; hostExited = $null; blocked = $p.blocked; error = $p.error; apiOk = $p.apiOk; closeOk = $p.closeOk; closeError = $p.closeError }
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('host-style probe before launch: ' + $l.name) -Ok $p.blocked -Detail ('error=' + $p.error); $fail = $fail -or $chkFail
            }
        } else {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'three profile locks ready' -Ok $false -Detail ('locks=' + $locks.Count); $fail = $fail -or $chkFail
        }
        Write-R1BJson -Path (Join-Path $Context.Evidence 'locks.json') -Object ([pscustomobject]@{ locks = @($locks | Select-Object name, path, openedAt); probes = $probes })

        $cfgDir = Join-Path $Context.AppData 'ClipRead'
        New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null
        $cfgPath = Join-Path $cfgDir 'config.json'
        Write-R1BTextNoBom -Path $cfgPath -Text '{ "r1bUnknown": "keep" }'
        $configBefore = [pscustomobject]@{ path = $cfgPath; exists = $true; sha256 = (Get-R1BSha256 -Path $cfgPath) }
        Write-R1BJson -Path (Join-Path $Context.Evidence 'config-before.json') -Object $configBefore
        if ($tempAudit) {
            $tempAudit.ConfigBefore = [pscustomobject]@{
                Path   = $cfgPath
                Exists = $true
                Sha256 = [string]$configBefore.sha256
                Error  = ''
            }
        }
        if ($tempAudit) {
            Complete-R1BTempAuditStage -Audit $tempAudit -Stage 'S0'
        }

        if ($locksReady) {
            $run = Start-R1BHost -Context $Context -ExePath $Context.BaselineExe
            $hostStartedAt = (Get-Date).ToString('o')
            $hostIdentity = Get-R1BHostInstanceIdentity -Run $run
            $hostCreationOk = [bool]$hostIdentity.CreationTimeOk
            $busyWait = Wait-R1BLogMatch -Path $Context.HostLog -Pattern 'PROFILE_BUSY ' -TimeoutSec 15
            $firstBusy = $busyWait.Match
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'first PROFILE_BUSY observed before exit' -Ok ([bool]$busyWait.Ok) -Detail ('timedOut=' + $busyWait.TimedOut + ' readFailures=' + $busyWait.ReadFailures + ' readError=' + $busyWait.ReadError); $fail = $fail -or $chkFail
            if ($firstBusy) {
                $busyLine = [string]$busyWait.Line
                $hostExitedAtProbe = $run.Process.HasExited
                $probeSeq = $probeSeq + 1
                $probes += [pscustomobject]@{
                    seq = $probeSeq; at = (Get-Date).ToString('o');
                    time = 'during-launch-after-first-busy'; busyLine = $busyLine;
                    hostPid = [int]$run.Process.Id; hostStartedAt = $hostStartedAt;
                    hostExitedAtProbe = [bool]$hostExitedAtProbe
                }
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'during-launch probe before host exit' -Ok (-not $hostExitedAtProbe) -Detail ('hostExitedAtProbe=' + $hostExitedAtProbe); $fail = $fail -or $chkFail
                foreach ($l in $locks) {
                    $p = Test-R1BLockBlocked -Path $l.path
                    $probeSeq = $probeSeq + 1
                    $probes += [pscustomobject]@{ seq = $probeSeq; at = (Get-Date).ToString('o'); time = 'during-launch'; name = $l.name; hostPid = [int]$run.Process.Id; hostExited = [bool]$run.Process.HasExited; blocked = $p.blocked; error = $p.error; apiOk = $p.apiOk; closeOk = $p.closeOk; closeError = $p.closeError }
                    $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('host-style probe during launch: ' + $l.name) -Ok $p.blocked -Detail ('error=' + $p.error); $fail = $fail -or $chkFail
                }
            }

            $exited = Wait-R1BHostExit -Run $run -TimeoutSec 40
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host exited within 40s' -Ok ([bool]$exited) -Detail ('pid=' + $run.Process.Id); $fail = $fail -or $chkFail
            if ($exited) {
                $exitCode = $run.Process.ExitCode
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host exit code 2' -Ok ([int]$exitCode -eq 2) -Detail ('exit=' + $exitCode); $fail = $fail -or $chkFail
            }

            foreach ($l in $locks) {
                $p = Test-R1BLockBlocked -Path $l.path
                $probeSeq = $probeSeq + 1
                $probes += [pscustomobject]@{ seq = $probeSeq; at = (Get-Date).ToString('o'); time = 'after-exit-before-release'; name = $l.name; hostPid = [int]$run.Process.Id; hostExited = [bool]$run.Process.HasExited; blocked = $p.blocked; error = $p.error; apiOk = $p.apiOk; closeOk = $p.closeOk; closeError = $p.closeError }
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('host-style probe after exit: ' + $l.name) -Ok $p.blocked -Detail ('error=' + $p.error); $fail = $fail -or $chkFail
            }
            Write-R1BJson -Path (Join-Path $Context.Evidence 'locks.json') -Object ([pscustomobject]@{ hostPid = [int]$run.Process.Id; hostStartedAt = $hostStartedAt; locks = @($locks | Select-Object name, path, openedAt); probes = $probes })

            if ($tempAudit) {
                Enter-R1BTempAuditStage -Audit $tempAudit -Stage 'S_residual'
                $earlyEdge = Get-R1BEdgeProcesses -Context $Context -ProfilePaths (Get-R1BProfilePaths -Context $Context)
                $hostPidValue = [int]$run.Process.Id
                Save-R1BTempProcessSample -Audit $tempAudit -Context $Context -Label 'after-host-exit' -HostPid $hostPidValue -RootPid 0 -EdgeSnapshot $earlyEdge | Out-Null
            }

            $logInfo = Get-R1BLogInfo -Path $Context.HostLog
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host.log readable and complete' -Ok ([bool]$logInfo.Ok) -Detail $logInfo.Error; $fail = $fail -or $chkFail
            if ($logInfo.Ok) {
                $busy = ([regex]::Matches($logInfo.Text, 'PROFILE_BUSY ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                $failLaunch = ([regex]::Matches($logInfo.Text, 'LAUNCH_FAIL ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                $fatal = ([regex]::Matches($logInfo.Text, 'LAUNCH_FATAL ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                $tryCount = ([regex]::Matches($logInfo.Text, 'LAUNCH_TRY ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                $okCount = ([regex]::Matches($logInfo.Text, 'LAUNCH_OK ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'PROFILE_BUSY count = 9' -Ok ($busy -eq 9) -Detail ('count=' + $busy); $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'LAUNCH_FAIL count = 3' -Ok ($failLaunch -eq 3) -Detail ('count=' + $failLaunch); $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'LAUNCH_FATAL count = 1' -Ok ($fatal -eq 1) -Detail ('count=' + $fatal); $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'LAUNCH_TRY count = 0' -Ok ($tryCount -eq 0) -Detail ('count=' + $tryCount); $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'LAUNCH_OK count = 0' -Ok ($okCount -eq 0) -Detail ('count=' + $okCount); $fail = $fail -or $chkFail
            }
        }

        $configAfter = [pscustomobject]@{ path = $cfgPath; exists = (Test-Path -LiteralPath $cfgPath -PathType Leaf); sha256 = (Get-R1BSha256 -Path $cfgPath) }
        Write-R1BJson -Path (Join-Path $Context.Evidence 'config-after.json') -Object $configAfter
        $sameCfg = ($configBefore.exists -eq $configAfter.exists) -and ($configBefore.sha256 -eq $configAfter.sha256)
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'config SHA256 unchanged' -Ok $sameCfg -Detail ($configBefore.sha256 + ' -> ' + $configAfter.sha256); $fail = $fail -or $chkFail
        if ($configAfter.exists) {
            $body = Get-Content -LiteralPath $cfgPath -Raw
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'unknown config field preserved' -Ok ($body.IndexOf('r1bUnknown') -ge 0) -Detail $cfgPath; $fail = $fail -or $chkFail
        }

        Start-Sleep -Seconds 10
        $edgeAfter = Get-R1BEdgeProcesses -Context $Context -ProfilePaths (Get-R1BProfilePaths -Context $Context)
        if (-not $edgeAfter.Ok) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'edge residual snapshot after 10s' -Ok $false -Detail $edgeAfter.Error; $fail = $fail -or $chkFail
        } else {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'no temp-profile Edge residual after 10s' -Ok (@($edgeAfter.Items).Count -eq 0) -Detail ('count=' + @($edgeAfter.Items).Count); $fail = $fail -or $chkFail
        }
        if ($tempAudit) {
            try { Complete-R1BTempAuditStage -Audit $tempAudit -Stage 'S_residual' } catch { $tempAudit.Error = $tempAudit.Error + ' residual-stage: ' + $_.Exception.Message }
        }

        $realCfgAfter = Get-R1BRealConfigSnapshot
        Write-R1BJson -Path (Join-Path $Context.Evidence 'real-config-after.json') -Object $realCfgAfter
        $sameReal = ($realCfgBefore.Exists -eq $realCfgAfter.Exists) -and ($realCfgBefore.Sha256 -eq $realCfgAfter.Sha256)
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'real user config unchanged' -Ok $sameReal -Detail ($realCfgBefore.Sha256 + ' -> ' + $realCfgAfter.Sha256); $fail = $fail -or $chkFail

        $parentAfter = Get-R1BRunParentSnapshot
        Write-R1BJson -Path (Join-Path $Context.Evidence 'r1b-parent-after.json') -Object $parentAfter
        $parentBeforeNames = @($runParentBefore | ForEach-Object { $_.Name })
        $newRuns = @($parentAfter | Where-Object { $parentBeforeNames -notcontains $_.Name -and $_.Name -ne $Context.RunId })
        if ($newRuns.Count -gt 0) {
            $inconclusive = $true
            Write-R1BJson -Path (Join-Path $Context.Evidence 'r1b-parent-new-entries.json') -Object $newRuns
        }
    } catch {
        $exceptionText = $_.Exception.Message
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'P2 exception' -Ok $false -Detail $exceptionText; $fail = $fail -or $chkFail
    } finally {
        $profilePaths = Get-R1BProfilePaths -Context $Context
        $hostPidForCleanup = 0
        try { if ($run) { $hostPidForCleanup = [int]$run.Process.Id } } catch { }
        if ($tempAudit) {
            try { Enter-R1BTempAuditStage -Audit $tempAudit -Stage 'S_cleanup' } catch { $tempAudit.Error = $tempAudit.Error + ' cleanup-enter: ' + $_.Exception.Message }
        }
        if ($run) { Stop-R1BHostCleanup -Run $run -Context $Context -CleanupLog $cleanupLog -ProfilePaths $profilePaths -RootPid 0 -RootCreateTime 0 -HostPid $hostPidForCleanup | Out-Null }

        if ($run) { $outputInfo = Save-R1BHostOutput -Context $Context -Run $run }
        if ($outputInfo) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'stdout captured completely' -Ok ([bool]($outputInfo.StdoutOk -and $outputInfo.SavedOk)) -Detail ($outputInfo.StdoutError + ' ' + $outputInfo.SaveError); $fail = $fail -or $chkFail
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'stderr captured completely' -Ok ([bool]($outputInfo.StderrOk -and $outputInfo.SavedOk)) -Detail ($outputInfo.StderrError + ' ' + $outputInfo.SaveError); $fail = $fail -or $chkFail
        }
        foreach ($l in $locks) {
            try {
                if ($l.handle -and $l.handle.ToInt64() -ne -1) {
                    [R1BWin32]::SetLastError(0)
                    $closed = [R1BWin32]::CloseHandle($l.handle)
                    $closeErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
                    if ($closed) {
                        [void]$cleanupLog.Add('lock:release:' + $l.name)
                    } else {
                        [void]$cleanupLog.Add('lock:release-failed:' + $l.name + ':lastError=' + $closeErr)
                        $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('lock release: ' + $l.name) -Ok $false -Detail ('lastError=' + $closeErr); $fail = $fail -or $chkFail
                    }
                }
            } catch {
                [void]$cleanupLog.Add('lock:release-failed:' + $l.name + ':' + $_.Exception.Message)
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('lock release: ' + $l.name) -Ok $false -Detail $_.Exception.Message; $fail = $fail -or $chkFail
            }
        }
        foreach ($l in $locks) {
            $after = Test-R1BLockBlocked -Path $l.path
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name ('lock released/unblocked: ' + $l.name) -Ok (-not $after.blocked) -Detail ('error=' + $after.error); $fail = $fail -or $chkFail
        }
        if ($tempAudit) {
            try { Complete-R1BTempAuditStage -Audit $tempAudit -Stage 'S_cleanup' } catch { $tempAudit.Error = $tempAudit.Error + ' cleanup-complete: ' + $_.Exception.Message }
        }
        $forced = @($cleanupLog | Where-Object { $_ -like 'host:kill' -or $_ -like 'edge:kill*' })
        if ($forced.Count -gt 0) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'no force cleanup used' -Ok $false -Detail ($forced -join '; '); $fail = $fail -or $chkFail
        }
        $cleanupErrors = @($cleanupLog | Where-Object { $_ -match 'failed|ineligible-left' })
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'cleanup completed without unresolved errors' -Ok ($cleanupErrors.Count -eq 0) -Detail ($cleanupErrors -join '; '); $fail = $fail -or $chkFail
        Write-R1BJson -Path (Join-Path $Context.Evidence 'locks.json') -Object ([pscustomobject]@{ locks = @($locks | Select-Object name, path, openedAt); probes = $probes; cleanup = @($cleanupLog) })

        $tempAfter = Get-R1BTempTopLevelSnapshot

        if ($tempAudit) {
            $finalHostPid = 0
            $finalHostState = ''
            $finalHostStateOk = $false
            $finalHostIdentity = 'Missing'
            if ($run) {
                $finalHostPid = [int]$run.Process.Id
                $finalHostStateInfo = [R1BWin32]::GetProcessState([uint32]$finalHostPid)
                $finalHostState = [string]$finalHostStateInfo.State
                $finalHostStateOk = [bool]($finalHostState -ne 'Unknown')
                if ($hostCreationOk) { $finalHostIdentity = 'Known' }
            }
            $finalRootIdentity = 'Missing'
            $finalRootStateText = ''
            $finalRootStateOk = $false
            $logFinal = Get-R1BLogInfo -Path $Context.HostLog
            if ($logFinal.Ok) {
                $okFinal = ([regex]::Matches([string]$logFinal.Text, 'LAUNCH_OK ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                $fatalFinal = ([regex]::Matches([string]$logFinal.Text, 'LAUNCH_FATAL ', [System.Text.RegularExpressions.RegexOptions]::Multiline)).Count
                if ($okFinal -eq 0 -and $fatalFinal -ge 1) {
                    $finalRootIdentity = 'NotCreated'
                    $finalRootStateText = 'NotCreated'
                    $finalRootStateOk = $true
                }
            }
            try {
                $tempAudit = Complete-R1BFinalResidual -Context $Context -Audit $tempAudit -HostIdentity $hostIdentity `
                    -HostPid $finalHostPid -HostState $finalHostState -HostStateOk $finalHostStateOk -HostIdentityState $finalHostIdentity `
                    -RootPid 0 -RootState $finalRootStateText -RootStateOk $finalRootStateOk -RootIdentityState $finalRootIdentity `
                    -RootCreateTime 0 -RootCreateTimeOk $false
            } catch {
                $tempAudit.Error = $tempAudit.Error + ' final-residual: ' + $_.Exception.Message
            }
            $residualDone = ($tempAudit.StageState['S_residual'].State -eq 'COMPLETED')
            $cleanupDone = ($tempAudit.StageState['S_cleanup'].State -eq 'COMPLETED')
            if ($residualDone -and $cleanupDone) {
                try { Enter-R1BTempAuditStage -Audit $tempAudit -Stage 'S_final' } catch { $tempAudit.Error = $tempAudit.Error + ' final-enter: ' + $_.Exception.Message }
                $tempAudit = Complete-R1BTempAudit -Context $Context -Audit $tempAudit -GlobalAfter $tempAfter
            } else {
                $tempAudit.TempVerdict = 'INCONCLUSIVE'
                if ($tempAudit.Monitor) { try { $tempAudit.MonitorStop = $tempAudit.Monitor.Stop() } catch { } }
            }
            $tempVerdictResult = Add-R1BTempVerdictCheck -Checks $checks -TempVerdict $tempAudit.TempVerdict -Audit $tempAudit
            $fail = $fail -or [bool]$tempVerdictResult.Failed
            $inconclusive = $inconclusive -or [bool]$tempVerdictResult.Inconclusive
        }

        $status = Get-R1BOverallStatus -Checks $checks -Inconclusive $inconclusive -Failed $fail
        $logBytes = 0
        if ($logInfo) { $logBytes = [int64]$logInfo.Bytes }
        $tempStages = @()
        if ($tempAudit) { $tempStages = @(Get-R1BTempStagesCompleted -Audit $tempAudit) }
        $result = [pscustomobject]@{
            test            = 'P2'
            runId           = $Context.RunId
            status          = $status
            pageSignal      = 'N/A'
            baselineExe     = $Context.BaselineExe
            baselineSha     = $Context.BaselineSha256
            checks          = @($checks)
            probes          = @($probes)
            cleanup         = @($cleanupLog)
            output          = $outputInfo
            logBytes        = $logBytes
            tempVerdict     = if ($tempAudit) { [string]$tempAudit.TempVerdict } else { 'INCONCLUSIVE' }
            tempAudit       = [pscustomobject]@{
                A1 = if ($tempAudit) { $tempAudit.A1 } else { $null }
                A2 = if ($tempAudit) { $tempAudit.A2 } else { $null }
                A3 = if ($tempAudit) { $tempAudit.A3 } else { $null }
                A4 = if ($tempAudit) { $tempAudit.A4 } else { $null }
                A5 = if ($tempAudit) { $tempAudit.A5 } else { $null }
                A6 = if ($tempAudit) { $tempAudit.A6 } else { $null }
            }
            stagesCompleted = @($tempStages)
            exception       = $exceptionText
            completedAt     = (Get-Date).ToString('o')
        }
        Save-R1BResult -Context $Context -Result $result | Out-Null
        Write-Output $result
    }
}
