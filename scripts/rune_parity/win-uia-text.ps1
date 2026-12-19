param(
    [Parameter(Mandatory=$true)][long]$Hwnd,
    [Parameter(Mandatory=$true)][string]$Marker,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
# Synthetic-only text-presence proof: UIA read only, no OS input, numeric output only.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
if ($null -eq $root) { throw "window element unavailable" }
$cond = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Text)
$els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$nonempty = 0
$blank = 0
$chars = 0
$markerCount = 0
for ($i = 0; $i -lt $els.Count; $i++) {
    $name = $els.Item($i).Current.Name
    if ([string]::IsNullOrEmpty($name)) {
        $blank++
    } else {
        $nonempty++
        $chars += $name.Length
        $idx = $name.IndexOf($Marker, [System.StringComparison]::Ordinal)
        while ($idx -ge 0) {
            $markerCount++
            $idx = $name.IndexOf($Marker, $idx + $Marker.Length, [System.StringComparison]::Ordinal)
        }
    }
}
$result = [ordered]@{
    ok = $true
    text_nodes = $els.Count
    nonempty_nodes = $nonempty
    blank_nodes = $blank
    total_chars = $chars
    marker_found = ($markerCount -gt 0)
    marker_count = $markerCount
}
$result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding utf8
Write-Output ("PARITY_UIA_TEXT nodes=" + $els.Count + " nonempty=" + $nonempty + " blank=" + $blank + " chars=" + $chars + " marker=" + $markerCount)
