// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal static class Saves
{
    // What became of a change that got no answer. A sync may have found it on the server meanwhile,
    // and then the core no longer knows it.
    public static async Task<SaveResult> CheckSave(this CoreClient core, string saveId)
    {
        try
        {
            return await core.RetrySave(saveId);
        }
        catch (CoreException.NotFound)
        {
            return new SaveResult.Saved();
        }
    }
}
