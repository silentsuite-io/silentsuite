// SPDX-License-Identifier: AGPL-3.0-only
using System.Reflection;

namespace SilentSuite;

// Every build so far is a test build. It has its own names, so that the first release never opens its
// data and both can be on one computer. A release changes them here and in SilentSuite.csproj.
internal static class Product
{
    public const string Name = "SilentSuite Test";
    public const string Id = "SilentSuite.Desktop.Test";
    // In the local, not the roaming data. The Bridge uses the folder "SilentSuite".
    public const string Folder = "SilentSuite Desktop Test";

    // With the commit and its day if the build was given them, see SilentSuite.csproj.
    public static string Version =>
        typeof(Product).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "";
}
