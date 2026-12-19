param(
    [Parameter(Mandatory=$true)][string]$Pids,
    [Parameter(Mandatory=$true)][int]$Seconds,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
$targets = @($Pids.Split(',') | ForEach-Object { [int]$_.Trim() } | Where-Object { $_ -gt 0 })
$started = [DateTime]::UtcNow
$result = [ordered]@{
    ok = $true
    supported = $false
    error = $null
    startedAt = $started.ToString('o')
    samples = @()
}
try {
    $counter = Get-Counter -Counter '\GPU Engine(*)\Utilization Percentage' -SampleInterval 1 -MaxSamples $Seconds
    $result.supported = $true
    $samples = @()
    foreach ($set in $counter) {
        $at = $set.Timestamp.ToString('o')
        $row = [ordered]@{ at = $at; pids = [ordered]@{} }
        foreach ($pidValue in $targets) {
            $values = @()
            foreach ($sample in $set.CounterSamples) {
                if ($sample.Path -match "pid_${pidValue}_") { $values += [double]$sample.CookedValue }
            }
            $row.pids["$pidValue"] = [ordered]@{
                engines = $values.Count
                sumPercent = ($values | Measure-Object -Sum).Sum
                maxPercent = ($values | Measure-Object -Maximum).Maximum
            }
        }
        $samples += $row
    }
    $result.samples = $samples
} catch {
    $result.error = $_.Exception.Message
}
$result.finishedAt = [DateTime]::UtcNow.ToString('o')
$result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Out -Encoding utf8
Write-Output ("BENCH_GPU_OK supported=" + $result.supported)
