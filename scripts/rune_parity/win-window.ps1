param(
    [Parameter(Mandatory=$true)][long]$Hwnd,
    [Parameter(Mandatory=$true)][int]$Width,
    [Parameter(Mandatory=$true)][int]$Height,
    [int]$WaitMs = 500,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ParityWindow {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    public static int[] Resize(IntPtr h, int w, int hgt) {
        SetWindowPos(h, IntPtr.Zero, 0, 0, w, hgt, 0x0002 | 0x0004 | 0x0010);
        RECT c, r;
        GetClientRect(h, out c);
        GetWindowRect(h, out r);
        return new int[] { c.Right - c.Left, c.Bottom - c.Top, r.Right - r.Left, r.Bottom - r.Top };
    }
}
'@
$null = [ParityWindow]::SetProcessDPIAware()
$dims = [ParityWindow]::Resize([IntPtr]$Hwnd, $Width, $Height)
if ($WaitMs -gt 0) { Start-Sleep -Milliseconds $WaitMs }
[ordered]@{
    ok = $true
    clientWidth = $dims[0]
    clientHeight = $dims[1]
    windowWidth = $dims[2]
    windowHeight = $dims[3]
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding utf8
Write-Output "PARITY_WINDOW_OK"
