// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal static class ImportReader
{
    // After approval the core can advance periodic sync between import steps.
    internal static bool CanProceed(SyncStatus? status, bool approved) =>
        status is { LastSynced: not null } &&
        (status.Phase == SyncPhase.Idle || (approved && status.Phase == SyncPhase.Syncing));

    internal static Dictionary<string, string> DestinationNames(ItemList[] lists)
    {
        // Number once before hiding read-only destinations in the file picker.
        var names = lists.ToDictionary(list => list.Id, list => list.Name, StringComparer.Ordinal);
        foreach (var group in lists.GroupBy(list => list.Name.Trim(), StringComparer.OrdinalIgnoreCase))
        {
            var count = group.Count();
            if (count < 2) continue;
            var number = 0;
            foreach (var list in group.OrderBy(list => list.Id, StringComparer.Ordinal))
                names[list.Id] = $"{++number} of {count} · {list.Color} · {list.Name}";
        }
        return names;
    }

    internal static string[] Extensions(ListKind kind) => kind switch
    {
        ListKind.Event => [".ics"],
        ListKind.Task => [".ics", ".csv"],
        ListKind.Contact => [".vcf"],
        ListKind.Note => [".md"],
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };

    internal static async Task<ImportFile[]> Read(ListKind kind, string[] paths, CancellationToken token)
    {
        if (paths.Length is 0 or > 10_000) throw new InvalidDataException();
        var limit = kind switch
        {
            ListKind.Note => 512 * 1024,
            ListKind.Contact => 50 * 1024 * 1024,
            _ => 10 * 1024 * 1024,
        };
        var extensions = Extensions(kind);
        var remaining = 64 * 1024 * 1024;
        var files = new List<ImportFile>();
        foreach (var path in paths)
        {
            token.ThrowIfCancellationRequested();
            if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\", StringComparison.Ordinal) ||
                new DriveInfo(Path.GetPathRoot(path)!).DriveType == DriveType.Network) throw new NotSupportedException();
            if (!extensions.Contains(Path.GetExtension(path), StringComparer.OrdinalIgnoreCase))
                throw new InvalidDataException();

            // Check the open file before allocating. Never read unbounded data if it grows.
            using var stream = File.OpenRead(path);
            var length = stream.Length;
            if (length > limit || length > remaining) throw new InvalidDataException();
            var bytes = new byte[(int)length];
            await stream.ReadExactlyAsync(bytes, token);
            if (stream.Length != length) throw new IOException();
            remaining -= bytes.Length;
            var modified = new DateTimeOffset(File.GetLastWriteTimeUtc(stream.SafeFileHandle));
            files.Add(new ImportFile(Path.GetFileName(path), bytes, modified.ToUnixTimeMilliseconds()));
        }
        return files.ToArray();
    }
}
