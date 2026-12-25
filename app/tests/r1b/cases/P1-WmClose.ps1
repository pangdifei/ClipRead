# R1-B P1: verify the real Edge root window can be closed with WM_CLOSE,
# and that the Host exits naturally. This script is NOT executed by Stage A.

function Invoke-R1BP1 {
    param([Parameter(Mandatory = $true)]$Context)

    $checks = New-R1BCheckList
    $fail = $false
    $inconclusive = $false
    $run = $null
    $rootPid = 0
    $rootCreateTime = 0
    $profilePath = ''
    $selected = $null
    $action = [ordered]@{ method = 'WM_CLOSE'; at = (Get-Date).ToString('o') }
    $cleanupLog = New-Object System.Collections.ArrayList
    $windowRows = @()
    $beforeEdges = $null
    $realCfgBefore = $null
    $runParentBefore = @()
    $exceptionText = ''
    $outputInfo = $null
    $logInfo = $null
    $tempAudit = $null
    $tempVerdictResult = $null
    $tempAfter = @()
    $hostInfo = $null
    $rootTimes = $null
    $hostIdentity = $null

    try {
        $realCfgBefore = Get-R1BRealConfigSnapshot
        $runParentBefore = Get-R1BRunParentSnapshot
        $beforeEdges = Get-R1BMsEdgeSnapshot
        Write-R1BJson -Path (Join-Path $Context.Evidence 'real-config-before.json') -Object $realCfgBefore
        Write-R1BJson -Path (Join-Path $Context.Evidence 'r1b-parent-before.json') -Object $runParentBefore
        if ($null -eq $beforeEdges) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'baseline msedge snapshot' -Ok $false -Detail 'Win32_Process snapshot failed'; $fail = $fail -or $chkFail
        } else {
            Write-R1BJson -Path (Join-Path $Context.Evidence 'msedge-before.json') -Object $beforeEdges
        }
        $tempAudit = Start-R1BTempAudit -Context $Context

        $templatePath = Join-Path $PSScriptRoot '..\fixture\index.template.html'
        $template = Get-Content -LiteralPath $templatePath -Raw -ErrorAction Stop
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'fixture uses nonce placeholder' -Ok ($template.IndexOf('__CLIPREAD_NONCE__') -ge 0) -Detail $templatePath; $fail = $fail -or $chkFail
        $html = $template.Replace('__R1B_RUNID__', $Context.RunId).Replace('__R1B_MODE__', 'P1').Replace('__R1B_EXPECTED__', '{}')
        Write-R1BTextNoBom -Path (Join-Path $Context.Web 'index.html') -Text $html
        if ($tempAudit) { Complete-R1BTempAuditStage -Audit $tempAudit -Stage 'S0' }

        $run = Start-R1BHost -Context $Context -ExePath $Context.BaselineExe
        $hostIdentity = Get-R1BHostInstanceIdentity -Run $run
        $hostInfo = Get-R1BHostProcessInfo -Run $run
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host process createTime available' -Ok ([bool]$hostInfo.CreationTimeOk) -Detail ('pid=' + $hostInfo.Pid + ' errorCode=' + $hostInfo.ErrorCode); $fail = $fail -or $chkFail

        $portWait = Wait-R1BLogMatch -Path $Context.HostLog -Pattern 'SERVER listening on http://127\.0\.0\.1:(\d+)' -TimeoutSec 20
        $portMatch = $portWait.Match
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host listening log' -Ok ([bool]$portWait.Ok) -Detail ('timedOut=' + $portWait.TimedOut + ' readFailures=' + $portWait.ReadFailures + ' readError=' + $portWait.ReadError); $fail = $fail -or $chkFail
        $port = 0
        if ($portMatch) { $port = [int]$portMatch.Groups[1].Value }

        $launchWait = Wait-R1BLogMatch -Path $Context.HostLog -Pattern 'LAUNCH_OK[^\r\n]*pid=(\d+)[^\r\n]*profile=([^\r\n]+)' -TimeoutSec 30
        $launchMatch = $launchWait.Match
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'LAUNCH_OK with root pid/profile' -Ok ([bool]$launchWait.Ok) -Detail ('timedOut=' + $launchWait.TimedOut + ' readFailures=' + $launchWait.ReadFailures + ' readError=' + $launchWait.ReadError); $fail = $fail -or $chkFail
        if ($launchMatch) {
            $rootPid = [int]$launchMatch.Groups[1].Value
            $profilePath = $launchMatch.Groups[2].Value.Trim()
            $action.rootPid = $rootPid
            $action.profilePath = $profilePath
        }

        $readyPattern = '/r1b/' + [regex]::Escape($Context.RunId) + '/ready'
        $readyWait = Wait-R1BLogMatch -Path $Context.HostLog -Pattern $readyPattern -TimeoutSec 20
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'fixture ready signal' -Ok ([bool]$readyWait.Ok) -Detail ('timedOut=' + $readyWait.TimedOut + ' readFailures=' + $readyWait.ReadFailures + ' readError=' + $readyWait.ReadError); $fail = $fail -or $chkFail

        if ($port -gt 0) {
            try {
                $http = Get-R1BHttpRoot -Port $port
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'HTTP GET / status 200' -Ok ([int]$http.StatusCode -eq 200) -Detail $http.StatusLine; $fail = $fail -or $chkFail
                $csp = ''
                if ($http.Headers.ContainsKey('content-security-policy')) { $csp = [string]$http.Headers['content-security-policy'] }
                $scriptNonce = [regex]::Match($http.Body, '<script[^>]*nonce="([^"]+)"')
                $cspNonce = [regex]::Match($csp, "'nonce-([^']+)'")
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'nonce placeholder replaced' -Ok ($http.Body.IndexOf('__CLIPREAD_NONCE__') -lt 0) -Detail 'GET /'; $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'script nonce present' -Ok $scriptNonce.Success -Detail $csp; $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'CSP nonce present' -Ok $cspNonce.Success -Detail $csp; $fail = $fail -or $chkFail
                if ($scriptNonce.Success -and $cspNonce.Success) {
                    $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'script/CSP nonce match' -Ok ($scriptNonce.Groups[1].Value -eq $cspNonce.Groups[1].Value) -Detail ($scriptNonce.Groups[1].Value + ' / ' + $cspNonce.Groups[1].Value); $fail = $fail -or $chkFail
                }
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'CSP forbids unsafe-inline' -Ok ($csp.IndexOf('unsafe-inline') -lt 0) -Detail $csp; $fail = $fail -or $chkFail
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'CSP connect-src present' -Ok ($csp.IndexOf('connect-src') -ge 0) -Detail $csp; $fail = $fail -or $chkFail
                Write-R1BTextNoBom -Path (Join-Path $Context.Evidence 'http-root.txt') -Text ($http.StatusLine + "`r`n" + $csp + "`r`n`r`n" + $http.Body)
            } catch {
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'GET / nonce probe' -Ok $false -Detail $_.Exception.Message; $fail = $fail -or $chkFail
            }
        }

        if ($rootPid -gt 0) {
            $rootTimes = [R1BWin32]::GetProcessTimesByPid([uint32]$rootPid)
            if ($rootTimes.Ok) { $rootCreateTime = [int64]$rootTimes.Creation }
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root createTime available' -Ok ([bool]$rootTimes.Ok) -Detail ('pid=' + $rootPid + ' errorCode=' + $rootTimes.ErrorCode); $fail = $fail -or $chkFail
            if ($rootTimes.Ok -and $hostInfo.CreationTimeOk) {
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root createTime after host' -Ok ([int64]$rootTimes.Creation -gt [int64]$hostInfo.CreationFileTime) -Detail ('root=' + $rootTimes.Creation + ' host=' + $hostInfo.CreationFileTime); $fail = $fail -or $chkFail
            }
            $parentInfo = Get-R1BProcessParentInfo -ProcessId $rootPid
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root parent query succeeded' -Ok ([bool]$parentInfo.Ok) -Detail ('errorCode=' + $parentInfo.ErrorCode); $fail = $fail -or $chkFail
            if ($parentInfo.Ok) {
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root parent is host' -Ok ([int]$parentInfo.ParentPid -eq [int]$hostInfo.Pid) -Detail ('parent=' + $parentInfo.ParentPid + ' host=' + $hostInfo.Pid); $fail = $fail -or $chkFail
            }
            $cmdInfo = Get-R1BProcessCommandLineInfo -ProcessId $rootPid
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root command line query succeeded' -Ok ([bool]$cmdInfo.Ok) -Detail ('errorCode=' + $cmdInfo.ErrorCode); $fail = $fail -or $chkFail
            if ($cmdInfo.Ok) {
                $exactProfileOk = $false
                if ($profilePath) {
                    $exactProfileOk = Test-R1BProfileCommandLine -CommandLine $cmdInfo.CommandLine -ProfilePaths @($profilePath)
                }
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root command uses exact run profile' -Ok $exactProfileOk -Detail $cmdInfo.CommandLine; $fail = $fail -or $chkFail
            }
            $validProfile = $false
            foreach ($vp in @(Get-R1BProfilePaths -Context $Context)) {
                if ($vp -ieq $profilePath) { $validProfile = $true }
            }
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'reported profile belongs to this run' -Ok $validProfile -Detail $profilePath; $fail = $fail -or $chkFail
            $baselineRoot = @()
            if ($null -ne $beforeEdges) {
                $baselineRoot = @($beforeEdges | Where-Object { [int]$_.Pid -eq [int]$rootPid })
            }
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root not in pre-launch baseline' -Ok ($baselineRoot.Count -eq 0) -Detail ('baselineMatches=' + $baselineRoot.Count); $fail = $fail -or $chkFail

            if ($tempAudit) {
                $launchEdge = Get-R1BEdgeProcesses -Context $Context -ProfilePaths @($profilePath) -RootPid $rootPid -RootCreateTime $rootCreateTime -HostPid $hostInfo.Pid
                Save-R1BTempProcessSample -Audit $tempAudit -Context $Context -Label 'after-launch' -HostPid $hostInfo.Pid -RootPid $rootPid -EdgeSnapshot $launchEdge | Out-Null
            }

            $enum = [R1BWin32]::GetTopLevelWindowsResult()
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'EnumWindows succeeded' -Ok ([bool]$enum.EnumOk) -Detail ('errorCode=' + $enum.ErrorCode); $fail = $fail -or $chkFail
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'window enumeration complete' -Ok ([bool]$enum.Complete) -Detail ('count=' + @($enum.Windows).Count); $fail = $fail -or $chkFail
            $allWins = @($enum.Windows)
            $windowRows = @($allWins | Where-Object { [uint32]$_.Pid -eq [uint32]$rootPid } | ForEach-Object {
                [pscustomobject]@{
                    hwnd    = ('0x' + $_.Hwnd.ToInt64().ToString('X'))
                    pid     = [int]$_.Pid
                    pidOk   = [bool]$_.PidOk
                    title   = $_.Title
                    class   = $_.ClassName
                    visible = [bool]$_.Visible
                    rectOk  = [bool]$_.RectOk
                    left    = $_.Left
                    top     = $_.Top
                    right   = $_.Right
                    bottom  = $_.Bottom
                }
            })
            Write-R1BJson -Path (Join-Path $Context.Evidence 'windows.json') -Object $windowRows

            if ($enum.EnumOk -and $enum.Complete) {
                $candidates = @($allWins | Where-Object {
                    ([uint32]$_.Pid -eq [uint32]$rootPid) -and $_.PidOk -and $_.Visible -and
                    $_.Title -and ($_.Title.IndexOf($Context.RunId, [System.StringComparison]::Ordinal) -ge 0)
                })
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'exactly one root window with full runId' -Ok ($candidates.Count -eq 1) -Detail ('candidates=' + $candidates.Count); $fail = $fail -or $chkFail
                if ($candidates.Count -eq 1) {
                    $selected = $candidates[0]
                    $action.hwnd = ('0x' + $selected.Hwnd.ToInt64().ToString('X'))
                    $action.windowPid = [int]$selected.Pid
                    $action.title = $selected.Title
                    $action.class = $selected.ClassName
                    $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root window class' -Ok ($selected.ClassName -eq 'Chrome_WidgetWin_1') -Detail $selected.ClassName; $fail = $fail -or $chkFail
                }
            }

            if ($null -ne $selected) {
                [R1BWin32]::SetLastError(0)
                $sent = [R1BWin32]::PostMessage($selected.Hwnd, [uint32]0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
                $postErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
                $action.postMessageReturn = [bool]$sent
                $action.postMessageError = [int]$postErr
                $action.sentAt = (Get-Date).ToString('o')
                $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'PostMessage(WM_CLOSE) returned true' -Ok ([bool]$sent) -Detail ('lastError=' + $postErr); $fail = $fail -or $chkFail

                if ($sent) {
                    $windowGone = Wait-R1BWindowGone -Hwnd $selected.Hwnd -TimeoutSec 20
                    $rootState = Wait-R1BProcessExit -ProcessId $rootPid -TimeoutSec 20
                    $hostExited = Wait-R1BHostExit -Run $run -TimeoutSec 20
                    $action.windowGone = [bool]$windowGone
                    $action.rootExitState = [string]$rootState
                    $action.hostExited = [bool]$hostExited
                    $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'target HWND destroyed' -Ok ([bool]$windowGone) -Detail ('hwnd=' + $action.hwnd); $fail = $fail -or $chkFail
                    $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'root PID explicitly exited' -Ok ($rootState -eq 'Exited') -Detail ('state=' + $rootState + ' pid=' + $rootPid); $fail = $fail -or $chkFail
                    $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host exited within 20s' -Ok ([bool]$hostExited) -Detail ('pid=' + $hostInfo.Pid); $fail = $fail -or $chkFail
                    if ($hostExited) {
                        $exitCode = $run.Process.ExitCode
                        $action.hostExitCode = [int]$exitCode
                        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host exit code 0' -Ok ([int]$exitCode -eq 0) -Detail ('exit=' + $exitCode); $fail = $fail -or $chkFail
                    }
                }
            }
        }

        $logInfo = Get-R1BLogInfo -Path $Context.HostLog
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'host.log readable and complete' -Ok ([bool]$logInfo.Ok) -Detail $logInfo.Error; $fail = $fail -or $chkFail
        $logText = $logInfo.Text
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'EXIT edge-window-closed log' -Ok ($logText -match 'EXIT reason=edge-window-closed') -Detail 'host.log'; $fail = $fail -or $chkFail
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'CLEANUP rootDead=true' -Ok ($logText -match '"rootDead"\s*:\s*true') -Detail 'host.log'; $fail = $fail -or $chkFail
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'CLEANUP residual=0' -Ok ($logText -match '"residual"\s*:\s*0') -Detail 'host.log'; $fail = $fail -or $chkFail
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'no INTEGRATION DONE (not test mode)' -Ok ($logText.IndexOf('INTEGRATION DONE') -lt 0) -Detail 'host.log'; $fail = $fail -or $chkFail
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'no CLIP_MSG (not test mode)' -Ok ($logText.IndexOf('CLIP_MSG') -lt 0) -Detail 'host.log'; $fail = $fail -or $chkFail

        if ($tempAudit) { Enter-R1BTempAuditStage -Audit $tempAudit -Stage 'S_residual' }
        Start-Sleep -Seconds 10
        $residualProfiles = @()
        if ($profilePath) { $residualProfiles = @($profilePath) } else { $residualProfiles = Get-R1BProfilePaths -Context $Context }
        $edgeAfter = Get-R1BEdgeProcesses -Context $Context -ProfilePaths $residualProfiles -RootPid $rootPid -RootCreateTime $rootCreateTime -HostPid $hostInfo.Pid
        if (-not $edgeAfter.Ok) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'edge residual snapshot after 10s' -Ok $false -Detail $edgeAfter.Error; $fail = $fail -or $chkFail
        } else {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'no temp-profile Edge residual after 10s' -Ok (@($edgeAfter.Items).Count -eq 0) -Detail ('count=' + @($edgeAfter.Items).Count + ' ineligible=' + @($edgeAfter.Ineligible).Count); $fail = $fail -or $chkFail
        }
        if ($tempAudit) {
            Save-R1BTempProcessSample -Audit $tempAudit -Context $Context -Label 'after-10s-observation' -HostPid $hostInfo.Pid -RootPid $rootPid -EdgeSnapshot $edgeAfter | Out-Null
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
        $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'P1 exception' -Ok $false -Detail $exceptionText; $fail = $fail -or $chkFail
    } finally {
        $profilePaths = Get-R1BProfilePaths -Context $Context
        $hostPidForCleanup = 0
        try { if ($run) { $hostPidForCleanup = [int]$run.Process.Id } } catch { }
        if ($tempAudit) {
            try { Enter-R1BTempAuditStage -Audit $tempAudit -Stage 'S_cleanup' } catch { $tempAudit.Error = $tempAudit.Error + ' cleanup-enter: ' + $_.Exception.Message }
        }
        if ($run) {
            Stop-R1BHostCleanup -Run $run -Context $Context -CleanupLog $cleanupLog -ProfilePaths $profilePaths -RootPid $rootPid -RootCreateTime $rootCreateTime -HostPid $hostPidForCleanup | Out-Null
        }
        if ($run) { $outputInfo = Save-R1BHostOutput -Context $Context -Run $run }
        if ($outputInfo) {
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'stdout captured completely' -Ok ([bool]($outputInfo.StdoutOk -and $outputInfo.SavedOk)) -Detail ($outputInfo.StdoutError + ' ' + $outputInfo.SaveError); $fail = $fail -or $chkFail
            $chkFail = Add-R1BCheckFailed -Checks $checks -Name 'stderr captured completely' -Ok ([bool]($outputInfo.StderrOk -and $outputInfo.SavedOk)) -Detail ($outputInfo.StderrError + ' ' + $outputInfo.SaveError); $fail = $fail -or $chkFail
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
        Write-R1BJson -Path (Join-Path $Context.Evidence 'action.json') -Object $action

        $tempAfter = Get-R1BTempTopLevelSnapshot

        if ($tempAudit) {
            $finalHostPid = 0
            $finalHostState = ''
            $finalHostStateOk = $false
            $finalHostIdentity = 'Missing'
            if ($hostInfo) {
                $finalHostPid = [int]$hostInfo.Pid
                $finalHostStateInfo = [R1BWin32]::GetProcessState([uint32]$finalHostPid)
                $finalHostState = [string]$finalHostStateInfo.State
                $finalHostStateOk = [bool]($finalHostState -ne 'Unknown')
                if ($hostInfo.CreationTimeOk) { $finalHostIdentity = 'Known' }
            }
            $finalRootStateText = ''
            $finalRootStateOk = $false
            $finalRootIdentity = 'Missing'
            if ($rootPid -gt 0) {
                $finalRootStateInfo = [R1BWin32]::GetProcessState([uint32]$rootPid)
                $finalRootStateText = [string]$finalRootStateInfo.State
                $finalRootStateOk = [bool]($finalRootStateText -ne 'Unknown')
                if ($rootTimes -and $rootTimes.Ok) { $finalRootIdentity = 'Known' }
            }
            try {
                $tempAudit = Complete-R1BFinalResidual -Context $Context -Audit $tempAudit -HostIdentity $hostIdentity `
                    -HostPid $finalHostPid -HostState $finalHostState -HostStateOk $finalHostStateOk -HostIdentityState $finalHostIdentity `
                    -RootPid $rootPid -RootState $finalRootStateText -RootStateOk $finalRootStateOk -RootIdentityState $finalRootIdentity `
                    -RootCreateTime $rootCreateTime -RootCreateTimeOk ([bool]($rootCreateTime -gt 0))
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
        $pageSignal = 'MISSING'
        if ($checks | Where-Object { $_.name -eq 'fixture ready signal' -and $_.ok }) { $pageSignal = 'ready' }
        $logBytes = 0
        if ($logInfo) { $logBytes = [int64]$logInfo.Bytes }
        $tempStages = @()
        if ($tempAudit) { $tempStages = @(Get-R1BTempStagesCompleted -Audit $tempAudit) }
        $result = [pscustomobject]@{
            test            = 'P1'
            runId           = $Context.RunId
            status          = $status
            pageSignal      = $pageSignal
            baselineExe     = $Context.BaselineExe
            baselineSha     = $Context.BaselineSha256
            checks          = @($checks)
            action          = $action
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

