param([Parameter(Mandatory=$true)][string]$Spec)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BenchLaunch {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFO {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    public delegate bool EnumWin(IntPtr h, IntPtr p);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcess(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] public static extern uint ResumeThread(IntPtr t);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWin cb, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    public static IntPtr Largest(uint target) {
        IntPtr best = IntPtr.Zero; long bestArea = -1;
        EnumWindows((h, l) => {
            uint pid; GetWindowThreadProcessId(h, out pid);
            if (pid != target || !IsWindowVisible(h)) return true;
            RECT r; if (!GetWindowRect(h, out r)) return true;
            long area = (long)(r.R - r.L) * (r.B - r.T);
            if (area > bestArea) { bestArea = area; best = h; }
            return true;
        }, IntPtr.Zero);
        return best;
    }
}
'@
function Quote-Arg([string]$value) {
    if ($value -ne '' -and $value -notmatch '[\s"]') { return $value }
    return '"' + (($value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}
$cfg = Get-Content -LiteralPath $Spec -Raw | ConvertFrom-Json
if ($cfg.env) {
    foreach ($prop in $cfg.env.PSObject.Properties) {
        if ($null -eq $prop.Value) { Remove-Item ("Env:" + $prop.Name) -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($prop.Name, [string]$prop.Value) }
    }
}
$argText = (@($cfg.args) | Where-Object { $_ -ne $null } | ForEach-Object { Quote-Arg ([string]$_) }) -join ' '
$launchAt = [DateTime]::UtcNow
if ($argText -ne '') {
    $proc = Start-Process -FilePath ([string]$cfg.exe) -ArgumentList $argText -WorkingDirectory ([string]$cfg.cwd) -PassThru
} else {
    $proc = Start-Process -FilePath ([string]$cfg.exe) -WorkingDirectory ([string]$cfg.cwd) -PassThru
}
$appPid = $proc.Id
$pmProc = Start-Process -FilePath ([string]$cfg.presentMon) -ArgumentList @('--process_id', "$appPid", '--output_file', [string]$cfg.csv, '--timed', "$($cfg.timedSeconds)", '--no_console_stats', '--date_time', '--v1_metrics', '--session_name', [string]$cfg.session, '--terminate_on_proc_exit') -PassThru -WindowStyle Hidden
$pmStartedAt = [DateTime]::UtcNow
$resumeAt = $launchAt
$firstWindowAt = $null
$hwnd = [IntPtr]::Zero
while ([DateTime]::UtcNow -lt $launchAt.AddMilliseconds([int]$cfg.afterSeconds * 1000)) {
    if ($hwnd -eq [IntPtr]::Zero) {
        $cand = [BenchLaunch]::Largest([uint32]$appPid)
        if ($cand -ne [IntPtr]::Zero) { $hwnd = $cand; $firstWindowAt = [DateTime]::UtcNow }
    }
    Start-Sleep -Milliseconds 50
}
if (-not $pmProc.HasExited) { [void]$pmProc.WaitForExit(3000) }
if (-not $pmProc.HasExited) { try { $pmProc.Kill() } catch {} }
try { Stop-Process -Id $appPid -Force -ErrorAction SilentlyContinue } catch {}
$firstWindowMs = $null
if ($firstWindowAt) { $firstWindowMs = ($firstWindowAt - $launchAt).TotalMilliseconds }
[ordered]@{
    ok = $true
    pid = $appPid
    hwnd = $hwnd.ToInt64()
    launchAt = $launchAt.ToString('o')
    pmStartedAt = $pmStartedAt.ToString('o')
    resumeAt = $launchAt.ToString('o')
    firstWindowAt = if ($firstWindowAt) { $firstWindowAt.ToString('o') } else { $null }
    firstWindowMs = $firstWindowMs
    finishedAt = [DateTime]::UtcNow.ToString('o')
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath ([string]$cfg.out) -Encoding utf8
Write-Output "BENCH_LAUNCH_OK pid=$appPid"
