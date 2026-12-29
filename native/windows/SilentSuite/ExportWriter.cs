// SPDX-License-Identifier: AGPL-3.0-only
using System.IO.Compression;
using System.Text;
using SilentSuite.Core;

namespace SilentSuite;

internal static class ExportWriter
{
    // Only the writer joins components. Check compatibility forms and Windows aliases
    // as well, but keep the spelling supplied by the core in the archive.
    private static string Component(string name)
    {
        var key = name.Normalize(NormalizationForm.FormKC);
        if (string.IsNullOrWhiteSpace(key) || key[0] is ' ' or '.' || key[^1] is ' ' or '.'
            || key.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || key.Any(char.IsControl)
            || key.IndexOfAny(['<', '>', ':', '"', '/', '\\', '|', '?', '*']) >= 0)
            throw new InvalidDataException();
        var stem = key.Split('.', 2)[0].TrimEnd().ToUpperInvariant();
        if (stem is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$"
            || (stem.Length == 4 && (stem[..3] is "COM" or "LPT") && char.IsAsciiDigit(stem[3])))
            throw new InvalidDataException();
        return key;
    }

    internal static string Extension(ListKind? kind, string name)
    {
        Component(name);
        var extension = kind switch
        {
            null or ListKind.Note => ".zip",
            ListKind.Contact => ".vcf",
            _ => ".ics",
        };
        if (!name.EndsWith(extension, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        return extension;
    }

    // Build beside the selected file so publication is a single move. Never truncate a
    // previous export if serialization fails or the account changes while writing.
    internal static async Task<bool> Write(string destination, bool replace, ListKind? kind,
        IReadOnlyList<ExportFile> files, IReadOnlyList<string> folders, Func<Task<bool>> stillCurrent)
    {
        var zip = kind is null or ListKind.Note;
        if (!zip)
        {
            if (files.Count != 1 || folders.Count != 0 || files[0].Folder is not null) throw new InvalidDataException();
            Extension(kind, files[0].Name);
        }
        var temporary = Path.Combine(Path.GetDirectoryName(destination)!, Path.GetRandomFileName());
        var created = false;
        try
        {
            await using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                65536, FileOptions.Asynchronous))
            {
                created = true;
                if (!zip) await stream.WriteAsync(files[0].Bytes);
                else await Task.Run(() => Archive(stream, kind is null, files, folders));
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

    private static void Archive(Stream stream, bool all, IReadOnlyList<ExportFile> files, IReadOnlyList<string> folders)
    {
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        HashSet<string> roots = all ? ["silentsuite-calendar.ics", "silentsuite-tasks.ics", "silentsuite-contacts.vcf"] : [];
        var prefix = all ? "silentsuite-notes/" : "";
        if (!all && folders.Count == 0) throw new InvalidDataException();
        if (all && folders.Count > 0) archive.CreateEntry(prefix);

        var declared = new HashSet<string>(StringComparer.Ordinal);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var folder in folders)
        {
            if (!names.Add(Component(folder))) throw new InvalidDataException();
            declared.Add(folder);
            archive.CreateEntry($"{prefix}{folder}/");
        }
        foreach (var file in files)
        {
            var path = file.Name;
            if (file.Folder is { } folder)
            {
                if (!declared.Contains(folder) || !file.Name.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
                    || !names.Add($"{folder}/{Component(file.Name)}")) throw new InvalidDataException();
                path = $"{prefix}{folder}/{file.Name}";
            }
            else if (!roots.Remove(file.Name)) throw new InvalidDataException();
            using var entry = archive.CreateEntry(path).Open();
            entry.Write(file.Bytes);
        }
        if (roots.Count != 0) throw new InvalidDataException();
    }
}
