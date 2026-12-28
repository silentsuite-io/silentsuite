package io.silentsuite.sync.mtls

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.Application
import android.app.Dialog
import android.app.admin.DevicePolicyManager
import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.CalendarContract
import android.util.Base64
import android.widget.TextView
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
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
import io.silentsuite.sync.ClientCertificateAlerts
import io.silentsuite.sync.Constants
import io.silentsuite.sync.ui.webapp.CustomSyncServer
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.notes.edit.UnsyncedNotes
import io.silentsuite.sync.syncadapter.SyncNotification
import io.silentsuite.sync.ui.ChangeEncryptionPasswordActivity
import io.silentsuite.sync.ui.ClientCertificateActivity
import io.silentsuite.sync.ui.ClientCertificateSelection
import io.silentsuite.sync.ui.CurrentAccountSignOutState
import io.silentsuite.sync.ui.CurrentAccountSignOutViewModel
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.BaseConfigurationFinder
import io.silentsuite.sync.ui.setup.LoginCredentials
import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy
import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy.Message
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.WebSessionAdmission
import io.silentsuite.sync.ui.webapp.CustomServerHome
import io.silentsuite.sync.ui.webapp.DeviceSignOut
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfile
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.WebHomeGateOverride
import okhttp3.HttpUrl.Companion.toHttpUrl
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
import java.io.ByteArrayInputStream
import java.io.File
import java.net.URI
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.cert.Certificate
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Client certificates against a real proxy: the self-hosting guide's Caddy client
 * authentication with a leaf allowlist (tests/mtls), in front of a synthetic server.
 *
 * Runs only in the mutual TLS lane (android/scripts/run-mtls-runtime.sh), which makes the test
 * package the device owner, lets this app install its own synthetic certificates in Android's
 * KeyChain, and passes the proxy URL as `mtlsServer`. Elsewhere it is skipped.
 */
@RunWith(AndroidJUnit4::class)
class MtlsRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val server: String? = InstrumentationRegistry.getArguments().getString("mtlsServer")

    private fun shell(command: String): ByteArray =
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
            .use { it.readBytes() }

    private fun fixture(name: String): ByteArray = shell("cat /data/local/tmp/mtls/$name").also {
        check(it.isNotEmpty()) { "FIXTURE: /data/local/tmp/mtls/$name is missing" }
    }

    private fun certificates(name: String): List<Certificate> =
        CertificateFactory.getInstance("X.509").generateCertificates(ByteArrayInputStream(fixture(name))).toList()

    private fun privateKey(name: String): PrivateKey {
        val body = String(fixture(name)).lines().filterNot { it.startsWith("-----") }.joinToString("")
        return KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(Base64.decode(body, Base64.DEFAULT)))
    }

    private fun screenshot(name: String) {
        SystemClock.sleep(500)
        val image = instrumentation.uiAutomation.takeScreenshot() ?: throw AssertionError("no screenshot")
        val directory = File(context.filesDir, "mtls-screenshots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    @Test
    fun proxyAlertsSettingsRowAndNotification() {
        assumeTrue("only the mutual TLS lane passes mtlsServer", server != null)
        assumeTrue("grant and revoke need API 31", Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        val url = server!!
        val origin = requireNotNull(EtebaseClientCertificates.origin(url.toHttpUrl()))
        val policy = context.getSystemService(DevicePolicyManager::class.java)
        assertTrue("FIXTURE: the lane delegates certificate installation to the app",
            DevicePolicyManager.DELEGATION_CERT_INSTALL in policy.getDelegatedScopes(null, context.packageName))

        // The proxy's server CA as a user CA: debug builds trust user CAs (network_security_config).
        assertTrue(policy.installCaCert(null, certificates("server-ca.pem").single().encoded))
        val aliases = mapOf("allowed" to "Allowed device", "removed" to "Removed device", "untrusted" to "Untrusted device")
        for ((device, alias) in aliases)
            assertTrue(policy.installKeyPair(null, privateKey("$device-key.pem"),
                certificates("$device-chain.pem").toTypedArray(), alias, true))
        val allowed = aliases.getValue("allowed")

        val username = "mtls" + UUID.randomUUID().toString().replace("-", "").take(10)
        val password = UUID.randomUUID().toString()
        EtebaseClientCertificates.setAlias(context, origin, allowed)
        HttpClient.Builder(context).build().use { http ->
            com.etebase.client.Account.signup(EtebaseClientCertificates.client(context, http.okHttpClient, url),
                User(username, "$username@example.invalid"), password).logout()
        }

        fun signIn(alias: String?): BaseConfigurationFinder.Configuration {
            EtebaseClientCertificates.setAlias(context, origin, alias)
            return BaseConfigurationFinder(context, LoginCredentials(URI(url), username, password)).findInitialConfiguration()
        }
        // The sign-in screen's own classification of each refusal. On a mismatch the message also carries
        // what Android's TLS stack reports for a plain request without a certificate, over HTTP/2 and HTTP/1.1.
        val mismatches = mutableListOf<String>()
        fun refused(expected: Message, alias: String?) {
            val error = signIn(alias).error
            val actual = LoginFailureMessagePolicy.messageFor(error)
            if (actual != expected) mismatches += "$alias: expected $expected, got $actual from ${chain(error)}"
        }
        refused(Message.ClientCertificateRequired, null)
        refused(Message.ClientCertificateRejected, aliases.getValue("removed"))
        refused(Message.ClientCertificateRejected, aliases.getValue("untrusted"))
        // Access to the allowed key withdrawn in Android: no certificate is sent at all.
        assertTrue(policy.revokeKeyPairFromApp(null, allowed, context.packageName))
        refused(Message.ClientCertificateRequired, allowed)
        EtebaseClientCertificates.setAlias(context, origin, null)
        assertTrue((mismatches + transportFailures(url)).joinToString("\n"), mismatches.isEmpty())
        assertTrue(policy.grantKeyPairToApp(null, allowed, context.packageName))
        val config = signIn(allowed)
        assertNull(config.error)
        assertNotNull(config.etebaseSession)

        // Prove the signed-in SDK can use the restricted Android client through the same
        // private CA and KeyChain selection. No WebView or second sign-in is involved.
        val selected = requireNotNull(CustomSyncServer.fromAccount(url, emptySet()))
        HttpClient.Builder(context, interactiveCertificates = false, networkLogging = false).build().use { http ->
            val tls = EtebaseClientCertificates.httpClient(context, http.okHttpClient, url)
            val client = selected.restrict(tls)
            assertEquals(listOf(okhttp3.Protocol.HTTP_1_1), client.protocols)
            val restored = com.etebase.client.Account.restore(Client.create(client, selected.base.toString()),
                requireNotNull(config.etebaseSession), null)
            restored.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
        }

        ownServerSignInAndOut(selected) { EtebaseClientCertificates.setAlias(context, origin, it) }

        val manager = AccountManager.get(context)
        val account = Account(config.userName, App.accountType)
        val creationId = "mtls-" + UUID.randomUUID()
        check(manager.addAccountExplicitly(account, null, Bundle().apply {
            putString(AccountSettings.KEY_CREATION_ID, creationId)
        }))
        try {
            // This test drives the session itself; keep Android's own sync adapters off.
            for (authority in listOf(App.addressBooksAuthority, CalendarContract.AUTHORITY)) {
                ContentResolver.setIsSyncable(account, authority, 0)
                ContentResolver.setSyncAutomatically(account, authority, false)
            }
            AccountSettings.setUserData(manager, account, config.url, config.userName)
            val settings = AccountSettings(context, account)
            settings.etebaseSession = config.etebaseSession
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))

            // A background attempt's record, as the sync adapters and Notes keep it.
            fun background(alias: String?): Message? {
                EtebaseClientCertificates.setAlias(context, origin, alias)
                val alerts = ClientCertificateAlerts()
                ClientCertificateAlerts.track(alerts) {
                    runCatching {
                        HttpClient.Builder(context).build().use { http ->
                            EtebaseLocalCache.getEtebase(context, http.okHttpClient, settings).collectionManager
                                .list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
                        }
                    }
                }
                return alerts.current
            }
            assertEquals(Message.ClientCertificateRequired, background(null))
            assertEquals(Message.ClientCertificateRejected, background(aliases.getValue("removed")))
            assertNull(background(allowed))
            EtebaseClientCertificates.setAlias(context, origin, null)

            notificationOpensCertificatePanel(account, creationId)
            val host = "${origin.host}:${origin.port}"
            // Preserve the screenshot names consumed by run-mtls-runtime.sh.
            awaitSummary(account, context.getString(R.string.app_settings_client_certificate_none, host))
            screenshot("advanced-none-en")

            val row = ExactAccountIdentity(account.type, account.name, creationId)
            val beforeChoice = checkNotNull(ClientCertificateSelection.read(context, row))
            beforeChoice.applyIfCurrent(context, allowed)
            // A late result from a chooser opened before this selection must not replace it.
            beforeChoice.applyIfCurrent(context, aliases.getValue("removed"))
            assertTrue(EtebaseClientCertificates.alias(context, origin) == allowed)
            instrumentation.runOnMainSync { resumedPanel()?.recreate() }
            awaitSummary(account, context.getString(R.string.app_settings_client_certificate_selected, allowed, host))
            screenshot("advanced-selected-en")
            val german = context.createConfigurationContext(
                android.content.res.Configuration(context.resources.configuration).apply { setLocale(Locale.GERMAN) })
            try {
                instrumentation.runOnMainSync { AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags("de")) }
                awaitSummary(account, german.getString(R.string.app_settings_client_certificate_selected, allowed, host))
                screenshot("advanced-selected-de")
                instrumentation.runOnMainSync {
                    val panel = checkNotNull(resumedPanel())
                    assertEquals(row, panel.row)
                    val clear = panel.findViewById<android.view.View>(R.id.certificate_clear)
                    assertTrue(clear.isShown)
                    assertTrue(clear.performClick())
                    assertTrue(!clear.isShown)
                }
                assertNull(EtebaseClientCertificates.alias(context, origin))
            } finally {
                instrumentation.runOnMainSync { AppCompatDelegate.setApplicationLocales(LocaleListCompat.getEmptyLocaleList()) }
            }
            UiDevice.getInstance(instrumentation).pressHome()

            webHomeUsesTheCertificate(ExactAccountIdentity(account.type, account.name, creationId), url, username,
                requireNotNull(settings.etebaseSession)) { EtebaseClientCertificates.setAlias(context, origin, it) }
        } finally {
            EtebaseClientCertificates.setAlias(context, origin, null)
            manager.removeAccountExplicitly(account)
        }
    }

    /**
     * What the sign-in page asks Android to do for the user's own server, up to the finished row, and the
     * sign-out that ends its session. The page itself never takes part: it only gets the outcome.
     */
    private fun ownServerSignInAndOut(selected: CustomSyncServer, choose: (String?) -> Unit) {
        val name = "own" + UUID.randomUUID().toString().replace("-", "").take(10)
        val password = UUID.randomUUID().toString()
        val base = selected.base.toString()
        fun <T> online(block: (okhttp3.OkHttpClient) -> T): T =
            HttpClient.Builder(context, networkLogging = false).build().use { http ->
                block(EtebaseClientCertificates.httpClient(context, http.okHttpClient, base))
            }
        choose("Allowed device")
        online { http ->
            com.etebase.client.Account.signup(Client.create(http, base), User(name, "$name@example.invalid"), password).logout()
        }
        fun signIn(secret: String = password, wanted: Boolean = true) = WebSessionAdmission(context)
            .signIn(selected, name, secret, { _, _, _ -> null }) { wanted }
        fun works(session: String): Boolean = online { http ->
            runCatching {
                com.etebase.client.Account.restore(Client.create(http, base), session, null)
                    .collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
            }.isSuccess
        }

        choose(null)
        assertEquals(WebSessionAdmission.Outcome.Rejected("certificateRequired"), signIn())
        choose("Allowed device")
        assertEquals(WebSessionAdmission.Outcome.Rejected("credentials"), signIn(secret = "wrong"))
        assertEquals(WebSessionAdmission.Outcome.Rejected("cancelled"), signIn(wanted = false))
        val manager = AccountManager.get(context)
        val account = Account(name, App.accountType)
        assertFalse("nothing is written before", account in manager.getAccountsByType(account.type))
        try {
            val made = signIn()
            assertTrue("$made", made is WebSessionAdmission.Outcome.Committed)
            val row = ExactAccountIdentity(account.type, name, (made as WebSessionAdmission.Outcome.Committed).creationId)
            assertEquals(base, manager.getUserData(account, AccountSettings.KEY_URI))
            assertNull("Android's own session", manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED))
            assertNull("no renewal", manager.getUserData(account, AccountSettings.KEY_ETEBASE_REFRESH))
            val session = requireNotNull(manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION))
            assertEquals(name, SessionBlob.identity(session)?.username)
            assertEquals(WebSessionAdmission.Outcome.Rejected("exists"), signIn())
            assertTrue("a refused second sign-in ends only its own session", works(session))

            // Interrupted before the web home was enabled: opening setup repairs exactly this row.
            WebAppActivity.assetsOverride = instrumentation.context.assets
            assertTrue("the old overview stays while this is off", WebHome.needsOldOverview(context, row))
            WebHomeGateOverride.customServers = true
            assertFalse("no old overview once it is on", WebHome.needsOldOverview(context, row))
            var profile: WebCalendarProfile? = null
            instrumentation.runOnMainSync {
                WebCalendar.get().repairShared(row)
                profile = WebCalendar.get().enabledProfile(row)
            }
            assertEquals(base, requireNotNull(profile) { "no web home" }.server)

            val changed = changePassword(account, row.creationId, password, UUID.randomUUID().toString())
            assertEquals("still the same account", name, SessionBlob.identity(changed)?.username)
            assertTrue("the new session works", works(changed))
            assertFalse("the server ended the earlier session", works(session))
            assertEquals("the old password is refused", WebSessionAdmission.Outcome.Rejected("credentials"), signIn())

            // Without these the app cannot count the phone's copies and rightly refuses an answer given for none.
            for (permission in listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
                Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS))
                shell("pm grant ${context.packageName} $permission")
            val copies = requireNotNull(DeviceSignOut.nativeKeys(context, row)) { "the phone's copies cannot be counted" }
            assertEquals("nothing unsent on the phone", emptySet<String>(), copies)
            val store = ViewModelStore()
            lateinit var model: CurrentAccountSignOutViewModel
            try {
                instrumentation.runOnMainSync {
                    model = ViewModelProvider(store, ViewModelProvider.AndroidViewModelFactory(
                        context.applicationContext as Application))[CurrentAccountSignOutViewModel::class.java]
                    val bound = requireNotNull(profile)
                    model.initialize(account, row.creationId, DeviceSignOut.Seams(context, row, bound.name, bound.generation))
                    model.confirmDevice(UnsyncedNotes(0, 0, unreadable = false), copies)
                    model.begin()
                }
                val deadline = SystemClock.uptimeMillis() + 30_000
                while (model.state.value !is CurrentAccountSignOutState.Complete && SystemClock.uptimeMillis() < deadline)
                    SystemClock.sleep(100)
                val done = model.state.value
                assertTrue("$done", done is CurrentAccountSignOutState.Complete)
                assertFalse((done as CurrentAccountSignOutState.Complete).sessionsUnverified)
                assertFalse("the session ended at once, not in a later retry", done.serverSignOutRetries)
            } finally {
                instrumentation.runOnMainSync { store.clear() }
            }
            assertFalse(account in manager.getAccountsByType(account.type))
            assertFalse("the server ended the session", works(changed))
        } finally {
            WebHomeGateOverride.customServers = false
            WebAppActivity.assetsOverride = null
            manager.removeAccountExplicitly(account)
        }
    }

    /** Android's own password screen, as the web settings and recovery open it. Returns the row's new session. */
    private fun changePassword(account: Account, creationId: String, old: String, new: String): String {
        val manager = AccountManager.get(context)
        fun session() = manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION)
        val before = session()
        ChangeEncryptionPasswordActivity.syncRequestOverride = { _, _ -> }
        try {
            ActivityScenario.launch<ChangeEncryptionPasswordActivity>(
                ChangeEncryptionPasswordActivity.newIntent(context, account, creationId)).use { scenario ->
                scenario.onActivity {
                    it.progress = Dialog(it)
                    it.changePasswordDo(old, new)
                }
                val deadline = SystemClock.uptimeMillis() + 60_000
                while (session() == before && SystemClock.uptimeMillis() < deadline) SystemClock.sleep(200)
            }
        } finally {
            ChangeEncryptionPasswordActivity.syncRequestOverride = null
        }
        return requireNotNull(session()).also { assertFalse("the password did not change", it == before) }
    }

    /**
     * The bundled web home of this account: the page's calls reach the server over Android's client
     * certificate and private CA, while the page itself neither reaches it nor sees the access token.
     * The page is the small fixture bundle, so the script speaks the channel itself.
     */
    private fun webHomeUsesTheCertificate(row: ExactAccountIdentity, url: String, username: String, session: String,
                                          choose: (String?) -> Unit) {
        val token = requireNotNull(SessionBlob.token(session))
        fun setHome(enabled: Boolean): Boolean {
            var done = false
            instrumentation.runOnMainSync { done = WebHome.setChoice(context, row, enabled) }
            return done
        }
        choose("Allowed device")
        // Android's permission question would cover the home, which hands over nothing while it is behind it.
        check(AccountSettings.writeVerified(AccountManager.get(context), Account(row.name, row.type),
            AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try {
            assertFalse("off by default", setHome(true))
            WebHomeGateOverride.customServers = true
            assertTrue(setHome(true))
            ActivityScenario.launch<WebAppActivity>(
                WebAppActivity.homeIntent(context, Account(row.name, row.type), row.creationId)).use { scenario ->
                fun evaluate(script: String): Any? {
                    var answer: String? = null
                    val answered = CountDownLatch(1)
                    scenario.onActivity { activity ->
                        requireNotNull(activity.webViewForTesting) { "no web view" }
                            .evaluateJavascript(script) { answer = it; answered.countDown() }
                    }
                    assertTrue("the page answers", answered.await(15, TimeUnit.SECONDS))
                    return JSONTokener(answer ?: "null").nextValue()
                }
                fun await(what: String, script: String): JSONObject {
                    val deadline = SystemClock.uptimeMillis() + 60_000
                    while (true) {
                        val state = evaluate(script)
                        if (state is JSONObject && state.has("done")) return state
                        if (SystemClock.uptimeMillis() > deadline) throw AssertionError("$what: $state")
                        SystemClock.sleep(200)
                    }
                }
                await("page", "document.readyState === 'complete' && window.silentSuiteAndroidServer ? { done: true } : document.readyState")
                evaluate(OWN_SERVER_PAGE)
                val first = await("first run", "window.own")
                assertEquals("$first", "$url $username", first.optString("bound"))
                val seed = first.optString("seed")
                // Android hands the keys only to its start page, and only while the home is in front.
                val place = "$first; page ${evaluate("location.pathname + ' ' + document.visibilityState")}, " +
                    "home ${scenario.state}, in front: " +
                    String(shell("dumpsys activity activities")).lineSequence().filter { "ResumedActivity" in it }.joinToString { it.trim() }
                assertEquals(place, CustomServerHome.PAGE_TOKEN, SessionBlob.token(seed))
                assertEquals(username, SessionBlob.identity(seed)?.username)
                assertEquals("handed over once", "refused", first.optString("again"))
                assertTrue("$first", first.optString("whoami").let { it.startsWith("200 ") && username in it })
                assertEquals("Android alone signs out", "refused", first.optString("logout"))
                assertEquals("blocked", first.optString("direct"))
                assertFalse("no token in the page", token in first.toString())

                fun again(): String {
                    evaluate("window.own = {}; window.ownCall('authentication/whoami/').then((a) => { window.own = { done: true, answer: a } }); 0")
                    return await("another call", "window.own").optString("answer")
                }
                // Android's choice of certificate applies to the page's next call.
                choose(null)
                assertEquals("network", again())
                choose("Allowed device")
                assertTrue(again().startsWith("200 "))
            }
        } finally {
            setHome(false)
            WebHomeGateOverride.customServers = false
            WebAppActivity.assetsOverride = null
        }
    }

    /** The exception chains of one plain request to [url] without a certificate, for failure messages. */
    private fun transportFailures(url: String): String = listOf(
        listOf(okhttp3.Protocol.HTTP_2, okhttp3.Protocol.HTTP_1_1), listOf(okhttp3.Protocol.HTTP_1_1)
    ).joinToString("\n") { protocols ->
        val failure = runCatching {
            HttpClient.Builder(context).build().use { http ->
                val client = http.okHttpClient.newBuilder().protocols(protocols).build()
                client.newCall(okhttp3.Request.Builder().url(url + "api/v1/authentication/is_etebase/").build())
                    .execute().use { "HTTP ${it.code} ${it.protocol}" }
            }
        }
        "$protocols: " + (failure.exceptionOrNull()?.let(::chain) ?: failure.getOrNull())
    }

    private fun chain(error: Throwable?): String =
        generateSequence(error) { it.cause }.take(8).joinToString(" <- ") { "${it.javaClass.name}: ${it.message}" }

    /** Posts the background notification and opens it from the shade, as a person would. */
    private fun notificationOpensCertificatePanel(account: Account, creationId: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            shell("pm grant ${context.packageName} ${Manifest.permission.POST_NOTIFICATIONS}")
        SyncNotification.notifyClientCertificate(context, account, creationId, Message.ClientCertificateRequired)
        val device = UiDevice.getInstance(instrumentation)
        device.openNotification()
        val text = context.getString(R.string.sync_client_certificate_required)
        val entry = device.wait(Until.findObject(By.text(text)), 10_000) ?: throw AssertionError("notification not shown")
        screenshot("notification-en")
        entry.click()
        val deadline = SystemClock.uptimeMillis() + 10_000
        while (true) {
            var route: ExactAccountIdentity? = null
            instrumentation.runOnMainSync { route = resumedPanel()?.row }
            if (route == ExactAccountIdentity(account.type, account.name, creationId)) return
            if (SystemClock.uptimeMillis() > deadline) throw AssertionError("notification did not open the exact certificate panel")
            SystemClock.sleep(100)
        }
    }

    private fun resumedPanel(): ClientCertificateActivity? =
        ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
            .filterIsInstance<ClientCertificateActivity>().singleOrNull()

    /** Waits until the resumed certificate panel shows the account with [summary]. */
    private fun awaitSummary(account: Account, summary: String) {
        val deadline = SystemClock.uptimeMillis() + 10_000
        while (true) {
            var shown: String? = null
            instrumentation.runOnMainSync {
                val activity = resumedPanel()?.takeIf { it.row.name == account.name } ?: return@runOnMainSync
                val owner = activity.findViewById<TextView>(R.id.certificate_account)
                assertEquals(account.name, owner.text.toString())
                assertEquals(activity.getColor(R.color.semantic_on_surface), owner.currentTextColor)
                shown = activity.findViewById<TextView>(R.id.certificate_summary).text.toString()
            }
            if (shown == summary) return
            if (SystemClock.uptimeMillis() > deadline) throw AssertionError("Client certificate summary did not refresh")
            SystemClock.sleep(100)
        }
    }

    private companion object {
        /** A minimal page side of the own-server channel; its results land in `window.own`. */
        val OWN_SERVER_PAGE = """
            (() => {
              const bridge = window.silentSuiteAndroidServer, asked = {}, own = window.own = {};
              let count = 0;
              const send = (frame) => bridge.postMessage(JSON.stringify({ v: 1, ...frame }));
              bridge.addEventListener('message', ({ data }) => {
                const frame = JSON.parse(data), call = asked[frame.id];
                if (!call) return;
                if (frame.op === 'head') { call.status = frame.status; return; }
                if (frame.op !== 'data') return call.done(frame);
                call.body += atob(frame.data);
                if (frame.last) call.done(call); else send({ id: frame.id, op: 'ack', seq: frame.seq });
              });
              const ask = (frame) => new Promise((done) => {
                const id = 'probe-' + ++count;
                asked[id] = { done, body: '' };
                send({ id, ...frame });
              });
              const pause = (ms) => new Promise((done) => setTimeout(done, ms));
              const open = (method, path) => ask({ op: 'open', method, path, query: '', accept: 'application/json', type: '', size: 0 });
              window.ownCall = async (path) => { const a = await open('GET', path); return a.code || a.status + ' ' + a.body; };
              (async () => {
                let bound, seed;
                for (let i = 0; i < 20 && !(bound && bound.op === 'bound'); i++) {
                  bound = await Promise.race([ask({ op: 'bind' }), pause(1000)]);
                  if (bound && bound.op !== 'bound') await pause(500);
                }
                own.bound = bound && bound.server + ' ' + bound.username;
                for (let i = 0; i < 20 && !(seed && seed.body); i++) {
                  seed = await ask({ op: 'adopt' });
                  if (!seed.body) await pause(500);
                }
                own.seed = seed.body;
                own.again = (await ask({ op: 'adopt' })).code;
                own.whoami = await window.ownCall('authentication/whoami/');
                own.logout = (await open('POST', 'authentication/logout/')).code;
                own.direct = await fetch(bound.server + 'api/v1/authentication/is_etebase/', { mode: 'no-cors' })
                  .then(() => 'reached', () => 'blocked');
                own.done = true;
              })().catch((error) => { own.done = true; own.error = String(error); });
              return 0;
            })()
        """.trimIndent()
    }
}
