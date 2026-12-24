// SPDX-License-Identifier: AGPL-3.0-only
using System.ComponentModel;
using System.Runtime.InteropServices;
using SilentSuite.Core;

namespace SilentSuite;

// Keeps the session for the next start, encrypted by Windows for this user (DPAPI). The Credential
// Manager would do the same but takes 2560 bytes at most. The core calls this on its own thread. An
// error may end up in a log, so none says anything about the content.
internal sealed class SessionFile(string folder) : SecretStore
{
    private const int NoPrompt = 1; // CRYPTPROTECT_UI_FORBIDDEN

    private readonly string file = Path.Combine(folder, "session");
    private readonly string next = Path.Combine(folder, "session.new");

    // Null if there is none. Throws if there is one that Windows cannot decrypt, for example after an
    // administrator has reset the password.
    public byte[]? Load() => File.Exists(file) ? Convert(File.ReadAllBytes(file), CryptUnprotectData) : null;

    // Replaced in one step: a crash leaves the old session or the new one.
    public void Save(byte[] secret)
    {
        Directory.CreateDirectory(folder);
        using (var stream = new FileStream(next, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            stream.Write(Convert(secret, CryptProtectData));
            stream.Flush(flushToDisk: true);
        }
        File.Move(next, file, overwrite: true);
    }

    public void Delete()
    {
        File.Delete(next);
        File.Delete(file);
    }

    private static byte[] Convert(byte[] data, Conversion conversion)
    {
        var pinned = GCHandle.Alloc(data, GCHandleType.Pinned);
        try
        {
            var input = new Blob { Size = data.Length, Data = pinned.AddrOfPinnedObject() };
            if (!conversion(ref input, 0, 0, 0, 0, NoPrompt, out var output))
            {
                throw new Win32Exception(Marshal.GetLastPInvokeError());
            }
            var result = new byte[output.Size];
            Marshal.Copy(output.Data, result, 0, output.Size);
            // One of the two is the session itself. Do not leave it in memory that is given back.
            Marshal.Copy(new byte[output.Size], 0, output.Data, output.Size);
            LocalFree(output.Data);
            return result;
        }
        finally
        {
            pinned.Free();
        }
    }

    private delegate bool Conversion(
        ref Blob input, nint description, nint entropy, nint reserved, nint prompt, int flags, out Blob output);

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob
    {
        public int Size;
        public nint Data;
    }

    [DllImport("crypt32.dll", SetLastError = true)]
    private static extern bool CryptProtectData(
        ref Blob input, nint description, nint entropy, nint reserved, nint prompt, int flags, out Blob output);

    [DllImport("crypt32.dll", SetLastError = true)]
    private static extern bool CryptUnprotectData(
        ref Blob input, nint description, nint entropy, nint reserved, nint prompt, int flags, out Blob output);

    [DllImport("kernel32.dll")]
    private static extern nint LocalFree(nint memory);
}
