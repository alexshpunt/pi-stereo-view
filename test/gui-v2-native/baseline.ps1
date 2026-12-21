# Native reasoning baseline regression. Installed as an App stand scenario.
# The private stand supplies the real App, Core and Pi. No live profile is read.
. (Join-Path $workspace 'scenarios/gui-v2.ps1')

function Seed-Fixture {
    $script:realPi = Prepare-RealPi
    $wrapper = "#!/bin/sh`nexport HC_SESSION='$Id' HC_SOCKET='$wslRoot/runtime/core.sock'`nexec '$wslRoot/core/herdr-core' `"`$@`"`n"
    Write-WslFixtureFile "$wslRoot/core/app-core" $wrapper
    $null = Invoke-RealPiGuest @('/bin/chmod','u+x',"$wslRoot/core/app-core")
    $timestamp = '2026-12-06T09:23:15.000Z'
    $clock = [DateTimeOffset]::Parse($timestamp).ToUnixTimeMilliseconds()
    $usage = @{input=10;output=10;cacheRead=0;cacheWrite=0;totalTokens=20;cost=@{input=0;output=0;cacheRead=0;cacheWrite=0;total=0}}
    $rows = @(
        @{type='session';version=3;id=$realPi.session;timestamp=$timestamp;cwd=$realPi.work},
        @{type='message';id='00000001';parentId=$null;timestamp=$timestamp;message=@{role='user';content='Inspect the inventory';timestamp=$clock}},
        @{type='message';id='00000002';parentId='00000001';timestamp=$timestamp;message=@{role='assistant';api='openai-completions';provider='stand';model=$realPi.model;timestamp=$clock;stopReason='toolUse';usage=$usage;content=@(
            @{type='thinking';thinking='Check the inventory before the next delivery.'},
            @{type='toolCall';id='sample-read';name='read';arguments=@{path='/workspace/inventory.txt'}}
        )}},
        @{type='message';id='00000003';parentId='00000002';timestamp=$timestamp;message=@{role='toolResult';toolCallId='sample-read';toolName='read';isError=$false;timestamp=$clock;content=@(@{type='text';text='Eight packages'})}},
        @{type='message';id='00000004';parentId='00000003';timestamp=$timestamp;message=@{role='assistant';api='openai-completions';provider='stand';model=$realPi.model;timestamp=$clock;stopReason='stop';usage=$usage;content=@(@{type='text';text='Inventory checked.'})}},
        @{type='message';id='00000005';parentId='00000004';timestamp=$timestamp;message=@{role='user';timestamp=$clock;content='<hc from="workstation/t1 reviewer">The sample is ready for inspection.</hc>'}},
        @{type='message';id='00000006';parentId='00000005';timestamp=$timestamp;message=@{role='user';timestamp=$clock;content=("Plannotator: notes.md (pn-12ab) $([char]0x2014) Feedback $([char]0x00b7) 2 comments.`nTarget: /docs/notes.md`n`nPlease revise.")}}
    )
    $lines = @($rows | ForEach-Object { ConvertTo-Json -InputObject $_ -Depth 30 -Compress })
    Write-WslFixtureFile $realPi.sessionFile (($lines -join "`n") + "`n")
}

function Get-HomeShared { @{} }
function Get-SelectedTab { $script:targets.smoke.tab }

function Invoke-Scenario {
    Prepare-Home 'smoke'
    $candidate = Join-Path $workspace 'candidate.tar.gz'
    if (Test-Path -LiteralPath $candidate) {
        $tar = 'C:\Windows\System32\tar.exe'
        $extract = Start-StandProcess $tar @('-xzf',$candidate,'-C',(Join-Path $appHome 'mods/stereo-view')) -Capture
        $stdout = $extract.StandardOutput.ReadToEndAsync(); $stderr = $extract.StandardError.ReadToEndAsync()
        if (!$extract.WaitForExit(15000)) { $extract.Kill(); throw 'Candidate extraction timed out' }
        if ($extract.ExitCode -ne 0) { throw "Candidate extraction failed: $($stdout.Result) $($stderr.Result)" }
    }
    # A one-pane layout keeps project-spaces out of this isolated App entirely.
    $projectSpaces = Join-Path $appHome 'mods/project-spaces'
    if (Test-Path -LiteralPath $projectSpaces) { Remove-Item -LiteralPath $projectSpaces -Recurse -Force }
    $layout = @{id='root';type='column';titlebar='system';background='canvas';terminal_padding=@(14,12);
        children=@(@{id='main';type='block';content=@{tab='active'}})}
    [IO.File]::WriteAllText((Join-Path $appHome 'layouts/personal.json'), ($layout | ConvertTo-Json -Depth 30), $utf8)
    if (!(Test-Path -LiteralPath (Join-Path $appHome 'quota-profiles.json'))) { throw 'Private quota profiles missing' }
    $node = 'C:\Program Files\nodejs\node.exe'
    $proc = Start-StandProcess $node @((Join-Path $workspace 'baseline-probe.mjs'),(Join-Path $appHome 'mods/stereo-view')) -Capture
    $stdout = $proc.StandardOutput.ReadToEndAsync(); $stderr = $proc.StandardError.ReadToEndAsync()
    if (!$proc.WaitForExit(15000)) { $proc.Kill(); throw 'Baseline probe installation timed out' }
    if ($proc.ExitCode -ne 0) { throw "Baseline probe installation failed: $($stdout.Result) $($stderr.Result)" }
    $null = Start-FixtureApp 'baseline'
    $install = Wait-For 'App-managed Pi integration' {
        $value = (Invoke-AppDo 'workflow.models' @{}).installation
        if ($value.state -eq 'error') { throw $value.error }
        if ($value.state -eq 'ready') { $value }
    } 60
    Smoke-Assert 'private-integration' ($install.path -ceq "$wslRoot/profile/agent/extensions/herdr-orchestration")
    $labels = @{$fixtureTag=$Id;'fixture.slot'='smoke';'herdr.seen'='0';'herdr.space'='sp-smoke';'herdr.tab'='tb-smoke'}
    $created = Core-Rpc 'terminal.run' @{on=$peerName;cwd=$realPi.work;name='baseline';keep=$true;no_parent=$true;no_notify=$true;labels=$labels;
        argv=@($realPi.pi,$realPi.cli,'--offline','--session',$realPi.sessionFile,'--no-builtin-tools','--no-skills','--no-prompt-templates',
            '--provider','stand','--model',$realPi.model,'--thinking','off')}
    $script:targets.smoke = @{address=$created.address;tab='tb-smoke'}
    $original = Wait-For 'real Pi on baseline session' {
        $record = Smoke-Record
        if ($record.state -ceq 'live' -and $record.keep -and $record.labels.'herdr.pi') {
            $pi = $record.labels.'herdr.pi' | ConvertFrom-Json
            if ($pi.rpcCapable -eq 1 -and $pi.inspect -eq 1 -and $pi.session -ceq $realPi.session -and $pi.pid -eq $record.pid) { $record }
        }
    } 60
    $script:smokeOwner = $original.pid
    Select-Fixture
    $placement = Wait-For 'Pi pane' {
        $world = Invoke-App @('ls') | ConvertFrom-Json
        $terms = @($world.spaces | ForEach-Object { $_.tabs } | ForEach-Object { $_.terminals } |
            Where-Object { $_.terminal -ceq ($created.address.Split('/')[-1]) })
        if ($terms.Count -eq 1) { $terms[0] }
    } 30
    $script:smokePane = $placement.pane
    $null = Stop-StandApp
    $sharedPath = Join-Path $appHome 'shared.json'
    $shared = Read-Json $sharedPath
    $split = @{open=$true;lastActivityWidth=420} | ConvertTo-Json -Compress
    $shared | Add-Member -NotePropertyName "stereo-view.rpc-split.v1:$($placement.pane)" -NotePropertyValue $split -Force
    [IO.File]::WriteAllText($sharedPath, ($shared | ConvertTo-Json -Depth 50), $utf8)
    $null = Start-FixtureApp 'baseline-restart'
    Select-Fixture
    $null = Invoke-AppDo 'pane.view' @{pane=$smokePane;view='gui-v2'} 120000
    $null = Wait-SmokeView 'gui-v2' 120
    Save-Json 'pre-click-tree.json' (Invoke-AppDo 'ui.tree' @{})
    $null = Save-StandShot 'pre-click'
    $heading = Wait-UiElement @{contains='Worked';role='button'} 'stable' 30000
    if (!$heading) { throw 'Reasoning work heading was not rendered' }
    $null = Invoke-UiClick @{contains='Worked';role='button'}
    $null = Invoke-UiClick @{contains='Communicated';role='button'}
    try {
    $probe = Wait-For 'painted reasoning baseline runs' {
        $value = (Read-FixtureShared).'stereo-native.baselines'
        if (!$value) { return }
        $sample = $value | ConvertFrom-Json
        if ($sample.pane -ceq $script:smokePane -and @($sample.rows).Count -eq 1 -and
            @($sample.rows[0].clock).Count -gt 0 -and @($sample.rows[0].dot).Count -gt 0 -and @($sample.rows[0].thought).Count -gt 0) { $sample }
    } 30
    } catch {
        Save-Json 'probe-timeout.json' @{error=($_ | Out-String); shared=(Read-FixtureShared).'stereo-native.baselines'; tree=(Invoke-AppDo 'ui.tree' @{})}
        $null = Save-StandShot 'probe-timeout'
        throw
    }
    Save-Json 'reasoning-runs.json' $probe
    Save-Json 'row-tree.json' (Invoke-AppDo 'ui.tree' @{})
    $null = Save-StandShot 'reasoning-baselines'
    $row = $probe.rows[0]
    $values = @($row.clock + $row.dot + @($row.thought | Where-Object { $_.line -eq 0 }) | ForEach-Object { [double]$_.baselineDip })
    $range = ($values | Measure-Object -Maximum -Minimum)
    $difference = $range.Maximum - $range.Minimum
    Save-Json 'reasoning-baseline-result.json' @{toleranceDip=0.5;differenceDip=$difference;values=$values;passed=($difference -le 0.5)}
    # Require each captured header part, so missing instrumentation cannot pass.
    $required = @(
        @{column='rpc-preview-history';row='e:00000002.1';suffixes=@('work-call-name','work-call-hint','clock-ink')},
        @{column='rpc-preview-activity';row='e:00000002.1';suffixes=@('call-name','call-hint','clock-ink')},
        @{column='rpc-preview-history';row='e:00000005';suffixes=@('delivery-title','delivery-caption','delivery-preview','clock-ink')},
        @{column='rpc-preview-activity';row='e:00000005';suffixes=@('delivery-title','delivery-caption','delivery-preview','clock-ink')},
        @{column='rpc-preview-history';row='e:00000006';suffixes=@('delivery-title','delivery-caption','delivery-preview','clock-ink')},
        @{column='rpc-preview-activity';row='e:00000006';suffixes=@('delivery-title','delivery-caption','delivery-preview','clock-ink')}
    )
    $comparisons = @()
    foreach ($item in $required) {
        $parts = @($probe.parts | Where-Object { $_.column -ceq $item.column -and $_.row -ceq $item.row })
        if ($parts.Count -ne 1) { throw "Expected one painted header for $($item.column)/$($item.row), got $($parts.Count)" }
        $headerValues = @()
        foreach ($suffix in $item.suffixes) {
            $id = "baseline-$($item.column)-$($item.row)-$suffix"
            $part = @($parts[0].text | Where-Object { $_.id -ceq $id })
            if ($part.Count -ne 1) { throw "Missing painted header part $id" }
            $runs = @($part[0].runs | Where-Object { $_.line -eq 0 })
            if (!$runs.Count) { throw "Missing first-line runs for $id" }
            $headerValues += @($runs | ForEach-Object { [double]$_.baselineDip })
        }
        $headerRange = $headerValues | Measure-Object -Maximum -Minimum
        $spread = $headerRange.Maximum - $headerRange.Minimum
        $comparisons += @{column=$item.column;row=$item.row;values=$headerValues;differenceDip=$spread;passed=($spread -le 0.5)}
    }
    Save-Json 'header-baseline-results.json' $comparisons
    Smoke-Assert 'header-first-line-baselines' (@($comparisons | Where-Object { !$_.passed }).Count -eq 0)
    Smoke-Assert 'reasoning-first-line-baselines' ($difference -le 0.5)
}
