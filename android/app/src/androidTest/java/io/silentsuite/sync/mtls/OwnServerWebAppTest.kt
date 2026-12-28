/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.mtls

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import com.etebase.client.Client
import com.etebase.client.FetchOptions
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.webapp.CustomServerHome
import io.silentsuite.sync.ui.webapp.DeviceSignOut
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebSignInActivity
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The packaged web app itself, not the small fixture bundle, with an account on the user's own server:
 * a real server below a base path, behind a private CA and a required client certificate.
 *
 * Runs only in the mutual TLS lane (android/scripts/run-mtls-runtime.sh), after [MtlsRuntimeTest], whose
 * certificates it uses. Each step is a process of its own, so every step after the first is a restart:
 * `signIn` online, `offline` while the server is out of reach, `signOut` online again.
 * The runner turns the web home for own servers on before the app starts, see SilentSuiteTestRunner.
 */
@RunWith(AndroidJUnit4::class)
class OwnServerWebAppTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val arguments = InstrumentationRegistry.getArguments()
    private val device = UiDevice.getInstance(instrumentation)
    private val manager = AccountManager.get(context)
    private val origin = requireNotNull(EtebaseClientCertificates.origin(SERVER.toHttpUrl()))

    @Test
    fun packagedWebAppOnAnOwnServer() {
        val step = arguments.getString("ownServerWeb")
        assumeTrue("only the mutual TLS lane passes ownServerWeb", step != null)
        assertTrue("FIXTURE: the runner turns own servers on", CustomServerHome.enabled())
        val name = requireNotNull(arguments.getString("ownServerUser"))
        val password = requireNotNull(arguments.getString("ownServerPassword"))
        try {
            when (step) {
                "signIn" -> signIn(name, password)
                "offline" -> offline(name)
                "signOut" -> signOut(name, password)
                else -> throw AssertionError("unknown step $step")
            }
        } catch (failure: Throwable) {
            runCatching { screenshot("own-server-$step-failed") }
            throw failure
        }
    }

    /**
     * Signs in on the web page, opens the calendar, adds an event that reaches the server and turns on the
     * offline copy. Without that choice the next step's calendar would rightly stay empty.
     */
    private fun signIn(name: String, password: String) {
        for (permission in listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
            Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS, Manifest.permission.POST_NOTIFICATIONS))
            shell("pm grant ${context.packageName} $permission")
        EtebaseClientCertificates.setAlias(context, origin, CERTIFICATE)
        val observer = online { http ->
            com.etebase.client.Account.signup(Client.create(http, SERVER), User(name, "$name@example.invalid"), password).save(null)
        }

        ActivityScenario.launchActivityForResult(WebSignInActivity::class.java).use { scenario ->
            await("the sign-in page") { evaluate("document.readyState") == "complete" }
            press("Own server")
            // The person leaves out the last slash; the whole path still is the server's.
            type("#server", SERVER.trimEnd('/'))
            pressOn("form button[type=submit]")
            type("#username", name)
            type("#password", password)
            screenshot("own-server-sign-in")
            pressOn("form button[type=submit]")
            await("the new account") { account(name) != null }
            assertEquals(Activity.RESULT_OK, scenario.result.resultCode)
        }
        val account = requireNotNull(account(name))
        val row = row(account)
        assertEquals(SERVER, manager.getUserData(account, AccountSettings.KEY_URI))
        // Android's own setup page is another test's subject. This is what it saves for "In SilentSuite":
        // the page shows every type and the phone's adapters stay off, so every change here is the page's.
        val policy = SystemSyncPolicy(context)
        assertEquals(SystemSyncPolicy.Result.APPLIED, policy.saveSetupModes(account, row.creationId,
            SystemSyncPolicy.Type.entries.associateWith { SystemSyncPolicy.Mode.WEB_ONLY }))
        assertEquals(true, policy.configureSetup(account))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))

        home(row) {
            await("the calendar on the server") { online { http -> calendars(http, observer) } == 1 }
            addEvent(FIRST)
            await("the event on the server") { events(observer) == listOf(FIRST) }
            screenshot("own-server-event")
            val token = requireNotNull(SessionBlob.token(session(account)))
            assertFalse("the page holds no token of the server",
                token in evaluate("JSON.stringify(localStorage) + JSON.stringify(sessionStorage) + document.cookie").toString())
            evaluate("location.assign('/settings/experimental/')")
            pressOn("#offline-copy")
            await("the offline copy") { shows("Offline copy ready.") }
            screenshot("own-server-offline-copy")
            leave()
        }
    }

    /** A new process while the server is out of reach: the calendar opens, takes a change and warns about it at sign-out. */
    private fun offline(name: String) {
        val account = requireNotNull(account(name)) { "the account is gone after a restart" }
        val row = row(account)
        assertTrue("FIXTURE: the server is out of reach", runCatching { events(session(account)) }.isFailure)
        home(row) {
            await("the saved event") { shows(FIRST) }
            addEvent(SECOND)
            assertEquals("the page counts it", "1 change is only on this device. Logging out deletes it.", reviewSignOut())
            screenshot("own-server-review")
            press("Continue to confirmation")
            question(1)
            screenshot("own-server-question")
            device.findObject(By.res("android:id/button2")).click()
            await("the calendar after Cancel") { shows(FIRST) && shows(SECOND) }
            assertEquals(row, row(requireNotNull(account(name)) { "Cancel removed the account" }))
            assertNull("no sign-out is left", DeviceSignOut.readMarker(context))
            leave()
        }
    }

    /** The server is back: the kept change arrives once. Then a sign-out with another unsent change, this time confirmed. */
    private fun signOut(name: String, password: String) {
        val account = requireNotNull(account(name)) { "the account is gone after a restart" }
        val row = row(account)
        val session = session(account)
        home(row) {
            await("the offline event on the server") { events(session) == listOf(FIRST, SECOND) }
            assertTrue("the page shows both", shows(FIRST) && shows(SECOND))
            // Without its certificate the page cannot send the next one.
            EtebaseClientCertificates.setAlias(context, origin, null)
            addEvent(THIRD)
            assertEquals("1 change is only on this device. Logging out deletes it.", reviewSignOut())
            press("Continue to confirmation")
            question(1)
            // Only so that Android can end the session on the server; the page is behind the question now.
            EtebaseClientCertificates.setAlias(context, origin, CERTIFICATE)
            device.findObject(By.res("android:id/button1")).click()
            await("the account is removed") { account(name) == null }
            await("the sign-out is finished") { DeviceSignOut.readMarker(context) == null }
        }
        var live: Boolean? = null
        instrumentation.runOnMainSync { live = WebCalendar.get().records()?.any { it.owner == row && it.live } }
        assertEquals("the page's copy is given up", false, live)
        assertTrue("the server ended the session", runCatching { events(session) }.isFailure)
        // The account itself is untouched, and nothing was sent twice.
        val fresh = online { http ->
            com.etebase.client.Account.login(Client.create(http, SERVER), name, password).save(null)
        }
        assertEquals(listOf(FIRST, SECOND), events(fresh).filter { it != THIRD })
    }

    // The page

    private fun home(row: ExactAccountIdentity, block: () -> Unit) {
        ActivityScenario.launch<WebAppActivity>(
            WebAppActivity.homeIntent(context, Account(row.name, row.type), row.creationId)).use {
            await("the calendar") { evaluate("location.pathname") == "/calendar/" && has("[data-floating-add]") }
            block()
        }
    }

    private fun addEvent(title: String) {
        pressOn("[data-floating-add]")
        type("[role=dialog] input[aria-label='Event title']", title)
        press("Done")
        await("$title in the calendar") { !has("[role=dialog]") && shows(title) }
    }

    /** Opens the page's own sign-out review and returns what it says about unsent changes. */
    private fun reviewSignOut(): String {
        press("User menu")
        press("Sign out")
        // It counts first; the button waits for that.
        await("the review") { find("Continue to confirmation", "true") == true }
        return evaluate("document.querySelector('[role=dialog] p[role=status]').textContent").toString()
    }

    private fun question(changes: Int) {
        val text = context.resources.getQuantityString(R.plurals.device_sign_out_unsynced, changes, changes)
        assertNotNull("Android's question", device.wait(Until.findObject(By.textContains(text)), 20_000))
    }

    /** As a person leaves: the app goes to the background and may be ended there. */
    private fun leave() {
        device.pressHome()
        SystemClock.sleep(3_000)
    }

    private fun has(selector: String) = evaluate("!!document.querySelector(${JSONObject.quote(selector)})") == true

    private fun shows(text: String) =
        evaluate("(document.querySelector('main') || document.body).textContent.includes(${JSONObject.quote(text)})") == true

    /** Runs [then] with `b`, the enabled button or link of that name, or answers false. */
    private fun find(name: String, then: String) = evaluate("""
        (() => {
          const b = [...document.querySelectorAll('button, a')].find((e) => !e.disabled &&
            (e.getAttribute('aria-label') || e.textContent).trim() === ${JSONObject.quote(name)});
          return b ? ($then) : false;
        })()
    """.trimIndent())

    private fun press(name: String) = await("the button $name") { find(name, "b.click(), true") == true }

    private fun pressOn(selector: String) = await("the button $selector") {
        evaluate("(() => { const b = document.querySelector(${JSONObject.quote(selector)}); " +
            "return b && !b.disabled ? (b.click(), true) : false; })()") == true
    }

    private fun type(selector: String, value: String) = await("the field $selector") {
        evaluate("""
            (() => {
              const field = document.querySelector(${JSONObject.quote(selector)});
              if (!field) return false;
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSONObject.quote(value)});
              field.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()
        """.trimIndent()) == true
    }

    private fun resumed(): Activity? {
        var activity: Activity? = null
        instrumentation.runOnMainSync {
            activity = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).singleOrNull()
        }
        return activity
    }

    /** The answer of the page in front, or null while there is none. */
    private fun evaluate(script: String): Any? {
        val activity = resumed()
        var answer: String? = null
        val answered = CountDownLatch(1)
        instrumentation.runOnMainSync {
            val view = when (activity) {
                is WebAppActivity -> activity.webViewForTesting
                is WebSignInActivity ->
                    (activity.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as? ViewGroup)?.getChildAt(0) as? WebView
                else -> null
            }
            if (view == null) answered.countDown()
            else view.evaluateJavascript(script) { answer = it; answered.countDown() }
        }
        answered.await(15, TimeUnit.SECONDS)
        return JSONTokener(answer ?: "null").nextValue()
    }

    private fun await(what: String, reached: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 90_000
        var failure: Throwable? = null
        while (true) {
            if (runCatching(reached).onFailure { failure = it }.getOrDefault(false)) return
            if (SystemClock.uptimeMillis() > deadline) {
                runCatching { screenshot("own-server-not-reached") }
                throw AssertionError("$what: not reached. In front: ${resumed()?.javaClass?.simpleName} " +
                    evaluate("location.pathname + ' ' + document.body.innerText.slice(0, 1500)"), failure)
            }
            SystemClock.sleep(300)
        }
    }

    // Android and the server

    private fun account(name: String): Account? =
        manager.getAccountsByType(App.accountType).singleOrNull { it.name == name }

    private fun row(account: Account) = ExactAccountIdentity(account.type, account.name,
        requireNotNull(manager.getUserData(account, AccountSettings.KEY_CREATION_ID)))

    private fun session(account: Account): String =
        requireNotNull(manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION))

    /** Android's client with the certificate chosen now. */
    private fun <T> online(block: (OkHttpClient) -> T): T =
        HttpClient.Builder(context, networkLogging = false).build().use { http ->
            block(EtebaseClientCertificates.httpClient(context, http.okHttpClient, SERVER))
        }

    private fun calendars(http: OkHttpClient, session: String): Int =
        com.etebase.client.Account.restore(Client.create(http, SERVER), session, null).collectionManager
            .list(Constants.ETEBASE_TYPE_CALENDAR, FetchOptions()).data.count { !it.isDeleted }

    /** The titles of all events the server holds, decrypted, each as often as it is there. */
    private fun events(session: String): List<String> = online { http ->
        val collections = com.etebase.client.Account.restore(Client.create(http, SERVER), session, null).collectionManager
        collections.list(Constants.ETEBASE_TYPE_CALENDAR, FetchOptions()).data.filter { !it.isDeleted }.flatMap { calendar ->
            collections.getItemManager(calendar).list(FetchOptions()).data.filter { !it.isDeleted }
                .map { item -> item.contentString.lineSequence().first { it.startsWith("SUMMARY") }.substringAfter(':').trim() }
        }.sorted()
    }

    private fun shell(command: String): ByteArray =
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
            .use { it.readBytes() }

    private fun screenshot(name: String) {
        SystemClock.sleep(500)
        val image = instrumentation.uiAutomation.takeScreenshot() ?: throw AssertionError("no screenshot")
        val directory = File(context.filesDir, "mtls-screenshots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private companion object {
        /** tests/mtls/Caddyfile answers only below this path on this port. */
        const val SERVER = "https://localhost:8444/sync/"
        /** Installed by MtlsRuntimeTest. */
        const val CERTIFICATE = "Allowed device"
        const val FIRST = "Garden plan"
        const val SECOND = "Offline plan"
        const val THIRD = "Unsent plan"
    }
}
