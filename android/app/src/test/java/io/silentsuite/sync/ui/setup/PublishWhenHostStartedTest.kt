package io.silentsuite.sync.ui.setup

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class PublishWhenHostStartedTest {
    private class Owner : LifecycleOwner {
        override val lifecycle: LifecycleRegistry = LifecycleRegistry.createUnsafe(this)
    }

    private val hostOwner = Owner()
    private val fragmentOwner = Owner()
    private val host get() = hostOwner.lifecycle
    private val fragment get() = fragmentOwner.lifecycle
    private var published = 0

    private fun stopBoth() {
        for (lifecycle in listOf(host, fragment)) {
            lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
            lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        }
    }

    @Test fun `a result that arrives during a stop waits for the host, not the fragment, and publishes once`() {
        stopBoth()
        publishWhenHostStarted(fragment, host) { published++ }
        assertEquals(0, published)

        // On the way back a fragment starts before its host activity.
        fragment.handleLifecycleEvent(Lifecycle.Event.ON_START)
        assertEquals(0, published)
        host.handleLifecycleEvent(Lifecycle.Event.ON_START)
        assertEquals(1, published)

        host.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        host.handleLifecycleEvent(Lifecycle.Event.ON_START)
        assertEquals(1, published)
        assertEquals(0, host.observerCount)
        assertEquals(0, fragment.observerCount)
    }

    @Test fun `a started host publishes at once`() {
        host.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        fragment.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        publishWhenHostStarted(fragment, host) { published++ }
        assertEquals(1, published)
    }

    @Test fun `destroying the fragment drops the publication`() {
        stopBoth()
        publishWhenHostStarted(fragment, host) { published++ }
        fragment.handleLifecycleEvent(Lifecycle.Event.ON_DESTROY)
        host.handleLifecycleEvent(Lifecycle.Event.ON_START)
        assertEquals(0, published)
        assertEquals(0, host.observerCount)
    }

    @Test fun `both sign-in fragments publish through the host wait and dismiss in the publication`() {
        for (name in listOf("DetectConfigurationFragment.kt", "LoginCredentialsChangeFragment.kt")) {
            val source = File("src/main/java/io/silentsuite/sync/ui/setup/$name").readText()
            assertTrue(name, source.contains("publishWhenHostStarted(lifecycle, host.lifecycle) { onLoadFinished(data) }"))
            val finish = source.substringAfter("private fun onLoadFinished(").substringBefore("\n    private fun ")
            assertTrue(name, finish.contains("dismissAllowingStateLoss()"))
        }
    }
}
