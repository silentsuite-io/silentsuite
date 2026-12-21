package io.silentsuite.sync.ui.setup

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** The prompt's lifecycle rules; the test thread plays the main thread. */
class MfaCodePromptTest {
    private val owner = object : LifecycleOwner {
        override val lifecycle: LifecycleRegistry = LifecycleRegistry.createUnsafe(this)
    }
    private val lifecycle get() = owner.lifecycle
    private val mainQueue = LinkedBlockingQueue<Runnable>()
    private val shown = LinkedBlockingQueue<Pair<MfaCodePrompt.Request, CompletableFuture<MfaCode?>>>()
    private val prompt = MfaCodePrompt(lifecycle, { mainQueue.put(it) }) { request, answer -> shown.put(request to answer) }

    private fun runMain() {
        while (true) (mainQueue.poll(200, TimeUnit.MILLISECONDS) ?: return).run()
    }

    private fun ask(previousCodeInvalid: Boolean = false, timeoutMillis: Long = 60_000): CompletableFuture<MfaCode?> {
        val result = CompletableFuture<MfaCode?>()
        thread { result.complete(prompt.requestCode(listOf("totp", "recovery"), previousCodeInvalid, timeoutMillis)) }
        return result
    }

    @Test fun `a stop before the challenge delays the prompt until the next start`() {
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        val result = ask()
        runMain()
        assertTrue(shown.isEmpty())

        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_START)
        val (request, answer) = shown.poll(5, TimeUnit.SECONDS)!!
        assertEquals("totp", request.method)
        answer.complete(MfaCode("totp", "123456"))

        assertEquals(MfaCode("totp", "123456"), result.get(5, TimeUnit.SECONDS))
    }

    @Test fun `an open prompt survives a stop and is answered after resuming`() {
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        val result = ask()
        runMain()
        val (_, answer) = shown.poll(5, TimeUnit.SECONDS)!!

        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        runMain()
        assertTrue("shown once", shown.isEmpty())
        assertTrue(!result.isDone)
        answer.complete(MfaCode("recovery", "K7M2-QX9D-4TRB-PL0A"))

        assertEquals("recovery", result.get(5, TimeUnit.SECONDS)?.method)
    }

    @Test fun `a retry after a wrong code shows the error and keeps the method`() {
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        val first = ask()
        runMain()
        shown.poll(5, TimeUnit.SECONDS)!!.second.complete(MfaCode("recovery", "WRONG"))
        first.get(5, TimeUnit.SECONDS)

        val retry = ask(previousCodeInvalid = true)
        runMain()
        val (request, answer) = shown.poll(5, TimeUnit.SECONDS)!!
        assertEquals(MfaCodePrompt.Request(listOf("totp", "recovery"), "recovery", true), request)
        answer.complete(MfaCode("recovery", "K7M2-QX9D-4TRB-PL0A"))
        assertEquals("K7M2-QX9D-4TRB-PL0A", retry.get(5, TimeUnit.SECONDS)?.code)
    }

    @Test fun `an unanswered prompt times out, closes, and ignores a late answer`() {
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        val result = ask(timeoutMillis = 300)
        runMain()
        val (_, answer) = shown.poll(5, TimeUnit.SECONDS)!!

        assertNull(result.get(5, TimeUnit.SECONDS))
        assertTrue("the answer is completed, which closes the prompt", answer.isDone)
        answer.complete(MfaCode("totp", "123456"))
        assertNull(answer.getNow(null))
    }

    @Test fun `destroying the screen answers null`() {
        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        val result = ask()
        runMain()
        shown.poll(5, TimeUnit.SECONDS)!!

        lifecycle.handleLifecycleEvent(Lifecycle.Event.ON_DESTROY)

        assertNull(result.get(5, TimeUnit.SECONDS))
    }
}
