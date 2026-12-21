package io.silentsuite.sync

import android.app.Application
import android.os.Bundle
import androidx.test.runner.AndroidJUnitRunner
import io.silentsuite.sync.ui.setup.RegistryProcessBoundaryProbe
import io.silentsuite.sync.ui.webapp.WebAppActivity

/** Captures registry process-boundary evidence before the real application starts. */
class SilentSuiteTestRunner : AndroidJUnitRunner() {
    private var registryBoundaryProbe = false
    private var webFixtureAtStart = false

    override fun onCreate(arguments: Bundle?) {
        registryBoundaryProbe = arguments?.getString(RegistryProcessBoundaryProbe.RUNNER_ARGUMENT) == "true"
        webFixtureAtStart = arguments?.getString(WEB_FIXTURE_AT_START) == "true"
        super.onCreate(arguments)
    }

    /** Only the registry process-boundary lane opts in; every other lane is unchanged. */
    override fun callApplicationOnCreate(app: Application) {
        if (registryBoundaryProbe) RegistryProcessBoundaryProbe.captureBeforeLaunch(app)
        // The app's start-up reconciles web-home profiles against the bundle, so a step that needs the
        // fixture bundle in a fresh process gets it before Application.onCreate, not inside the test.
        if (webFixtureAtStart) WebAppActivity.assetsOverride = context.assets
        super.callApplicationOnCreate(app)
    }

    companion object {
        /** Runner argument for the app upgrade steps of run-registry-process-boundary.sh. */
        const val WEB_FIXTURE_AT_START = "webFixtureBundleAtStart"
    }
}
