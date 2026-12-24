# SPDX-License-Identifier: AGPL-3.0-only
# Proves that the app, while it runs on the made-up account, opens no network connection and looks
# up no name. Windows itself records both for every process. Run -Start before the app and -Report
# after it, as administrator.
param([switch] $Start, [switch] $Report, [string] $ProcessList)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$connections = '{0CCE9226-69AE-11D9-BED3-505054503030}' # Audit "Filtering Platform Connection".
$names = 'Microsoft-Windows-DNS-Client/Operational'
$telemetry = '{4F50731A-89CF-4782-B3E0-DCE8C90476BA}'
$trace = "$env:RUNNER_TEMP/microsoft-telemetry.etl"

if ($Start) {
    wevtutil sl Security /ms:1073741824
    auditpol /set /subcategory:$connections /success:enable /failure:enable | Out-Null
    wevtutil sl $names /e:true /q:true
    # Every provider that Microsoft marks as telemetry is in this group (0x20: a group, not a provider).
    New-EtwTraceSession -Name ss-telemetry -LocalFilePath $trace | Out-Null
    Add-EtwTraceProvider -SessionName ss-telemetry -Guid $telemetry -Level 5 -Property 0x20 | Out-Null
}

if ($Report) {
    # Without a program that does connect, an empty log would prove nothing.
    $curl = Start-Process curl.exe '-s', '-o', 'NUL', 'https://github.com' -PassThru -NoNewWindow
    $curl.WaitForExit()
    Start-Sleep -Seconds 3
    $ids = [Collections.Generic.HashSet[int]]::new([int[]](Get-Content $ProcessList))
    "Processes of the app: $($ids.Count)"

    $all = Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 5154, 5155, 5156, 5157, 5158, 5159 } | ForEach-Object {
        $data = @{}
        foreach ($field in ([xml]$_.ToXml()).Event.EventData.Data) { $data[$field.Name] = $field.'#text' }
        [pscustomobject]$data
    }
    $control = @($all | Where-Object { $_.Application -like '*\curl.exe' })
    $own = @($all | Where-Object { $_.Application -like '*\silentsuite.exe' })
    "Recorded connections: $(@($all).Count), of curl: $($control.Count), of the app: $($own.Count)"
    $own | Format-Table Application, Protocol, DestAddress, DestPort

    $lookups = @(Get-WinEvent -FilterHashtable @{ LogName = $names; Id = 3006 })
    $ownLookups = @($lookups | Where-Object { $ids.Contains($_.ProcessId) })
    $curlLookups = @($lookups | Where-Object { $_.ProcessId -eq $curl.Id })
    "Recorded name lookups: $($lookups.Count), of curl: $($curlLookups.Count), of the app: $($ownLookups.Count)"

    # What Microsoft's libraries hand to Windows. Only names are printed. Windows decides by its own
    # privacy settings what it sends on, so this is information and not a failure.
    # An event of our own in the same group shows that the recording works.
    $source = [Diagnostics.Tracing.EventSource]::new(
        'SilentSuite-Control', [Diagnostics.Tracing.EventSourceSettings]::EtwSelfDescribingEventFormat,
        [string[]]('ETW_GROUP', $telemetry))
    $source.Write('Control')
    $source.Dispose()
    Stop-EtwTraceSession -Name ss-telemetry
    tracerpt $trace -o "$trace.xml" -of XML -y | Out-Null
    $recorded = @([IO.File]::ReadAllText("$trace.xml") -split '</Event>')
    $ownEvents = @($recorded | Where-Object { $_ -match 'SilentSuite-Control' })
    "Recorded telemetry events: $($recorded.Count), of the control: $($ownEvents.Count)"
    $events = $recorded | Where-Object {
        $_ -match 'ProcessID="(\d+)"' -and $ids.Contains([int]$Matches[1])
    }
    "Telemetry events of the app: $(@($events).Count)"
    $events | ForEach-Object {
        $provider = if ($_ -match '<Provider Name="([^"]*)"') { $Matches[1] } else { '?' }
        $task = if ($_ -match '<Task>([^<]*)</Task>\s*</RenderingInfo>' -or $_ -match '<EventName>([^<]*)<') { $Matches[1] } else { '?' }
        $keywords = if ($_ -match '<Keywords>(0x[0-9a-fA-F]+)<') { $Matches[1] } else { '?' }
        "$provider | $task | $keywords"
    } | Group-Object | Sort-Object Count -Descending | Select-Object -First 60 Count, Name | Format-Table -Wrap

    if (-not $control -or -not $curlLookups -or -not $ownEvents) { throw 'A control was not recorded, so this proves nothing' }
    if ($own -or $ownLookups) { throw 'The app used the network' }
}
