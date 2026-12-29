/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.view.ViewGroup
import android.webkit.WebView
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The bundled sign-in page under the Content-Security-Policy the bundle contract generates (the
 * test bundle carries that exact policy; web CI checks the contract keeps data:): libsodium loads its
 * WebAssembly from a data: URL, so connect-src must keep data: and the page must be allowed to
 * compile it. The page also sees the setup bridge, and only in this screen.
 *
 * Password sign-in derives the key with Argon2 at 256 MiB, so the page must also be able to grow
 * one WebAssembly memory past that. Some 32-bit WebView renderers stop near 128 MiB, and then the
 * web sign-in fails before any server request. The fixture carries no Argon2 itself; growing the
 * memory checks the step that fails there.
 *
 * The page also follows the language chosen in the app: its storage is new at each sign-in, so it has
 * no preference of its own. All kept in one method so the runtime ledger is unchanged.
 */
@RunWith(AndroidJUnit4::class)
class WebSignInBundleRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    private fun evaluate(view: WebView, script: String): String {
        var result = ""
        val done = CountDownLatch(1)
        instrumentation.runOnMainSync { view.evaluateJavascript(script) { result = it; done.countDown() } }
        assertTrue("script answered", done.await(10, TimeUnit.SECONDS))
        return result
    }

    @Test
    fun theBundledSignInPageCanStartLibsodiumAndSeesTheSetupBridge() {
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try { probe() } finally { WebAppActivity.assetsOverride = null }
    }

    private fun probe() {
        ActivityScenario.launch(WebSignInActivity::class.java).use { scenario ->
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                // Without profiles the sign-in screen cannot isolate the page, so it does not open.
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
                return
            }
            var view: WebView? = null
            scenario.onActivity { activity ->
                val frame = activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as? ViewGroup
                view = frame?.getChildAt(0) as? WebView
            }
            val web = requireNotNull(view) { "sign-in view" }
            val deadline = System.currentTimeMillis() + 30_000
            while (evaluate(web, "document.readyState") != "\"complete\"" && System.currentTimeMillis() < deadline)
                Thread.sleep(200)
            evaluate(web, """
                window.__probe = 'pending';
                (async () => {
                  const wasm = await (await fetch('data:application/wasm;base64,AGFzbQEAAAA=')).arrayBuffer();
                  const module = await WebAssembly.compile(wasm);
                  // 4352 pages of 64 KiB: Argon2's 256 MiB plus room for its own data.
                  const memory = new WebAssembly.Memory({ initial: 1, maximum: 4352 });
                  memory.grow(4351);
                  const grown = memory.buffer.byteLength >= 256 * 1024 * 1024;
                  window.__probe = typeof silentSuiteAndroidSetup + ':' + (module instanceof WebAssembly.Module) + ':' + grown;
                })().catch((e) => { window.__probe = 'error:' + e.name; });
            """.trimIndent())
            var probe = "\"pending\""
            while (probe == "\"pending\"" && System.currentTimeMillis() < deadline) {
                Thread.sleep(200)
                probe = evaluate(web, "window.__probe")
            }
            assertEquals("\"object:true:true\"", probe)

            awaitLanguage(scenario) { it.startsWith("\"android-web-language:") }
        }
        // No page within the limit: the native sign-in takes over instead of an empty screen.
        WebSignInActivity.startTimeoutForTesting = 0L
        try {
            ActivityScenario.launchActivityForResult(WebSignInActivity::class.java).use {
                assertEquals(WebSignInActivity.RESULT_FAILED, it.result.resultCode)
            }
        } finally {
            WebSignInActivity.startTimeoutForTesting = null
        }
        val original = AppCompatDelegate.getApplicationLocales()
        // The language only changes from a live screen; the next launch reads it.
        fun choose(locales: LocaleListCompat) = ActivityScenario.launch(WebSignInActivity::class.java).use { scenario ->
            scenario.onActivity { AppCompatDelegate.setApplicationLocales(locales) }
        }
        try {
            choose(LocaleListCompat.forLanguageTags("de"))
            ActivityScenario.launch(WebSignInActivity::class.java).use { scenario ->
                awaitLanguage(scenario) { it == "\"android-web-language:de\"" }
            }
        } finally {
            choose(original)
        }
    }

    /** The served document's language comment. */
    private fun awaitLanguage(scenario: ActivityScenario<WebSignInActivity>, expected: (String) -> Boolean): String {
        val deadline = System.currentTimeMillis() + 30_000
        var language = ""
        while (System.currentTimeMillis() < deadline) {
            val answered = CountDownLatch(1)
            var answer = ""
            scenario.onActivity { activity ->
                val frame = activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as? ViewGroup
                (frame?.getChildAt(0) as? WebView)?.evaluateJavascript(
                    "(Array.from(document.childNodes).find(n => n.nodeType === 8 && n.data.startsWith('android-web-language:')) || {}).data"
                ) { answer = it; answered.countDown() }
            }
            if (answered.await(2, TimeUnit.SECONDS)) language = answer
            if (expected(language)) return language
            Thread.sleep(200)
        }
        throw AssertionError("Unexpected page language: $language")
    }
}
