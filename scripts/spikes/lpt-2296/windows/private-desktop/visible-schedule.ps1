param(
    [Parameter(Mandatory=$true)][ValidatePattern('^lpt-2296-win-vis[a-z0-9-]{0,20}$')][string]$Id,
    [Parameter(Mandatory=$true)][ValidateSet('start','stop')][string]$Operation
)
# Like schedule.ps1, but the driver runs on the VISIBLE desktop of the interactive session (no private desktop): only for the
# real-input step of the window spike. The caller must hold the desktop lock (desktop-lock.sh) from start to stop.
$ErrorActionPreference = 'Stop'
$existing = Get-ScheduledTask -TaskName $Id -TaskPath '\' -ErrorAction SilentlyContinue
if ($Operation -eq 'stop') {
    if (!$existing) { 'Absent'; exit 0 }
    if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $Id -TaskPath '\' }
    Unregister-ScheduledTask -TaskName $Id -TaskPath '\' -Confirm:$false
    'Removed'
    exit 0
}
if ($existing) { throw 'Run ID already used' }
$configPath = Join-Path $PSScriptRoot "$Id.config.json"
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
if (!$config.visible) { throw 'The config must say "visible": true' }
$arguments = "-u ""$($config.driver)"" --run-id $Id --config ""$configPath"""
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$action = New-ScheduledTaskAction -Execute $config.python -Argument $arguments
$null = Register-ScheduledTask -TaskName $Id -TaskPath '\' -Action $action -Principal $principal -Settings $settings
Start-ScheduledTask -TaskName $Id -TaskPath '\'
$Id
