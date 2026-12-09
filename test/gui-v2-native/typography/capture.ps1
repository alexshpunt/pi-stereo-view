# Runs only inside the private Windows desktop created by run.sh --typography.
param([Parameter(Mandatory=$true)][string]$Config)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Stand.ps1')
$run = [IO.File]::ReadAllText($Config) | ConvertFrom-Json
$system = Join-Path $env:SystemRoot 'System32'
$native = Join-Path $run.output 'native'
$layout = 'native-gui-v2-regression'
$toolNames = @('bash', 'codemode')
$scales = [ordered]@{'100'=1.0; '150'=1.5}
$windowWidth = 1280
$windowHeight = 996

function Write-Json([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 30) + "`n", (New-Object Text.UTF8Encoding($false)))
}
function Read-Json([string]$Path) { [IO.File]::ReadAllText($Path) | ConvertFrom-Json }

function Configure-Home([string]$Case, [string]$Appearance) {
    $profile = Join-Path $Case 'p'
    foreach ($directory in @('p/layouts','p/mods','user','local','roaming','tmp','agent')) {
        $null = [IO.Directory]::CreateDirectory((Join-Path $Case $directory))
    }
    if ([Text.Encoding]::UTF8.GetByteCount((Join-Path $profile 'herdr-app.sock')) -ge 108) {
        throw 'Control socket path is too long; choose a shorter fresh output path.'
    }
    Write-Json (Join-Path $profile 'window.json') @{state='windowed'; bounds=@(0,0,$windowWidth,$windowHeight)}
    Write-Json (Join-Path $profile 'settings.json') @{
        wsl=$run.distro; core="$($run.runtime)/bin/hc"; appearance=$Appearance
        theme=@{ light='paper'; dark='ink' }; zoom=1
        ui_font='Segoe UI'; ui_font_size=10; ui_font_size_unit='pt'
        font='CaskaydiaCove Nerd Font'; font_size=9; terminal_line_height=1; terminal_cell_width=1; font_ligatures=$false
        layouts=@{ $layout=@{ stereo_divider='shadow' } }; default_pane_view='tui'; telemetry=$false
    }
    Write-Json (Join-Path $profile 'shared.json') @{layout=$layout; 'frame.welcomed'='skipped'}
    Write-Json (Join-Path $profile "layouts/$layout.json") @{
        id='root'; type='column'; titlebar='system'; background='canvas'; terminal_padding=@(14,12)
        options=@{ stereo_divider=@{ kind='choice'; label='Divider'; default='shadow'; choices=@(
            @{value='shadow'; label='Shadow'}, @{value='double'; label='Double line'}) } }
        children=@(@{id='main'; type='block'; content=@{tab='active'}})
    }
    Copy-Item -Recurse -LiteralPath (Join-Path $run.output 'stage/mods/stereo-view') -Destination (Join-Path $profile 'mods/stereo-view')
    $profile
}

function New-Environment([string]$Case, [string]$Profile) {
    @{
        SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive
        ComSpec=(Join-Path $system 'cmd.exe'); USERNAME=$env:USERNAME; OS='Windows_NT'; PATHEXT='.COM;.EXE;.BAT;.CMD'
        HOME=(Join-Path $Case 'user'); USERPROFILE=(Join-Path $Case 'user')
        LOCALAPPDATA=(Join-Path $Case 'local'); APPDATA=(Join-Path $Case 'roaming')
        TEMP=(Join-Path $Case 'tmp'); TMP=(Join-Path $Case 'tmp')
        PI_CODING_AGENT_DIR=(Join-Path $Case 'agent'); HERDR_APP_HOME=$Profile
        HC_SESSION=($run.runtime -split '/')[-1]; PATH="$system;$env:SystemRoot"
        PI_OFFLINE='1'; DISABLE_AUTOUPDATER='1'; HERDR_TELEMETRY='0'; DO_NOT_TRACK='1'
        HERDR_RELEASES_URL='http://127.0.0.1:1'
    }
}

function Assert-Desktop {
    $desktops = (Invoke-StandPd @('list')).desktops
    $owned = @($desktops | Where-Object { $_.desktop -ceq "pd-$($run.id)" -and $_.state -ceq 'live' -and $_.pids -contains $PID })
    if ($owned.Count -ne 1) { throw 'Worker does not own the specified private desktop.' }
}

function Assert-App([string]$Appearance) {
    $status = Get-AppStatus
    if ($status.layout -cne $layout -or !$status.test_input -or $status.zoom -ne 1 -or $status.font_size -ne 9 -or
        [Math]::Abs([double]$status.ui_font_size - (10 * 96 / 72)) -gt 0.02 -or @($status.errors).Count -ne 0) {
        throw "Unexpected isolated App status: $($status | ConvertTo-Json -Compress)"
    }
    if ($null -ne $status.theme.dark -and $status.theme.dark -ne ($Appearance -eq 'dark')) { throw 'Unexpected App appearance.' }
}

function Set-FrameScale([double]$Scale) {
    Set-StandScale $Scale
    $width = [int]($windowWidth * $Scale)
    $height = [int]($windowHeight * $Scale)
    $null = Invoke-AppDo 'window.resize' @{width=$width; height=$height}
    $window = Get-StandWindow
    if ($window.scale -ne $Scale -or $window.client[0] -ne $width -or $window.client[1] -ne $height) {
        throw "Wrong client metrics at scale $Scale`: $($window | ConvertTo-Json -Compress)"
    }
    $window
}

function Open-Session([string]$Name, [string]$Cwd, [string[]]$Command) {
    $null = Invoke-AppDo 'space.new' @{name=$Name; tab=$Name; machine=''; folder=$Cwd; argv=$Command}
    Wait-StandFor "owned terminal $Name" {
        $world = Invoke-App @('ls') | ConvertFrom-Json
        $terms = @($world.spaces | Where-Object {$_.name -ceq $Name} | ForEach-Object {$_.tabs} | ForEach-Object {$_.terminals})
        if ($terms.Count -eq 1 -and $terms[0].pane -and $terms[0].terminal) { $terms[0] }
    } 40
}

function Read-Labels([string]$Terminal) {
    $proc = Start-StandProcess (Join-Path $system 'wsl.exe') @('-d',$run.distro,'--exec',"$($run.runtime)/bin/hc",'get',$Terminal,'--json') -Capture -InputPipe
    $out = $proc.StandardOutput.ReadToEndAsync()
    $err = $proc.StandardError.ReadToEndAsync()
    $proc.StandardInput.Close()
    if (!$proc.WaitForExit(12000)) { $proc.Kill(); throw 'Scoped Core query timed out.' }
    if ($proc.ExitCode -ne 0) { throw "Scoped Core query failed: $($err.Result)" }
    ($out.Result | ConvertFrom-Json).labels
}

function Read-Probe([string]$Profile, [string]$Pane) {
    $value = (Read-Json (Join-Path $Profile 'shared.json')).'stereo-native.fixture'
    if ($value) {
        $state = $value | ConvertFrom-Json
        if ($state.pane -ceq $Pane) { $state }
    }
}

function Expected-Tools($State, [string[]]$Open) {
    if ($null -eq $State -or @($State.tools).Count -ne $toolNames.Count) { return $false }
    foreach ($tool in $State.tools) {
        if ($toolNames -cnotcontains $tool.name -or ($Open -ccontains $tool.name) -ne $tool.open -or ($tool.open -and !$tool.loaded)) { return $false }
    }
    $true
}

function Scroll-Activity-Top([string]$Profile, [string]$Pane, $Window) {
    $state = Read-Probe $Profile $Pane
    if ($null -eq $state -or $state.offset -gt 0.5) {
        # Inside even the 280-DIP Activity lane, relative to the actual client.
        $x = $Window.client[0] - 60 * $Window.scale
        $y = 120 * $Window.scale
        $null = Invoke-AppDo 'ui.pointer' @{action='wheel'; x=$x; y=$y; dy=90; settle_ms=250}
        $null = Wait-StandFor 'Activity starts at the same top anchor' {
            $next = Read-Probe $Profile $Pane
            $null -ne $next -and $next.offset -le 0.5
        } 10
    }
}

function Capture-Activity([string]$Name, [string]$Profile, [string]$Pane, [string]$Terminal, $Window, [string[]]$Open, [int]$Width) {
    $state = Wait-StandFor 'the requested disclosure state with filled payloads' {
        $value = Read-Probe $Profile $Pane
        if (Expected-Tools $value $Open) { $value }
    } 30
    if ([Math]::Abs([double]$state.activityWidth - $Width) -gt 1) { throw "Activity width $($state.activityWidth) did not match $Width DIP." }
    Scroll-Activity-Top $Profile $Pane $Window
    $codemode = $state.tools | Where-Object {$_.name -ceq 'codemode'}
    $selector = @{id="rpc-tool-$($codemode.id)"}
    $center = (Wait-UiElement $selector 'stable' 8000).element.center
    Move-StandPointer $center.x $center.y 250
    Move-StandPointer (220 * $Window.scale) $center.y 250
    Move-StandPointer (220 * $Window.scale) ($Window.client[1] - 114 * $Window.scale) 3000
    $settled = Wait-StandFor 'stable activity without hover, jump flash or scroll displacement' {
        $value = Read-Probe $Profile $Pane
        if ((Expected-Tools $value $Open) -and $value.offset -le 0.5 -and !$value.hovered -and !$value.flash) { $value }
    } 10
    $null = Assert-StandWindow $Window
    $anchors = @((Invoke-AppDo 'ui.tree' @{}).nodes | Where-Object {
        $_.id -match '^rpc-(clock-|tool-|history-divider$)' -or $_.id -eq 'composer-field'
    } | ForEach-Object { @{id=$_.id; label=$_.label; bounds=$_.bounds; center=$_.center} })
    $null = Save-StandShot $Name @{activity=$settled; activityWidthDip=$Width; window=$Window; pane=$Pane; terminal=$Terminal; anchors=$anchors}
    Write-Output "Captured $Name"
}

function Capture-Grid([string]$Name, $Terminal, $Window) {
    # The fixture occupies 16 PTY rows inset from the client edge. Crop the pane interior,
    # not the system title bar, outline, scroll bar or native chrome outside those cells.
    $factor = $Window.scale
    $box = @{x=[int](24*$factor); y=[int](48*$factor); width=[int](760*$factor); height=[int](430*$factor)}
    $null = Invoke-AppDo 'pane.focus' @{pane=$Terminal.pane}
    Move-StandPointer ($Window.client[0] - 30 * $factor) ($Window.client[1] - 30 * $factor) 1000
    $null = Assert-StandWindow $Window
    $info = @{window=$Window; pane=$Terminal.pane; terminal=$Terminal.terminal; gridCrop=$box}
    $null = Save-StandShot $Name $info
    Start-Sleep -Milliseconds 500
    $null = Save-StandShot "$Name-repeat" $info
    Write-Output "Captured $Name and its stability repeat"
}

function Run-Case([string]$Name, [string]$Appearance, [int]$Width) {
    $case = Join-Path $run.output $Name
    $profile = Configure-Home $case $Appearance
    Initialize-Stand -Id $run.id -Root $native -Exe $run.app -PdExe $run.pdExe -EnvMap (New-Environment $case $profile)
    Assert-Desktop
    try {
        $null = Start-StandApp -Gate -Scale '1.0' -ReadySeconds 40
        Assert-App $Appearance
        $cwd = "$($run.runtime)/work/$Name"
        $session = Open-Session 'Greenhouse inventory' $cwd @($run.pi,'--session',"$cwd/session.jsonl",'--no-tools','--model','rpc-preview-fixture/fixture')
        $null = Wait-StandFor 'the scoped Stereo bridge' { (Read-Labels $session.terminal).'herdr.stereo.bridge' } 40
        $null = Stop-StandApp
        $sharedPath = Join-Path $profile 'shared.json'
        $shared = Read-Json $sharedPath
        $shared | Add-Member -NotePropertyName "stereo-view.rpc-split.v1:$($session.pane)" -NotePropertyValue (@{open=$true; lastActivityWidth=$Width} | ConvertTo-Json -Compress) -Force
        Write-Json $sharedPath $shared

        $null = Start-StandApp -Gate -Scale '1.0' -ReadySeconds 40
        Assert-App $Appearance
        $null = Wait-StandFor 'the scoped Pi offers GUI v2' {
            $probe = (Read-Labels $session.terminal).'herdr.pi'
            if ($probe) {
                $managed = $probe | ConvertFrom-Json
                if ($managed.rpcRefusal) { throw "Scoped Pi refused GUI v2: $($managed.rpcRefusal)" }
                $managed.rpcCapable -eq 1
            }
        } 40
        $null = Invoke-AppDo 'pane.view' @{pane=$session.pane; view='gui-v2'}
        $null = Wait-StandFor 'the GUI v2 relay and fixture Activity' {
            $labels = Read-Labels $session.terminal
            $labels.'herdr.view' -eq 'gui-v2' -and $labels.'herdr.rpc' -and (Read-Probe $profile $session.pane)
        } 40

        foreach ($scale in $scales.Keys) {
            $window = Set-FrameScale $scales[$scale]
            Scroll-Activity-Top $profile $session.pane $window
            foreach ($toolName in @('codemode','bash')) {
                $tool = (Read-Probe $profile $session.pane).tools | Where-Object {$_.name -ceq $toolName}
                if ($tool.open) {
                    $null = Invoke-UiClick @{id="rpc-tool-$($tool.id)"}
                    $null = Wait-StandFor "closed $toolName" {
                        $row = (Read-Probe $profile $session.pane).tools | Where-Object {$_.name -ceq $toolName}
                        $row -and !$row.open
                    } 10
                }
            }
            Capture-Activity "$Name-$scale-collapsed" $profile $session.pane $session.terminal $window @() $Width
            # Open the lower row first so Codemode cannot push Bash out of view.
            foreach ($toolName in $toolNames) {
                $tool = (Read-Probe $profile $session.pane).tools | Where-Object {$_.name -ceq $toolName}
                $null = Invoke-UiClick @{id="rpc-tool-$($tool.id)"}
                $null = Wait-StandFor "opened $toolName" {
                    $row = (Read-Probe $profile $session.pane).tools | Where-Object {$_.name -ceq $toolName}
                    $row -and $row.open
                } 10
            }
            Capture-Activity "$Name-$scale-expanded" $profile $session.pane $session.terminal $window $toolNames $Width
        }
        if ($Width -eq 520) {
            $grid = Open-Session 'Terminal grid specimen' $cwd @('/bin/bash',"$($run.runtime)/bin/grid")
            foreach ($scale in $scales.Keys) {
                $window = Set-FrameScale $scales[$scale]
                Capture-Grid "$Name-$scale-grid" $grid $window
            }
        }
    } finally { $null = Stop-StandApp }
}

if ($run.id -cnotmatch '^lpt2401-[a-z0-9-]{1,24}$' -or $env:COMPUTERNAME -ine 'ZinPC') { throw 'Not an approved private worker run.' }
if ((Get-FileHash -LiteralPath $run.app -Algorithm SHA256).Hash -ine $run.appSha256) { throw 'App executable does not match the run pin.' }
$null = [IO.Directory]::CreateDirectory($native)
foreach ($theme in @('paper','ink')) {
    $appearance = if ($theme -eq 'paper') { 'light' } else { 'dark' }
    Run-Case "$theme-wide" $appearance 520
    Run-Case "$theme-280" $appearance 280
}
Write-Json (Join-Path $run.output 'captured.json') @{
    kind='pierdr-typography-private-v1'; appRevision=$run.appRevision; appSha256=$run.appSha256
    stereoCommit=$run.stereoCommit; pasteCommit=$run.pasteCommit; scales=@(100,150)
    prefs=@{interface='Segoe UI 10 pt'; terminal='CaskaydiaCove Nerd Font 9 pt'; zoom=1}
}
