param(
    [Parameter(Mandatory = $true)][string]$Workspace,
    [Parameter(Mandatory = $true)][string]$ProductionPatch,
    [string]$Zig = 'zig.exe'
)

$ErrorActionPreference = 'Stop'
$appCommit = 'ff7b4b80e06d8760c79fd415b31458de159e0329'
$ghosttyCommit = '291fd050b9e9c293c8adb6a140742649b7e42d3a'
$baselineExe = 'caf74a24b80e7b16c77eafac99fbcd6197db0fc42cc85570d9e216a23c604b05'
$productionSha = '7b0baa7daff18fd25798213b07ac3823a573fa55d3bf52fd7b542852d3b15ee4'
$version = '0.1.20-fork.150.3'
$triple = 'x86_64-pc-windows-msvc'
$probePatch = Join-Path $PSScriptRoot 'r13-frame-probe.patch'
$production = (Get-Item -LiteralPath $ProductionPatch).FullName

function Invoke-Git {
    & git.exe @args
    if ($LASTEXITCODE -ne 0) { throw "Git exit ${LASTEXITCODE}: $args" }
}

function File-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

$Workspace = (Get-Item -LiteralPath $Workspace).FullName
Set-Location (Join-Path $Workspace 'src')
if ((Invoke-Git rev-parse HEAD).Trim() -ne $appCommit -or
    (Invoke-Git -C vendor/ghostty rev-parse HEAD).Trim() -ne $ghosttyCommit) {
    throw 'The checkout does not match the two R13 commits'
}
if ((File-Sha256 $production) -ne $productionSha) { throw 'Incorrect R13 production patch' }
if (Invoke-Git status --porcelain --ignore-submodules=none) { throw 'Expected a clean private checkout' }
Invoke-Git apply --check --whitespace=error-all $production $probePatch
Invoke-Git apply --whitespace=error-all $production $probePatch
Invoke-Git diff --check

$results = (New-Item (Join-Path $Workspace 'results') -ItemType Directory -Force).FullName
Remove-Item Env:HERDR_APP_RELEASE,Env:HERDR_FORK_RELEASE -ErrorAction SilentlyContinue
$env:HERDR_FORK_VERSION = $version
$env:ZIG = (Get-Command -CommandType Application $Zig | Select-Object -First 1).Source
$env:CARGO_BUILD_JOBS = '4'
$env:CARGO_TARGET_DIR = Join-Path $Workspace 'target'
$env:TEMP = (New-Item (Join-Path $results 'windows-temp') -ItemType Directory -Force).FullName
$env:TMP = $env:TEMP
& cargo.exe build --offline --locked --target $triple --release --bin herdr-app
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$exe = Join-Path $env:CARGO_TARGET_DIR "$triple\release\herdr-app.exe"
$bytes = [IO.File]::ReadAllBytes($exe)
$pe = [BitConverter]::ToInt32($bytes, 0x3c)
if ([BitConverter]::ToUInt32($bytes, $pe) -ne 0x4550 -or [BitConverter]::ToUInt16($bytes, $pe + 4) -ne 0x8664) {
    throw 'Expected an x64 PE binary'
}
if ([Text.Encoding]::ASCII.GetString($bytes) -notmatch [regex]::Escape('STEREO_BENCH_HOST_TRACE')) {
    throw 'The binary does not contain the benchmark trace switch'
}
$candidate = Join-Path $results 'herdr-app-r13-frame-probe.exe'
$exeSha = File-Sha256 $exe
if ($exeSha -eq $baselineExe) { throw 'The candidate is the uninstrumented binary' }
Copy-Item -LiteralPath $exe -Destination $candidate
if ((File-Sha256 $candidate) -ne $exeSha) { throw 'Candidate copy did not validate' }

$receipt = @"
SOURCE=$appCommit
GHOSTTY=$ghosttyCommit
PRODUCTION_PATCH_SHA256=$productionSha
PROBE_PATCH_SHA256=$(File-Sha256 $probePatch)
VERSION=$version
MACHINE=PE x64
SHA256=$exeSha
EXE=$candidate
"@
[IO.File]::WriteAllText((Join-Path $results 'release-receipt.txt'), "$receipt`n")
Write-Host $receipt
