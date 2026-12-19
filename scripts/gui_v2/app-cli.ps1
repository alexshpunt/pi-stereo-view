param(
    [Parameter(Mandatory=$true)][string]$LaunchJson,
    [Parameter(ValueFromRemainingArguments=$true)][string[]]$AppArgs
)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$cfg = Get-Content -LiteralPath $LaunchJson -Raw | ConvertFrom-Json
foreach ($name in @('HERDR_APP_HOME','HC_SESSION','HC_SOCKET','HC_BIN','HC_NO_AUTOSTART','HC_NO_REGISTRY_ENV',
        'HERDR_CORE_DIRS','PI_CODING_AGENT_DIR','WSLENV','HERDR_RELEASES_URL','HERDR_TELEMETRY','HERDR_APP_LOG')) {
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}
$env:HERDR_APP_HOME = $cfg.appHome
$env:HC_SESSION = $cfg.session
$env:HC_NO_AUTOSTART = '1'
$env:HC_NO_REGISTRY_ENV = '1'
$env:HERDR_RELEASES_URL = 'http://127.0.0.1:9'
$env:HERDR_TELEMETRY = '0'
$env:HERDR_USAGE_SOURCE = 'windows'
$env:LOCALAPPDATA = $cfg.localAppData
$env:APPDATA = $cfg.roamingAppData
$env:USERPROFILE = $cfg.userProfile
$env:TEMP = $cfg.tempDir
$env:TMP = $cfg.tempDir
if ($cfg.testInput) { $env:HERDR_TEST_INPUT = '1' } else { Remove-Item Env:HERDR_TEST_INPUT -ErrorAction SilentlyContinue }

function Quote-Arg([string]$value) {
    if ($value -ne '' -and $value -notmatch '[\s"]') { return $value }
    return '"' + (($value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}

# `herdr-app.exe` is a GUI-subsystem image: PowerShell's `&` neither waits for it
# nor captures its pipes. Run the CLI through Process and wait for its real exit.
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = $cfg.exe
$psi.Arguments = ($AppArgs | ForEach-Object { Quote-Arg $_ }) -join ' '
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [Text.Encoding]::UTF8
$proc = [Diagnostics.Process]::Start($psi)
$outTask = $proc.StandardOutput.ReadToEndAsync()
$errTask = $proc.StandardError.ReadToEndAsync()
if (-not $proc.WaitForExit(90000)) {
    try { $proc.Kill() } catch { }
    [Console]::Error.Write("herdr-app CLI timed out after 90000 ms`n")
    exit 124
}
$stdout = $outTask.Result
$stderr = $errTask.Result
$code = $proc.ExitCode
if ($stdout) { [Console]::Out.Write($stdout) }
if ($stderr) { [Console]::Error.Write($stderr) }
exit $code
