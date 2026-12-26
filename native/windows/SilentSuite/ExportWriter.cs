// SPDX-License-Identifier: AGPL-3.0-only
using System.IO.Compression;

namespace SilentSuite;

internal static class ExportWriter
{
    // Build beside the selected file so publication is a single move. Never truncate a
    // previous export if serialization fails or the account changes while writing.
    internal static async Task<bool> Write(string destination, bool replace, bool zip,
        IReadOnlyList<(string Name, byte[] Bytes)> files, Func<Task<bool>> stillCurrent)
    {
        if (files.Count == 0 || (!zip && files.Count != 1)) throw new InvalidDataException();
        var temporary = Path.Combine(Path.GetDirectoryName(destination)!, Path.GetRandomFileName());
        var created = false;
        try
        {
            await using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                65536, FileOptions.Asynchronous))
            {
                created = true;
                if (!zip) await stream.WriteAsync(files[0].Bytes);
                else await Task.Run(() => Archive(stream, files));
            }
            if (!await stillCurrent()) return false;
            File.Move(temporary, destination, replace);
            created = false;
            return true;
        }
        finally
        {
            if (created) File.Delete(temporary);
        }
    }

    private static void Archive(Stream stream, IReadOnlyList<(string Name, byte[] Bytes)> files)
    {
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, bytes) in files)
        {
            if (string.IsNullOrWhiteSpace(name) || name is "." or ".." || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
                || name.Contains('\\') || name.Contains('/') || name.Contains(':') || !names.Add(name))
                throw new InvalidDataException();
            using var entry = archive.CreateEntry(name).Open();
            entry.Write(bytes);
        }
    }
}
