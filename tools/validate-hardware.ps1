# Read-only discovery by default. The explicit write checks lower one selected
# control, check its peers, and restore the original channel levels.
[CmdletBinding()]
param(
    [string]$Endpoint,
    [string]$Subunit,
    [ValidateRange(0, 2000)][int]$Samples = 0,
    [ValidateRange(20, 1000)][int]$IntervalMs = 40,
    [switch]$CheckControl,
    [switch]$ProbeAttenuation,
    [ValidateCount(2, 2)][int[]]$Channels,
    [switch]$CheckMinimum
)

$ErrorActionPreference = 'Stop'
if (($CheckControl -or $ProbeAttenuation -or $CheckMinimum) -and !$Subunit) {
    throw 'Specify the exact name or ID of one subunit before running a write check.'
}
if ($ProbeAttenuation -and (!$Channels -or $Channels[0] -eq $Channels[1])) {
    throw 'Specify the two endpoint-meter channel indices to compare.'
}
if ($ProbeAttenuation -and $Samples -lt 20) { $Samples = 50 }

$bridgePath = Join-Path $PSScriptRoot '..\com.tech127x.volume-monitor.sdPlugin\audio-bridge.ps1'
$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = 'powershell.exe'
$startInfo.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$bridgePath`""
$startInfo.RedirectStandardInput = $true
$startInfo.RedirectStandardOutput = $true
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
$bridge = [System.Diagnostics.Process]::Start($startInfo)
$script:requestId = 0

function Receive-Bridge([int]$Timeout = 8000) {
    $pending = $bridge.StandardOutput.ReadLineAsync()
    if (!$pending.Wait($Timeout) -or $null -eq $pending.Result) { throw 'Audio bridge response timed out or closed.' }
    $pending.Result | ConvertFrom-Json
}

function Send-Bridge([hashtable]$Request) {
    $Request.requestId = ++$script:requestId
    $bridge.StandardInput.WriteLine(($Request | ConvertTo-Json -Depth 6 -Compress))
    $response = Receive-Bridge
    if ($response.requestId -ne $Request.requestId) { throw 'Audio bridge response was out of sequence.' }
    $response
}

function Read-Volumes([string[]]$Ids) {
    $result = Send-Bridge @{ cmd = 'hardwarestate'; ids = $Ids; meters = @() }
    if (!$result.ok) { throw $result.error }
    $volumes = @{}
    foreach ($entry in $result.levels) { $volumes[$entry.id] = @($entry.levelsDb) }
    $volumes
}

function Same-Levels($First, $Second) {
    if ($null -eq $First -or $null -eq $Second -or $First.Count -ne $Second.Count) { return $false }
    for ($i = 0; $i -lt $First.Count; $i++) {
        if ([Math]::Abs($First[$i] - $Second[$i]) -gt 0.002) { return $false }
    }
    $true
}

function Sample-Meter($Meter) {
    $values = @()
    for ($i = 0; $i -lt $Meter.channelCount; $i++) { $values += ,(New-Object 'System.Collections.Generic.List[double]') }
    $latency = New-Object 'System.Collections.Generic.List[double]'
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    for ($i = 0; $i -lt $Samples; $i++) {
        $wait = [Math]::Floor($IntervalMs * $i - $clock.Elapsed.TotalMilliseconds)
        if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
        $before = $clock.Elapsed.TotalMilliseconds
        $result = Send-Bridge @{ cmd = 'hardwarestate'; ids = @(); meters = @($Meter.id) }
        $latency.Add($clock.Elapsed.TotalMilliseconds - $before)
        $peaks = @($result.meters[0].peaks)
        if ($peaks.Count -ne $Meter.channelCount) { throw 'Endpoint meter channel count changed or the meter became unavailable.' }
        for ($channel = 0; $channel -lt $values.Count; $channel++) {
            $values[$channel].Add(20 * [Math]::Log10([Math]::Max(0.000001, $peaks[$channel])))
        }
    }
    $duration = $clock.Elapsed.TotalSeconds
    $channelSummary = for ($channel = 0; $channel -lt $values.Count; $channel++) {
        $sorted = @($values[$channel] | Sort-Object)
        [ordered]@{
            index = $channel
            medianDbFs = [Math]::Round($sorted[[Math]::Floor(($Samples - 1) / 2)], 2)
            spanDb = [Math]::Round($sorted[[Math]::Floor(($Samples - 1) * 0.9)] -
                $sorted[[Math]::Floor(($Samples - 1) * 0.1)], 2)
        }
    }
    [ordered]@{
        samplesPerSecond = [Math]::Round(($Samples - 1) / $duration, 1)
        meanRequestMs = [Math]::Round(($latency | Measure-Object -Average).Average, 2)
        channels = @($channelSummary)
    }
}

try {
    $ready = Receive-Bridge 20000
    if ($ready.event -ne 'ready') { throw "Audio bridge failed to start $($ready.error)" }
    $catalog = Send-Bridge @{ cmd = 'hardwarelist' }
    if (!$catalog.ok) { throw $catalog.error }
    $meters = @($catalog.endpoints | Where-Object { !$Endpoint -or $_.id -eq $Endpoint -or $_.name -eq $Endpoint })
    $controls = @($catalog.subunits | Where-Object { $_.endpointId -in $meters.id })
    if (!$Subunit -and !$Samples) {
        [ordered]@{ endpoints = $meters; subunits = $controls; errors = @($catalog.errors) } | ConvertTo-Json -Depth 8
        return
    }

    $control = $null
    if ($Subunit) {
        $selection = @($controls | Where-Object { $_.id -eq $Subunit -or $_.name -eq $Subunit })
        if ($selection.Count -ne 1) { throw 'The subunit is missing or ambiguous. List controls and specify its exact ID.' }
        $control = $selection[0]
        $meters = @($meters | Where-Object id -eq $control.endpointId)
        $controls = @($controls | Where-Object endpointId -eq $control.endpointId)
    }
    if ($meters.Count -ne 1) { throw 'Specify one endpoint by name or ID.' }
    $meter = $meters[0]
    if ($Samples -and !$meter.channelCount) { throw 'The endpoint has no readable meter channels.' }
    foreach ($channel in $Channels) {
        if ($channel -lt 0 -or $channel -ge $meter.channelCount) { throw "Invalid endpoint meter index $channel." }
    }
    if ($ProbeAttenuation -and ($meter.hardwareMeter -ne $false -or $control.ranges.Count -ne 2)) {
        throw 'The estimate probe requires a verified software endpoint meter and a stereo subunit.'
    }
    $summary = [ordered]@{ subunit = $control.name; endpoint = $meter.name; channelMask = $meter.channelMask }
    $ids = @($controls.id)
    if ($control) {
        $original = Read-Volumes $ids
        $beforeDb = $original[$control.id]
        if (!$beforeDb) { throw 'The selected subunit has no readable levels.' }
        $summary.originalDb = $beforeDb
    }
    if ($Samples) { $summary.baseline = Sample-Meter $meter }
    if (!$CheckControl -and !$ProbeAttenuation -and !$CheckMinimum) {
        $summary | ConvertTo-Json -Depth 8
        return
    }
    if ($ProbeAttenuation) {
        foreach ($channel in $Channels) {
            $baseline = $summary.baseline.channels[$channel]
            if ($baseline.medianDbFs -lt -60 -or $baseline.spanDb -gt 1) {
                throw 'Use steady playback in both selected channels before running the attenuation probe.'
            }
        }
    }

    $attenuated = for ($i = 0; $i -lt $beforeDb.Count; $i++) {
        $min = $control.ranges[$i].minDb
        $desired = if ($CheckMinimum) { $min } else { [Math]::Max($min, $beforeDb[$i] - 12) }
        if ($desired -ge $beforeDb[$i]) { throw 'Start with both subunit channels above their minimum.' }
        if ($ProbeAttenuation -and $beforeDb[$i] - $desired -lt 6) {
            throw 'The subunit needs at least 6 dB of attenuation headroom for a conclusive probe.'
        }
        $desired
    }
    $endStateBefore = Send-Bridge @{ cmd = 'state' }
    $restoreExpected = $null
    try {
        $write = Send-Bridge @{ cmd = 'hardwarewrite'; id = $control.id; expectedDb = $beforeDb; levelsDb = @($attenuated) }
        if (!$write.conflict -and $write.state.levelsDb -and !(Same-Levels $write.state.levelsDb $beforeDb)) {
            $restoreExpected = @($write.state.levelsDb)
        }
        if (!$write.ok -or !$restoreExpected) { throw "Native level write failed $($write.error)" }
        $summary.attenuatedDb = $restoreExpected
        $others = Read-Volumes $ids
        foreach ($id in $original.Keys) {
            if ($id -ne $control.id -and !(Same-Levels $original[$id] $others[$id])) {
                throw "Another subunit changed during the check. Its ID is $id."
            }
        }
        $endStateDuring = Send-Bridge @{ cmd = 'state' }
        if ($endStateBefore.ok -and $endStateBefore.deviceId -eq $meter.id -and
            (!$endStateDuring.ok -or $endStateDuring.deviceId -ne $meter.id -or
            $endStateDuring.volume -ne $endStateBefore.volume -or $endStateDuring.muted -ne $endStateBefore.muted)) {
            throw 'The endpoint master volume or mute changed during the check.'
        }
        if ($ProbeAttenuation) { $summary.attenuated = Sample-Meter $meter }
    } finally {
        if ($restoreExpected) {
            $restore = Send-Bridge @{ cmd = 'hardwarewrite'; id = $control.id; expectedDb = $restoreExpected; levelsDb = $beforeDb }
            if (!$restore.ok -or !(Same-Levels $restore.state.levelsDb $beforeDb)) {
                throw "Could not verify restoration. Original dB was $($beforeDb -join ', '). $($restore.error)"
            }
            $summary.restoredDb = @($restore.state.levelsDb)
        }
    }

    if ($ProbeAttenuation) {
        $summary.restored = Sample-Meter $meter
        $stable = $true
        $beforeControl = $true
        $followsControl = $true
        $summary.delta = for ($i = 0; $i -lt $Channels.Count; $i++) {
            $channel = $Channels[$i]
            $baseline = $summary.baseline.channels[$channel]
            $during = $summary.attenuated.channels[$channel]
            $after = $summary.restored.channels[$channel]
            $meterDelta = [Math]::Round($during.medianDbFs - $baseline.medianDbFs, 2)
            $controlDelta = [Math]::Round($summary.attenuatedDb[$i] - $beforeDb[$i], 2)
            $stable = $stable -and $during.spanDb -le 1 -and $after.spanDb -le 1 -and
                [Math]::Abs($after.medianDbFs - $baseline.medianDbFs) -le 1
            $beforeControl = $beforeControl -and [Math]::Abs($meterDelta) -le 1 -and $controlDelta -le -6
            $followsControl = $followsControl -and [Math]::Abs($meterDelta - $controlDelta) -le 1.5
            [ordered]@{ index = $channel; meterDeltaDb = $meterDelta; controlDeltaDb = $controlDelta }
        }
        $summary.meterPoint = if ($stable -and $beforeControl) {
            'Pre-control candidate. Confirm the speaker pair responds physically before enabling estimated output.'
        } elseif ($stable -and $followsControl) {
            'Meter follows the hardware control. Leave the estimate disabled.'
        } else {
            'Inconclusive. Leave the estimate disabled.'
        }
    }
    $summary | ConvertTo-Json -Depth 8
} finally {
    if (!$bridge.HasExited) {
        $bridge.StandardInput.WriteLine('{"cmd":"quit"}')
        if (!$bridge.WaitForExit(3000)) { $bridge.Kill() }
    }
    $bridge.Dispose()
}
