param(
    [Parameter(Mandatory=$true)][string]$Mode,
    [Parameter(Mandatory=$true)][long]$Hwnd,
    [int]$X = 0,
    [int]$Y = 0,
    [int]$ClickX = 0,
    [int]$ClickY = 0,
    [int]$DelayMs = 0,
    [int]$Notches = 0,
    [int]$IntervalMs = 60,
    [int]$Delta = 120,
    [int]$WheelX = 0,
    [int]$WheelY = 0,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BenchInput {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, UIntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    public static void RealClick(IntPtr h, int x, int y) {
        POINT p = new POINT { X = x, Y = y };
        ClientToScreen(h, ref p);
        SetCursorPos(p.X, p.Y);
        System.Threading.Thread.Sleep(40);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(30);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }
    public static void RealWheel(IntPtr h, int x, int y, int delta) {
        POINT p = new POINT { X = x, Y = y };
        ClientToScreen(h, ref p);
        SetCursorPos(p.X, p.Y);
        System.Threading.Thread.Sleep(40);
        mouse_event(0x0800, 0, 0, unchecked((uint)(delta & 0xffff)), UIntPtr.Zero);
    }
    public static bool Click(IntPtr h, int x, int y) {
        IntPtr lp = new IntPtr(((y & 0xffff) << 16) | (x & 0xffff));
        bool ok = PostMessage(h, 0x0200, new UIntPtr(0), lp);
        ok &= PostMessage(h, 0x0201, new UIntPtr(1), lp);
        System.Threading.Thread.Sleep(30);
        ok &= PostMessage(h, 0x0202, new UIntPtr(0), lp);
        return ok;
    }
    public static bool Wheel(IntPtr h, int x, int y, int delta) {
        POINT p = new POINT { X = x, Y = y };
        ClientToScreen(h, ref p);
        uint w = (uint)((delta << 16) & 0xffff0000);
        IntPtr lp = new IntPtr(((p.Y & 0xffff) << 16) | (p.X & 0xffff));
        return PostMessage(h, 0x020A, new UIntPtr(w), lp);
    }
}
'@
function NowIso { return [DateTime]::UtcNow.ToString('o') }
$null = [BenchInput]::SetProcessDPIAware()
$h = [IntPtr]$Hwnd
$events = @()
$result = [ordered]@{
    ok = $true
    mode = $Mode
    hwnd = $Hwnd
    startedAt = NowIso
    events = $events
}
if ($Mode -eq 'click' -or $Mode -eq 'clickwheel') {
    $at = NowIso
    $ok = [BenchInput]::Click($h, $ClickX, $ClickY)
    $events += [ordered]@{ action = 'left-click'; x = $ClickX; y = $ClickY; at = $at; ok = $ok }
    if (-not $ok) { throw "PostMessage click failed" }
    if ($Mode -eq 'clickwheel' -and $DelayMs -gt 0) { Start-Sleep -Milliseconds $DelayMs }
}
if ($Mode -eq 'wheel' -or $Mode -eq 'clickwheel') {
    $at = NowIso
    $events += [ordered]@{ action = 'wheel-start'; x = $WheelX; y = $WheelY; delta = $Delta; notches = $Notches; intervalMs = $IntervalMs; at = $at }
    for ($i = 0; $i -lt $Notches; $i++) {
        if ($i -gt 0 -and $IntervalMs -gt 0) { Start-Sleep -Milliseconds $IntervalMs }
        if (-not [BenchInput]::Wheel($h, $WheelX, $WheelY, $Delta)) { throw "PostMessage wheel failed" }
    }
    $events += [ordered]@{ action = 'wheel-end'; at = NowIso }
}
if ($Mode -eq 'realclick') {
    $at = NowIso
    [BenchInput]::RealClick($h, $ClickX, $ClickY)
    $events += [ordered]@{ action = 'real-left-click'; x = $ClickX; y = $ClickY; at = $at; ok = $true }
}
if ($Mode -eq 'realwheel') {
    $at = NowIso
    $events += [ordered]@{ action = 'real-wheel-start'; x = $WheelX; y = $WheelY; delta = $Delta; notches = $Notches; intervalMs = $IntervalMs; at = $at }
    for ($i = 0; $i -lt $Notches; $i++) {
        if ($i -gt 0 -and $IntervalMs -gt 0) { Start-Sleep -Milliseconds $IntervalMs }
        [BenchInput]::RealWheel($h, $WheelX, $WheelY, $Delta)
    }
    $events += [ordered]@{ action = 'real-wheel-end'; at = NowIso }
}
$result.finishedAt = NowIso
$result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Out -Encoding utf8
Write-Output ("BENCH_INPUT_OK mode=" + $Mode)
