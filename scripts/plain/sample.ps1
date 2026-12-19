$ErrorActionPreference = 'Stop'
$app = Get-Process -Id ([int](Get-Content -LiteralPath "$PSScriptRoot\app.pid"))
$clock = [Diagnostics.Stopwatch]::StartNew()
$before = $app.TotalProcessorTime.TotalMilliseconds
while (!$app.WaitForExit(500)) {
    $app.Refresh()
    $after = $app.TotalProcessorTime.TotalMilliseconds
    $cpu = ($after - $before) * 100 / $clock.Elapsed.TotalMilliseconds
    $clock.Restart()
    $before = $after
    @{ cpu=$cpu; ram=[math]::Round($app.WorkingSet64 / 1MB) } | ConvertTo-Json -Compress
}
