param(
    [Parameter(Mandatory=$true)][string]$ArtifactDir,
    [Parameter(Mandatory=$true)][string]$Fixtures,
    [Parameter(Mandatory=$true)][string]$OutDir
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RendererWindowProbe {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT pt);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    public static IntPtr Largest(uint target) {
        IntPtr best = IntPtr.Zero; long bestArea = -1;
        EnumWindows((h, l) => {
            uint pid; GetWindowThreadProcessId(h, out pid);
            if (pid != target || !IsWindowVisible(h)) return true;
            RECT c; if (!GetClientRect(h, out c)) return true;
            long area = (long)(c.Right - c.Left) * (c.Bottom - c.Top);
            if (area > bestArea) { bestArea = area; best = h; }
            return true;
        }, IntPtr.Zero);
        return best;
    }
}
'@
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$results = @()
foreach ($engine in @(
    @{ key = 'rune'; exe = 'lpt3057-rune.exe'; title = 'Rune'; args = @('--fixtures-dir', $Fixtures, '--session', (Join-Path $Fixtures 'renderer-notes.jsonl'), '--scenario', 'history', '--speed', '80') },
    @{ key = 'gpui'; exe = 'lpt3057-gpui.exe'; title = 'GPUI'; args = @('--fixtures-dir', $Fixtures, '--session', (Join-Path $Fixtures 'renderer-notes.jsonl'), '--scenario', 'history', '--speed', '80') }
)) {
    $path = Join-Path $ArtifactDir $engine.exe
    if (!(Test-Path -LiteralPath $path)) { throw "Missing executable: $path" }
    $sha = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    $stdout = Join-Path $OutDir ($engine.key + '-stdout.log')
    $stderr = Join-Path $OutDir ($engine.key + '-stderr.log')
    $p = Start-Process -FilePath $path -ArgumentList $engine.args -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    $handle = [IntPtr]::Zero
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($p.HasExited) { throw "$($engine.exe) exited before showing a window (code $($p.ExitCode))" }
        $candidate = [RendererWindowProbe]::Largest([uint32]$p.Id)
        if ($candidate -ne [IntPtr]::Zero) {
            $cr = New-Object RendererWindowProbe+RECT
            [RendererWindowProbe]::GetClientRect($candidate, [ref]$cr) | Out-Null
            if (($cr.Right - $cr.Left) -ge 400 -and ($cr.Bottom - $cr.Top) -ge 300) { $handle = $candidate; break }
        }
        Start-Sleep -Milliseconds 250
    }
    if ($handle -eq [IntPtr]::Zero) {
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        throw "$($engine.exe) did not show a normal-sized window in 45 seconds"
    }
    [RendererWindowProbe]::SetForegroundWindow($handle) | Out-Null
    Start-Sleep -Seconds 4
    $p.Refresh()
    if ($p.HasExited) { throw "$($engine.exe) exited after showing a window (code $($p.ExitCode))" }
    $title = $p.MainWindowTitle
    $rect = New-Object RendererWindowProbe+RECT
    [RendererWindowProbe]::GetClientRect($handle, [ref]$rect) | Out-Null
    $pt = New-Object RendererWindowProbe+POINT
    [RendererWindowProbe]::ClientToScreen($handle, [ref]$pt) | Out-Null
    $width = [Math]::Max(1, $rect.Right - $rect.Left)
    $height = [Math]::Max(1, $rect.Bottom - $rect.Top)
    $rect.Left = $pt.X; $rect.Top = $pt.Y; $rect.Right = $pt.X + $width; $rect.Bottom = $pt.Y + $height
    $png = Join-Path $OutDir ($engine.key + '.png')
    $bmp = New-Object System.Drawing.Bitmap($width, $height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
    $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
    $sampled = New-Object 'System.Collections.Generic.HashSet[int]'
    $nonBlack = 0
    for ($y = 0; $y -lt $height; $y += [Math]::Max(1, [int]($height / 80))) {
        for ($x = 0; $x -lt $width; $x += [Math]::Max(1, [int]($width / 120))) {
            $c = $bmp.GetPixel($x, $y)
            $rgb = ($c.R -shl 16) -bor ($c.G -shl 8) -bor $c.B
            [void]$sampled.Add($rgb)
            if ($rgb -ne 0) { $nonBlack++ }
        }
    }
    $g.Dispose(); $bmp.Dispose()
    $results += [ordered]@{
        engine = $engine.key
        executable = $path
        sha256 = $sha
        renderer = $(if ($engine.key -eq 'rune') { 'Rune native Windows (rune-paint/Win32)' } else { 'GPUI native Windows (gpui_platform_windows)' })
        pid = $p.Id
        windowTitle = $title
        windowTitleMatches = ($title -like "*$($engine.title)*")
        windowBounds = @($rect.Left, $rect.Top, $width, $height)
        screenshot = $png
        screenshotBytes = (Get-Item -LiteralPath $png).Length
        sampledColors = $sampled.Count
        sampledNonBlack = $nonBlack
        privateMemoryBytes = $p.PrivateMemorySize64
        selfcheck = $(if (Test-Path (Join-Path $ArtifactDir ($engine.exe + '-selfcheck.txt'))) { (Get-Content -LiteralPath (Join-Path $ArtifactDir ($engine.exe + '-selfcheck.txt')) -Raw).Trim() } else { '' })
        os = [Environment]::OSVersion.VersionString
        is64BitProcess = [Environment]::Is64BitProcess
    }
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
}
$results | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $OutDir 'renderers-evidence.json') -Encoding utf8
Write-Output ('RENDERERS_VERIFIED count=' + $results.Count + ' json=' + (Join-Path $OutDir 'renderers-evidence.json'))
