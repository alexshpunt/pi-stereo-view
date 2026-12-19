param(
    [Parameter(Mandatory=$true)][string]$Source,
    [Parameter(Mandatory=$true)][string]$OutDir
)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $Source
$env:CARGO_TERM_COLOR = 'never'
if ($env:CARGO_HOME) {
    $env:Path = (Join-Path $env:CARGO_HOME 'bin') + ';' + $env:Path
} else {
    $env:Path = (Join-Path $env:USERPROFILE '.cargo\bin') + ';' + $env:Path
}
Write-Output ("cargo=" + (Get-Command cargo).Source)
& cargo build --release --locked -p lpt3057-rune -p lpt3057-gpui
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
foreach ($name in @('lpt3057-rune.exe', 'lpt3057-gpui.exe')) {
    $from = Join-Path $Source "target\release\$name"
    if (!(Test-Path -LiteralPath $from)) { throw "Missing build output: $from" }
    Copy-Item -LiteralPath $from -Destination (Join-Path $OutDir $name) -Force
    $hash = (Get-FileHash -LiteralPath (Join-Path $OutDir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Output "${name} sha256=${hash} bytes=$((Get-Item (Join-Path $OutDir $name)).Length)"
    $checkOutput = & (Join-Path $OutDir $name) --fixtures-dir (Join-Path $Source 'fixtures') --self-check 2>&1
    $checkCode = $LASTEXITCODE
    $checkOutput | Set-Content -LiteralPath (Join-Path $OutDir "$name-selfcheck.txt") -Encoding utf8
    Write-Output ("${name} selfcheck_exit=$checkCode " + ($checkOutput -join ' '))
    if ($checkCode -ne 0) { exit $checkCode }
}
[Environment]::OSVersion.VersionString | Set-Content -LiteralPath (Join-Path $OutDir 'windows-version.txt') -Encoding utf8
