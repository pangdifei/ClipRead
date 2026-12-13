# ClipRead Stage 0.1 — 集成测试驱动
# 用法: powershell -File run-tests.ps1 [-TimeoutSec 480]
param([int]$TimeoutSec = 480)

$root = "C:\py--projects\ClipRead\stage01"
$exe  = "$root\host\build\Release\stage01_host.exe"
$out  = "$root\out"

if (-not (Test-Path $exe)) { Write-Output "BUILD MISSING: $exe"; exit 1 }

# 清理上一次输出（保留目录）；带重试——上一轮的句柄可能尚未释放
if (Test-Path $out) {
    for ($i = 1; $i -le 5; $i++) {
        $err = @()
        Get-ChildItem $out -Force | ForEach-Object {
            try { Remove-Item $_.FullName -Recurse -Force -ErrorAction Stop }
            catch { $err += $_.Name }
        }
        if ($err.Count -eq 0) { break }
        Write-Output "clean attempt ${i}: locked = $($err -join ', ')"
        Start-Sleep -Seconds 2
    }
}
New-Item -ItemType Directory -Force -Path $out | Out-Null

# 预置剪贴板（页面 RPC clipboard.getText 会读取并比对）。
# 期望值放在 UTF-8 文本文件中读取，避免 PowerShell 5.1 对无 BOM 脚本的编码误读。
# 外部程序可能在测试期间覆盖剪贴板：等待循环逐秒监控并记录、被改则立即重设。
$expectedClip = (Get-Content "$PSScriptRoot\clipboard-expected.txt" -Encoding UTF8 -Raw).TrimEnd("`r", "`n")
Set-Clipboard -Value $expectedClip
$clipLog = @()
$clipLog += "$(Get-Date -Format 'HH:mm:ss.fff') PRESET ok=$($(Get-Clipboard) -eq $expectedClip)"
Write-Output "clipboard preset, verify = $($clipLog[-1])"

# 启动宿主（重定向控制台输出）
$p = Start-Process -FilePath $exe `
     -ArgumentList "`"$root\web`"", "`"$out`"" `
     -PassThru `
     -RedirectStandardOutput "$out\console.txt" `
     -RedirectStandardError "$out\console-err.txt"
Write-Output "host pid=$($p.Id)"

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while (-not $p.HasExited -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 1
    $v = Get-Clipboard
    if ($v -is [array]) { $v = $v[0] }
    if ($v -ne $expectedClip) {
        # 诊断：记录比较瞬间两侧的类型与长度，定位“值相同却判不等”的原因
        $vType = if ($null -eq $v) { "null" } else { $v.GetType().FullName }
        $vLen = if ($null -eq $v) { -1 } else { $v.Length }
        $diag = "vType=$vType vLen=$vLen aLen=$($expectedClip.Length) cne=$($v -cne $expectedClip) strCne=$([string]$v -cne [string]$expectedClip)"
        $clipLog += "$(Get-Date -Format 'HH:mm:ss.fff') CHANGED -> '$v' | $diag"
        try {
            Set-Clipboard -Value $expectedClip -ErrorAction Stop
            $clipLog += "$(Get-Date -Format 'HH:mm:ss.fff') RESET ok=$($(Get-Clipboard) -eq $expectedClip)"
        } catch {
            $clipLog += "$(Get-Date -Format 'HH:mm:ss.fff') SET-FAIL: $($_.Exception.Message)"
        }
    }
}
$clipLog += "$(Get-Date -Format 'HH:mm:ss.fff') FINAL value='$(Get-Clipboard)'"
$clipLog | Set-Content "$out\clipboard-log.txt" -Encoding UTF8
Write-Output "clipboard monitor entries = $($clipLog.Count)"

if (-not $p.HasExited) {
    Write-Output "TIMEOUT: host still running, killing"
    Stop-Process -Id $p.Id -Force
    Start-Sleep -Seconds 2
    # 清理宿主可能残留的 Edge 会话进程（仅本会话 profile 目录）
    Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
        Where-Object { $_.CommandLine -like "*clipread-stage01-profile*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Output "cleanup done"
    exit 2
}

Write-Output "host exit code = $($p.ExitCode)"
Write-Output "--- out files ---"
Get-ChildItem $out -File | Select-Object Name, Length | Format-Table -AutoSize

# 残留检查：本会话 profile 的 Edge 进程必须为 0
$leftover = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
    Where-Object { $_.CommandLine -like "*clipread-stage01-profile*" })
Write-Output "leftover session edge processes = $($leftover.Count)"

exit $p.ExitCode
