param(
    [Parameter(Mandatory=$true)][string]$Mode,
    [Parameter(Mandatory=$true)][long]$Hwnd,
    [int]$Notches = 0,
    [int]$IntervalMs = 15,
    [int]$Delta = 120,
    [int]$WheelX = 0,
    [int]$WheelY = 0,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ParityInput {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll", SetLastError=true)]
    public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    public static bool PostMove(IntPtr h, int x, int y) {
        IntPtr lp = new IntPtr(((y & 0xffff) << 16) | (x & 0xffff));
        return PostMessageW(h, 0x0200, IntPtr.Zero, lp);
    }
    public static bool PostWheel(IntPtr h, int x, int y, int delta) {
        POINT p = new POINT { X = x, Y = y };
        ClientToScreen(h, ref p);
        IntPtr w = new IntPtr((delta << 16) & unchecked((int)0xffff0000));
        IntPtr lp = new IntPtr(((p.Y & 0xffff) << 16) | (p.X & 0xffff));
        return PostMessageW(h, 0x020A, w, lp);
    }
    public static bool PostWheelPair(IntPtr h, int mx, int x, int y, int delta) {
        if (!PostMove(h, mx, y)) return false;
        if (!PostMove(h, x, y)) return false;
        return PostWheel(h, x, y, delta);
    }
}
'@
$null = [ParityInput]::SetProcessDPIAware()
$h = [IntPtr]$Hwnd
$sent = 0
$mx = [Math]::Max(1, $WheelX - 1)
for ($i = 0; $i -lt $Notches; $i++) {
    if (-not [ParityInput]::PostWheelPair($h, $mx, $WheelX, $WheelY, $Delta)) { throw "PostMessage wheel pair failed" }
    $sent++
    if ($IntervalMs -gt 0) { Start-Sleep -Milliseconds $IntervalMs }
}
[ordered]@{ ok = $true; mode = $Mode; notches = $sent; delta = $Delta } |
    ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding utf8
Write-Output "PARITY_INPUT_OK notches=$sent"
