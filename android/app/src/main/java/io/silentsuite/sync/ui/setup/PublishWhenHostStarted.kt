package io.silentsuite.sync.ui.setup

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver

/**
 * Runs [publish] once, on the main thread, as soon as [host] is started.
 *
 * A sign-in can finish while the user is in another app (the authenticator). On the way back a
 * fragment starts before its host activity, and the login screen's operation guard only accepts a
 * started host, so waiting on the fragment alone would publish too early and be refused. Destroying
 * [fragment] drops the publication.
 */
internal fun publishWhenHostStarted(fragment: Lifecycle, host: Lifecycle, publish: () -> Unit) {
    if (fragment.currentState == Lifecycle.State.DESTROYED || host.currentState == Lifecycle.State.DESTROYED) return
    if (host.currentState.isAtLeast(Lifecycle.State.STARTED)) {
        publish()
        return
    }
    var done = false
    lateinit var onHost: LifecycleEventObserver
    lateinit var onFragment: LifecycleEventObserver
    fun finish() {
        done = true
        host.removeObserver(onHost)
        fragment.removeObserver(onFragment)
    }
    onHost = LifecycleEventObserver { _, event ->
        if (!done && event == Lifecycle.Event.ON_START) {
            finish()
            publish()
        } else if (!done && event == Lifecycle.Event.ON_DESTROY) {
            finish()
        }
    }
    onFragment = LifecycleEventObserver { _, event ->
        if (!done && event == Lifecycle.Event.ON_DESTROY) finish()
    }
    fragment.addObserver(onFragment)
    host.addObserver(onHost)
}
