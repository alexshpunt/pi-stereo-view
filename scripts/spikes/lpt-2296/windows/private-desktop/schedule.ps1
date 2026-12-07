param(
    [Parameter(Mandatory=$true)][ValidatePattern('^lpt-2296-win-[a-z0-9-]{1,30}$')][string]$Id,
    [Parameter(Mandatory=$true)][ValidateSet('start','stop')][string]$Operation
)
# Registers (start) or removes (stop) the scheduled task that runs one native window-spike run on a private desktop of the
# interactive session. The task runs launch.vbs -> runner.ps1 -> PrivateDesktop.Run -> driver.py. Nothing here touches the visible desktop.
$ErrorActionPreference = 'Stop'
$existing = Get-ScheduledTask -TaskName $Id -TaskPath '\' -ErrorAction SilentlyContinue
$script = Join-Path $PSScriptRoot 'launch.vbs'
$hostImage = Join-Path $env:SystemRoot 'System32\wscript.exe'
$arguments = "//B //Nologo ""$script"" $Id"
if ($Operation -eq 'stop') {
    if (!$existing) { 'Absent'; exit 0 }
    if ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Execute -ne $hostImage -or $existing.Actions[0].Arguments -cne $arguments) {
        throw 'Refusing to touch a task without the exact run action'
    }
    if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $Id -TaskPath '\' }
    Unregister-ScheduledTask -TaskName $Id -TaskPath '\' -Confirm:$false
    'Removed'
    exit 0
}
if ($existing -or (Test-Path -LiteralPath (Join-Path $PSScriptRoot "$Id.result.json"))) { throw 'Run ID already used' }
if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot "$Id.config.json"))) { throw 'Missing run config' }
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 25) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$action = New-ScheduledTaskAction -Execute $hostImage -Argument $arguments
$null = Register-ScheduledTask -TaskName $Id -TaskPath '\' -Action $action -Principal $principal -Settings $settings
Start-ScheduledTask -TaskName $Id -TaskPath '\'
$Id
