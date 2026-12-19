param(
    [Parameter(Mandatory=$true)][long]$Hwnd,
    [Parameter(Mandatory=$true)][string]$Name,
    [Parameter(Mandatory=$true)][string]$Out
)
$ErrorActionPreference = 'Stop'
# Accessibility-only control activation: no OS pointer, keyboard or foreground input.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
if ($null -eq $root) { throw "window element unavailable" }
$cond = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
$el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
$result = [ordered]@{ ok = $false; found = $false; name = $Name; invoked = $false }
if ($null -ne $el) {
    $rect = $el.Current.BoundingRectangle
    $x = [int](($rect.Left + $rect.Right) / 2)
    $y = [int](($rect.Top + $rect.Bottom) / 2)
    $result.found = $true
    $result.x = $x
    $result.y = $y
    $result.width = [int]$rect.Width
    $result.height = [int]$rect.Height
    try {
        $pattern = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            $pattern.Invoke()
            $result.invoked = $true
        }
    } catch { $result.invoked = $false }
    $result.ok = $result.invoked
}
$result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding utf8
if (-not $result.ok) { exit 3 }
Write-Output ("PARITY_UIA_OK name=" + $Name)
