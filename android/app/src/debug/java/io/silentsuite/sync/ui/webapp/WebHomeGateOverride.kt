/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import androidx.annotation.VisibleForTesting

internal object WebHomeGateOverride {
    @VisibleForTesting
    @Volatile
    var forceOff = false

    /**
     * Off unless a tester asks for it on the device, so one debug build serves both ways:
     * `adb shell setprop log.tag.SilentSuiteOwnServer VERBOSE`, then stop and open the app. Release builds have a constant.
     */
    @VisibleForTesting
    @Volatile
    var customServers = runCatching {
        android.util.Log.isLoggable("SilentSuiteOwnServer", android.util.Log.VERBOSE)
    }.getOrDefault(false)
}
