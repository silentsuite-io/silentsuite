package io.silentsuite.sync

import android.app.Application
import android.os.Bundle
import androidx.test.runner.AndroidJUnitRunner
import io.silentsuite.sync.ui.setup.RegistryProcessBoundaryProbe
import io.silentsuite.sync.ui.webapp.WebHomeGateOverride

/** Captures registry process-boundary evidence before the real application starts. */
class SilentSuiteTestRunner : AndroidJUnitRunner() {
    private var registryBoundaryProbe = false
    private var ownServerWeb = false

    override fun onCreate(arguments: Bundle?) {
        registryBoundaryProbe = arguments?.getString(RegistryProcessBoundaryProbe.RUNNER_ARGUMENT) == "true"
        ownServerWeb = arguments?.getString("ownServerWeb") != null
        super.onCreate(arguments)
    }

    /** Only the registry process-boundary and own-server lanes opt in; every other lane is unchanged. */
    override fun callApplicationOnCreate(app: Application) {
        if (registryBoundaryProbe) RegistryProcessBoundaryProbe.captureBeforeLaunch(app)
        // The app checks its web homes as it starts, so a restart must find own servers already on.
        if (ownServerWeb) WebHomeGateOverride.customServers = true
        super.callApplicationOnCreate(app)
    }
}
