param(
    [Parameter(Mandatory=$true)][string]$LaunchJson
)
$ErrorActionPreference = 'Stop'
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

# `herdr-app.exe` is a GUI-subsystem image: PowerShell's `&` does not wait for
# it or capture its output. Run CLI probes through Process with redirected pipes.
function Invoke-HerdrApp([string[]]$CliArgs, [int]$TimeoutMs = 5000) {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $cfg.exe
    $psi.Arguments = ($CliArgs | ForEach-Object { Quote-Arg $_ }) -join ' '
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $proc = [Diagnostics.Process]::Start($psi)
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    if (-not $proc.WaitForExit($TimeoutMs)) {
        try { $proc.Kill() } catch { }
        return @{ code = 124; stdout = ''; stderr = "timeout after $TimeoutMs ms" }
    }
    $code = $proc.ExitCode
    return @{ code = $code; stdout = $outTask.Result; stderr = $errTask.Result }
}

New-Item -ItemType Directory -Force -Path $cfg.appHome, $cfg.localAppData, $cfg.roamingAppData, $cfg.userProfile, $cfg.tempDir | Out-Null
$proc = Start-Process -FilePath $cfg.exe -WorkingDirectory $cfg.workDir -PassThru
Set-Content -LiteralPath $cfg.pidFile -Value $proc.Id -Encoding ascii
$statusFile = $cfg.statusFile
$ok = $false
$lastError = ''
for ($i = 0; $i -lt 80; $i++) {
    if ($proc.HasExited) { break }
    $probe = Invoke-HerdrApp @('status') 5000
    $text = $probe.stdout.Trim()
    if ($probe.code -eq 0 -and $text) {
        try {
            $parsed = $text | ConvertFrom-Json
            $errors = @()
            if ($parsed.PSObject.Properties['errors'] -and $parsed.errors) { $errors = @($parsed.errors) }
            $layoutOk = (-not $cfg.expectedLayout) -or ($parsed.layout -eq $cfg.expectedLayout)
            if ($layoutOk -and $errors.Count -eq 0) {
                Set-Content -LiteralPath $statusFile -Value $text -Encoding utf8
                $ok = $true
                break
            }
            if ($errors.Count -gt 0) {
                $lastError = "errors=" + ($errors -join '; ')
            } else {
                $lastError = "layout=$($parsed.layout) expected=$($cfg.expectedLayout)"
            }
        } catch {
            $lastError = "invalid status JSON: $($_.Exception.Message)"
        }
    } else {
        $lastError = "exit=$($probe.code) stdout=$($probe.stdout.Trim()) stderr=$($probe.stderr.Trim())"
    }
    if ($i -eq 0) { Write-Output ("status_probe=" + $lastError) }
    Start-Sleep -Milliseconds 250
}
if (!$ok) {
    Write-Output ("APP_START_FAILED pid={0} exited={1} last_error={2}" -f $proc.Id, $proc.HasExited, $lastError)
    if ($proc.HasExited) { Write-Output ("exit_code=" + $proc.ExitCode) }
    exit 1
}
Write-Output ("APP_STARTED pid=" + $proc.Id + " status=" + $statusFile)
