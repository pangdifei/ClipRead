# R1-B driver (P1 / P2 only in Stage A harness).
# Product mode only: <BaselineExe> <webRoot> <outDir>, no mode flag.
# This script is NOT executed by Stage A; P1/P2 execution needs separate authorization.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('P1', 'P2')]
    [string]$Phase,

    [Parameter(Mandatory = $true)]
    [string]$BaselineExe,

    [string]$RunId
)

$ErrorActionPreference = 'Stop'
$script:R1BApprovedCommit = 'a6a195daf00e4a854ba2028f524d1d7ff371d782'
$script:R1BApprovedSha256 = '90CBFD35043E972D4762FD239B0095EBCAF2D598955BCD748F4BF3B805259B80'
$script:R1BRepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$script:R1BHarnessRoot = $PSScriptRoot

. (Join-Path $PSScriptRoot 'lib\R1B.Interop.ps1')
. (Join-Path $PSScriptRoot 'lib\R1B.Env.ps1')
. (Join-Path $PSScriptRoot 'lib\R1B.Host.ps1')
. (Join-Path $PSScriptRoot 'lib\R1B.Evidence.ps1')
. (Join-Path $PSScriptRoot 'lib\R1B.TempAudit.ps1')
. (Join-Path $PSScriptRoot 'cases\P1-WmClose.ps1')
. (Join-Path $PSScriptRoot 'cases\P2-ProfileLock.ps1')

$context = $null
try {
    $realConfigBefore = Get-R1BRealConfigSnapshot
    $tempBefore = Get-R1BTempTopLevelSnapshot
    $runParentBefore = Get-R1BRunParentSnapshot

    $context = New-R1BContext -Phase $Phase -RunId $RunId
    Initialize-R1BContext -Context $context

    $resolved = Resolve-R1BBaselineExe -Path $BaselineExe -RepoRoot $script:R1BRepoRoot -ExpectedSha256 $script:R1BApprovedSha256
    $context.BaselineExe = $resolved.Path
    $context.BaselineSha256 = $resolved.Sha256

    Save-R1BPreRunManifest -Context $context -RepoRoot $script:R1BRepoRoot -HarnessRoot $script:R1BHarnessRoot -RealConfigBefore $realConfigBefore -TempBefore $tempBefore.Items -TempBeforeMeta $tempBefore -RunParentBefore $runParentBefore -ExpectedCommit $script:R1BApprovedCommit | Out-Null

    $result = $null
    switch ($Phase) {
        'P1' { $result = Invoke-R1BP1 -Context $context }
        'P2' { $result = Invoke-R1BP2 -Context $context }
    }

    $status = 'FAIL'
    if ($result -and $result.status) { $status = [string]$result.status }
    if ($status -notin @('PASS', 'FAIL', 'INCONCLUSIVE')) {
        $host.UI.WriteErrorLine("unknown result status: " + $status)
        exit 1
    }
    Write-Output ("R1-B " + $Phase + " " + $status + " runId=" + $context.RunId + " evidence=" + $context.Evidence)
    if ($status -eq 'PASS') { exit 0 }
    if ($status -eq 'INCONCLUSIVE') { exit 2 }
    exit 1
} catch {
    $message = $_.Exception.Message
    $host.UI.WriteErrorLine($Phase + " failed: " + $message)
    if ($context) {
        $pageSignal = 'MISSING'
        if ($Phase -eq 'P2') { $pageSignal = 'N/A' }
        $errorResult = [pscustomobject]@{
            test        = $Phase
            runId       = $context.RunId
            status      = 'FAIL'
            pageSignal  = $pageSignal
            exception   = $message
            completedAt = (Get-Date).ToString('o')
        }
        try {
            Save-R1BResult -Context $context -Result $errorResult | Out-Null
        } catch {
            $host.UI.WriteErrorLine("EVIDENCE SAVE FAILED after test failure: " + $_.Exception.Message)
            exit 3
        }
    }
    exit 1
}
