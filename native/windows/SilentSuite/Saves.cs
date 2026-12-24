// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal static class Saves
{
    // What became of a change that got no answer. A sync may have found it on the server meanwhile,
    // and then the core no longer lists it.
    public static async Task<SaveResult> CheckSave(this CoreClient core, string saveId)
    {
        var waiting = await core.UnconfirmedSaves();
        return waiting.Any(save => save.SaveId == saveId) ? await core.RetrySave(saveId) : new SaveResult.Saved();
    }
}
