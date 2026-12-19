param(
    [Parameter(Mandatory=$true)][string]$Pids,
    [Parameter(Mandatory=$true)][double]$Seconds,
    [int]$IntervalMs = 100,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
$targets = @($Pids.Split(',') | ForEach-Object { [int]$_.Trim() } | Where-Object { $_ -gt 0 })
$samples = @()
$started = [DateTime]::UtcNow
$deadline = $started.AddSeconds($Seconds)
while ([DateTime]::UtcNow -lt $deadline) {
    $at = [DateTime]::UtcNow.ToString('o')
    $row = [ordered]@{ at = $at; pids = [ordered]@{} }
    foreach ($pidValue in $targets) {
        try {
            $p = [System.Diagnostics.Process]::GetProcessById($pidValue)
            $cpuMs = $p.TotalProcessorTime.TotalMilliseconds
            $ws = $p.WorkingSet64
            $priv = $p.PrivateMemorySize64
            $row.pids["$pidValue"] = [ordered]@{ cpuMs = $cpuMs; workingSetBytes = $ws; privateBytes = $priv }
        } catch {
            $row.pids["$pidValue"] = $null
        }
    }
    $samples += $row
    Start-Sleep -Milliseconds $IntervalMs
}
$finished = [DateTime]::UtcNow
[ordered]@{
    ok = $true
    startedAt = $started.ToString('o')
    finishedAt = $finished.ToString('o')
    elapsedMs = ($finished - $started).TotalMilliseconds
    pids = $targets
    samples = $samples
} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Out -Encoding utf8
Write-Output "BENCH_METRICS_OK samples=$($samples.Count)"
