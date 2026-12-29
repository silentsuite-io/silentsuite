# SPDX-License-Identifier: AGPL-3.0-only
# Proves that the app, while it runs on the made-up account, opens no network connection and looks
# up no name. With a real account it may only talk to the test server. Windows itself records both for every process. Run -Start before the app and -Report
# after it, as administrator.
param([switch] $Start, [switch] $Report, [string] $ProcessList, [string] $Server, [switch] $SelfTest)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$connections = '{0CCE9226-69AE-11D9-BED3-505054503030}' # Audit "Filtering Platform Connection".
$starts = '{0CCE922B-69AE-11D9-BED3-505054503030}' # Audit "Process Creation".
$names = 'Microsoft-Windows-DNS-Client/Operational'
$telemetry = '{4F50731A-89CF-4782-B3E0-DCE8C90476BA}'
$controlId = '5B1E1C52-8C0C-4E0B-9C5E-3F1B6A0D7E21'
$trace = "$env:RUNNER_TEMP/microsoft-telemetry.etl"

# A provider joins a group by its traits: total size, name, then size, type 1 (group) and the group.
$source = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public sealed class Telemetry
{
    [StructLayout(LayoutKind.Sequential)]
    struct Parameters { public int Version, Property, Flags; public Guid Source; public IntPtr Filters; public int FilterCount; }

    [DllImport("advapi32", CharSet = CharSet.Unicode)] static extern int ControlTraceW(ulong handle, string name, byte[] properties, int what);
    [DllImport("advapi32")]
    static extern int EnableTraceEx2(ulong session, in Guid id, int what, byte level, ulong any, ulong all, int wait, in Parameters parameters);

    // Microsoft's keywords for what may be sent: critical, measures and telemetry.
    const ulong Sent = 0xE00000000000;

    // Add-EtwTraceProvider takes the ID of a group for one of a provider.
    public static void Record(string session, string group)
    {
        var properties = new byte[120 + 4096]; // EVENT_TRACE_PROPERTIES, then the names of the file and the session.
        BitConverter.GetBytes(properties.Length).CopyTo(properties, 0);
        BitConverter.GetBytes(0x20000).CopyTo(properties, 44);
        BitConverter.GetBytes(120).CopyTo(properties, 112);
        BitConverter.GetBytes(120 + 2048).CopyTo(properties, 116);
        Check((uint)ControlTraceW(0, session, properties, 0));
        var handle = BitConverter.ToUInt64(properties, 8);
        var isGroup = new Parameters { Version = 2, Property = 0x20 };
        Check((uint)EnableTraceEx2(handle, new Guid(group), 1, 5, Sent, 0, 0, isGroup));
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Descriptor { public ushort Id; public byte Version, Channel, Level, Opcode; public ushort Task; public ulong Keyword; }

    [DllImport("advapi32")] static extern uint EventRegister(in Guid id, IntPtr callback, IntPtr context, out ulong handle);
    [DllImport("advapi32")] static extern uint EventSetInformation(ulong handle, int kind, byte[] data, int size);
    [DllImport("advapi32")] static extern byte EventProviderEnabled(ulong handle, byte level, ulong keyword);
    [DllImport("advapi32")] static extern uint EventWrite(ulong handle, in Descriptor descriptor, uint count, IntPtr data);
    [DllImport("advapi32")] static extern uint EventUnregister(ulong handle);

    public static bool Write(string id, string group)
    {
        var traits = new MemoryStream();
        var writer = new BinaryWriter(traits);
        var name = Encoding.UTF8.GetBytes("SilentSuite-Control\0");
        writer.Write((ushort)(2 + name.Length + 19));
        writer.Write(name);
        writer.Write((ushort)19);
        writer.Write((byte)1);
        writer.Write(new Guid(group).ToByteArray());

        Check(EventRegister(new Guid(id), IntPtr.Zero, IntPtr.Zero, out var handle));
        Check(EventSetInformation(handle, 2, traits.ToArray(), (int)traits.Length));
        Thread.Sleep(500);
        var enabled = EventProviderEnabled(handle, 4, Sent) != 0;
        Check(EventWrite(handle, new Descriptor { Id = 1, Level = 4, Keyword = Sent }, 0, IntPtr.Zero));
        EventUnregister(handle);
        return enabled;
    }

    public long All, Controls, App;
    public readonly Dictionary<string, long> Groups = new(StringComparer.CurrentCultureIgnoreCase);
    readonly Dictionary<int, List<(DateTime Time, string Name)>> starts = new();

    public void AddStart(int number, DateTime time, string name)
    {
        if (!starts.TryGetValue(number, out var history)) starts[number] = history = new();
        history.Add((time, name));
    }

    // Same as Get-Program below: the last recorded start at or before this event owns the PID.
    bool IsApp(string one)
    {
        var process = Regex.Match(one, "ProcessID=\"(\\d+)\"");
        if (!process.Success || !starts.TryGetValue(int.Parse(process.Groups[1].Value), out var history)) return false;
        var stamp = Regex.Match(one, "SystemTime=\"([^\"]+)\"", RegexOptions.IgnoreCase);
        if (!stamp.Success) return false;
        var time = DateTimeOffset.Parse(stamp.Groups[1].Value, CultureInfo.InvariantCulture).LocalDateTime;
        for (int i = history.Count - 1; i >= 0; i--)
            if (history[i].Time <= time)
                return history[i].Name.Equals("SilentSuite.exe", StringComparison.OrdinalIgnoreCase);
        return false;
    }

    static string Field(string one, string pattern)
    {
        var match = Regex.Match(one, pattern, RegexOptions.IgnoreCase);
        return match.Success ? match.Groups[1].Value : null;
    }

    public void Read(string file, string control) => CountLines(File.ReadLines(file), control);

    // A trace can contain millions of app events. Keep only the current event and the counts.
    public void CountLines(IEnumerable<string> lines, string control)
    {
        var text = new StringBuilder();
        foreach (var line in lines)
        {
            text.AppendLine(line);
            if (!line.Contains("</Event>")) continue;
            var one = text.ToString();
            text.Clear();
            All++;
            if (one.Contains(control, StringComparison.OrdinalIgnoreCase)) Controls++;
            if (!IsApp(one)) continue;
            App++;
            var provider = Field(one, "<Provider Name=\"([^\"]*)\"") ?? "?";
            var task = Field(one, @"<Task>([^<]*)</Task>\s*</RenderingInfo>") ?? Field(one, "<EventName>([^<]*)<") ?? "?";
            var keywords = Field(one, "<Keywords>(0x[0-9a-fA-F]+)<") ?? "?";
            var key = $"{provider} | {task} | {keywords}";
            Groups.TryGetValue(key, out var count);
            Groups[key] = count + 1;
        }
    }

    static void Check(uint error)
    {
        if (error != 0) throw new System.ComponentModel.Win32Exception((int)error);
    }
}
'@
Add-Type -TypeDefinition $source -IgnoreWarnings

# -SelfTest alone needs neither Windows event logs nor a connection.
if ($SelfTest -or ($Report -and -not $Server)) {
    $sample = [Telemetry]::new()
    $startTime = ([DateTimeOffset]'2025-01-01T10:00:00Z').LocalDateTime
    $sample.AddStart(42, $startTime, 'SilentSuite.exe')
    $sample.AddStart(42, $startTime.AddMinutes(1), 'other.exe')
    $sample.AddStart(42, $startTime.AddMinutes(2), 'SILENTSUITE.EXE')
    $sample.CountLines([string[]]@(
        '<Event ProcessID="42" SystemTime="2025-01-01T09:59:59Z"></Event>'
        '<Event ProcessID="42" SystemTime="2025-01-01T10:00:00Z"><Provider Name="UI"/>'
        '<Keywords>0x0</Keywords><RenderingInfo><Task>Paint</Task></RenderingInfo></Event>'
        '<Event ProcessID="42" SystemTime="2025-01-01T10:01:00Z"></Event>'
        '<Event ProcessID="42" SystemTime="2025-01-01T11:02:00+01:00"><Provider Name="UI"/><EventName>Paint</EventName><Keywords>0x0</Keywords></Event>'
        '<Event ProcessID="42" SystemTime="2025-01-01T10:02:01Z"></Event>'
        '<Event ProcessID="42"></Event>'
        ('<Event ProcessID="99" SystemTime="2025-01-01T10:00:00Z">' + $controlId + '</Event>')
    ), $controlId)
    if ($sample.All -ne 7 -or $sample.Controls -ne 1 -or $sample.App -ne 3 -or
        $sample.Groups.Count -ne 2 -or $sample.Groups['UI | Paint | 0x0'] -ne 2 -or $sample.Groups['? | ? | ?'] -ne 1) {
        throw 'Telemetry counts did not match the sample with a reused process ID'
    }
}

if ($Start) {
    wevtutil sl Security /ms:1073741824
    auditpol /set /subcategory:$connections /success:enable /failure:enable | Out-Null
    auditpol /set /subcategory:$starts /success:enable | Out-Null
    wevtutil sl $names /e:true /q:true
    # Every provider that Microsoft marks as telemetry is in this group.
    New-EtwTraceSession -Name ss-telemetry -LocalFilePath $trace | Out-Null
    [Telemetry]::Record('ss-telemetry', $telemetry)
}

if ($Report) {
    # Without a program that does connect, an empty log would prove nothing.
    $curl = Start-Process curl.exe '-s', '--max-time', '30', '-o', 'NUL', 'https://github.com' -PassThru -NoNewWindow
    if (-not $curl.WaitForExit(35000)) {
        $curl.Kill()
        throw 'The curl network control did not exit within 35 seconds'
    }
    if ($curl.ExitCode -eq 28) { throw 'The curl network control timed out after 30 seconds' }
    if ($curl.ExitCode -ne 0) { throw "The curl network control failed with exit code $($curl.ExitCode)" }
    Start-Sleep -Seconds 3
    $ids = [Collections.Generic.HashSet[int]]::new([int[]](Get-Content $ProcessList))
    "Processes of the app: $($ids.Count)"

    # Windows gives the number of a process that has ended to another one. So this asks which program had it then.
    $programs = @{}
    Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4688 } -Oldest | ForEach-Object {
        $number = [int]$_.Properties[4].Value
        if (-not $ids.Contains($number)) { return }
        if (-not $programs[$number]) { $programs[$number] = [Collections.Generic.List[object]]::new() }
        $programs[$number].Add([pscustomobject]@{ Time = $_.TimeCreated; Name = Split-Path $_.Properties[5].Value -Leaf })
    }
    $unknown = @($ids | Where-Object { 'SilentSuite.exe' -notin $programs[$_].Name })
    if ($unknown) { throw "The start of $($unknown.Count) processes of the app was not recorded, so this proves nothing" }
    function Get-Program([int] $Number, [DateTime] $Time) {
        ($programs[$Number] | Where-Object { $_.Time -le $Time } | Select-Object -Last 1).Name
    }

    $all = Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 5154, 5155, 5156, 5157, 5158, 5159 } | ForEach-Object {
        $data = @{}
        foreach ($field in ([xml]$_.ToXml()).Event.EventData.Data) { $data[$field.Name] = $field.'#text' }
        [pscustomobject]$data
    }
    $control = @($all | Where-Object { $_.Application -like '*\curl.exe' })
    $own = @($all | Where-Object { $_.Application -like '*\silentsuite.exe' -and $ids.Contains([int]$_.ProcessID) })
    "Recorded connections: $(@($all).Count), of curl: $($control.Count), of the app: $($own.Count)"
    $own | Group-Object DestAddress, DestPort | Format-Table Count, Name

    $lookups = @(Get-WinEvent -FilterHashtable @{ LogName = $names; Id = 3006 })
    $sameNumber = @($lookups | Where-Object { $ids.Contains($_.ProcessId) } |
            Select-Object @{ n = 'Name'; e = { $_.Properties[0].Value } }, @{ n = 'Program'; e = { Get-Program $_.ProcessId $_.TimeCreated } })
    # One without a program counts as the app's.
    $ownLookups = @($sameNumber | Where-Object { -not $_.Program -or $_.Program -eq 'SilentSuite.exe' })
    $curlLookups = @($lookups | Where-Object { $_.ProcessId -eq $curl.Id })
    "Recorded name lookups: $($lookups.Count), of curl: $($curlLookups.Count), of the app: $($ownLookups.Count)"
    $sameNumber | Group-Object Program, Name | Format-Table Count, Name
    if (-not $control -or -not $curlLookups) { throw 'A control was not recorded, so this proves nothing' }

    if ($Server) {
        # A line without a destination is the app's own end of a connection.
        $others = @($own | Where-Object { $_.DestAddress -and $_.DestAddress -ne '127.0.0.1' })
        $otherNames = @($ownLookups | Where-Object { $_.Name.TrimEnd('.') -ne $Server })
        if (-not ($own | Where-Object DestAddress)) { throw 'No connection to the test server was recorded' }
        if ($others -or $otherNames) { throw 'The app used the network for something else' }
        return
    }

    # What Microsoft's libraries hand to Windows. Only names are printed. Windows decides by its own
    # privacy settings what it sends on, so this is information and not a failure.
    # An event of our own, from a provider in the same group, shows whether the recording works.
    "Windows says the control is enabled: $([Telemetry]::Write($controlId, $telemetry))"
    Stop-EtwTraceSession -Name ss-telemetry
    tracerpt $trace -o "$trace.xml" -of XML -y | Out-Null
    "Size of the recording: {0:N0} MB" -f ((Get-Item "$trace.xml").Length / 1MB)
    $events = [Telemetry]::new()
    foreach ($number in $programs.Keys) {
        foreach ($entry in $programs[$number]) {
            $events.AddStart($number, $entry.Time, $entry.Name)
        }
    }
    $events.Read("$trace.xml", $controlId)
    "Recorded telemetry events: $($events.All), of the control: $($events.Controls)"
    if (-not $events.Controls) { 'The control is missing, so the next number proves nothing.' }
    "Telemetry events of the app: $($events.App)"
    $events.Groups.GetEnumerator() | Sort-Object Value -Descending |
        Select-Object -First 60 @{ n = 'Count'; e = { $_.Value } }, @{ n = 'Name'; e = { $_.Key } } | Format-Table -Wrap

    if ($own -or $ownLookups) { throw 'The app used the network' }
}
