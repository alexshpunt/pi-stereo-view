param(
    [Parameter(Mandatory=$true)][ValidatePattern('^lpt-2296-win-[a-z0-9-]{1,30}$')][string]$Id
)
$ErrorActionPreference = 'Stop'
$result = [ordered]@{ id=$Id; windowsSession=[Diagnostics.Process]::GetCurrentProcess().SessionId }
try {
    $config = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot "$Id.config.json") | ConvertFrom-Json
    Add-Type -LiteralPath (Join-Path $PSScriptRoot 'PrivateDesktop.cs')
    $argv = "-u ""$($config.driver)"" --run-id $Id --config ""$(Join-Path $PSScriptRoot "$Id.config.json")"""
    $result.code = [PrivateDesktop]::Run($Id, $config.python, $argv, $PSScriptRoot, 1400000)
} catch {
    $result.code = 1
    $result.error = "$($_ | Out-String)$($_.ScriptStackTrace)"
} finally {
    $path = Join-Path $PSScriptRoot "$Id.result.json"
    [IO.File]::WriteAllText("$path.tmp", ($result | ConvertTo-Json -Depth 6))
    [IO.File]::Move("$path.tmp", $path)
}
exit $result.code
