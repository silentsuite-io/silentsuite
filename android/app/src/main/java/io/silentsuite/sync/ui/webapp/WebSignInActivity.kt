/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.AccountManager
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.security.KeyChain
import android.view.Menu
import android.view.MenuItem
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.widget.Toolbar
import androidx.core.content.ContextCompat
import androidx.core.view.MenuItemCompat
import androidx.lifecycle.lifecycleScope
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ProfileStore
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.UnsyncedNotesEntry
import io.silentsuite.sync.ui.WebViewActivity
import io.silentsuite.sync.ui.appDialog
import io.silentsuite.sync.ui.applySystemBarInsetsAsPadding
import io.silentsuite.sync.ui.setup.MfaCodePrompt
import io.silentsuite.sync.ui.setup.SessionHandoff
import io.silentsuite.sync.ui.setup.WebSessionAdmission
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.io.SequenceInputStream
import java.net.URI
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Signs in once through the bundled web app and hands that session to a new Android account.
 *
 * The page runs in a fresh storage profile that is deleted afterwards; the account's web home
 * later receives its copy of the session from the account itself. Only this view gets the setup
 * bridge, and the bridge answers only a verified bundled sign-in document while the screen is
 * in front. At the user's own server Android signs in itself, so this page never holds a token
 * for it and can only name the server it already had checked. Nothing here saves the view's state, so no credential reaches saved state or intents.
 */
class WebSignInActivity : BaseActivity() {
    override val firstRunBackground get() = true
    override val statusBarMatchesPage get() = true

    private val unsyncedNotes = UnsyncedNotesEntry(this)
    private var webView: WebView? = null
    private var profileName: String? = null
    private val handoff = SessionHandoff { SystemClock.elapsedRealtime() }
    private val loads = AtomicLong()
    @Volatile private var servedMarker: Pair<Long, String>? = null
    private var verifiedLoad = -1L
    private var resumed = false
    /** The user's own server, checked and kept here for the page now loaded. */
    private var ownServer: CustomSyncServer? = null
    // Leaving while the account is being created would strand it without its setup screen.
    private val stayWhileAdmitting = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = Unit
    }
    private var admitting = false
        set(value) {
            field = value
            stayWhileAdmitting.isEnabled = value
        }
    private var pageLost = false
    /** The existing row to sign in again for, instead of adding one. */
    private val recovering: ExactAccountIdentity? by lazy {
        val name = intent.getStringExtra(EXTRA_ACCOUNT)
        val creationId = intent.getStringExtra(EXTRA_CREATION_ID)
        if (name == null || creationId == null) null else ExactAccountIdentity(App.accountType, name, creationId)
    }

    // When Android cannot start the page's process, the view reports nothing and stays empty.
    private var pageShown = false
    private val startTimeout = Runnable { if (!pageShown) failed() }
    private var certificateQuestion: AlertDialog? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        EngineHost.webActivityCreated()
        // A recreated page has lost its sign-in. After process death the login screen may also restart
        // without taking this result (Android's Add account), so the sign-in starts again from there.
        if (savedInstanceState != null) return restart()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = webView
                if (view != null && view.canGoBack()) view.goBack() else finish()
            }
        })
        onBackPressedDispatcher.addCallback(this, stayWhileAdmitting)
        val bundle = WebCalendar.get().bundle()
        if (!entryAllowed() || bundle == null) return failed()
        deleteStaleProfiles()
        val name = PROFILE_PREFIX + UUID.randomUUID().toString().replace("-", "")
        val view = try {
            WebView(this)
        } catch (_: RuntimeException) {
            // The provider can go missing or fail between the check above and this call.
            return failed()
        }
        try {
            WebViewCompat.setProfile(view, name)
            WebViewCompat.getProfile(view).serviceWorkerController.setServiceWorkerClient(BlockedServiceWorkers)
            WebSystemBars.listen(view, bundle) { dark ->
                if (webView === view && webDarkTheme != dark) {
                    webDarkTheme = dark
                    invalidateOptionsMenu()
                }
            }
            WebViewCompat.addWebMessageListener(view, BRIDGE, setOf(bundle.originUrl)) { sender, message, origin, mainFrame, reply ->
                if (sender === view && mainFrame && WebAppRequestPolicy.Origin.of(origin.toString()) == bundle.origin &&
                    message.type == WebMessageCompat.TYPE_STRING) receive(view, bundle, message.data, reply)
            }
        } catch (_: RuntimeException) {
            view.destroy()
            return failed()
        }
        profileName = name
        webView = view
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            saveFormData = false
        }
        val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, EngineHost.visiblePaths(bundle))
        val languageMarker = WebBundleResponses.languageMarker(this)
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val load = if (request.isForMainFrame) loads.incrementAndGet() else null
                return when (val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)) {
                    is WebAppRequestPolicy.Request.Bundled -> WebBundleResponses.bundled(bundle, decision.path, 200, "OK") { stream ->
                        if (load == null || request.isRedirect || bundle.file(decision.path)?.contentType != "text/html")
                            return@bundled stream
                        // A leading comment keeps the doctype and the hashed scripts unchanged.
                        val marker = "android-setup-${UUID.randomUUID()}"
                        servedMarker = load to marker
                        SequenceInputStream("$languageMarker<!--$marker-->".byteInputStream(), stream)
                    }
                    WebAppRequestPolicy.Request.NotFound -> WebBundleResponses.bundled(bundle, bundle.notFoundPath, 404, "Not Found")
                    WebAppRequestPolicy.Request.MethodNotAllowed -> WebBundleResponses.empty(405, "Method Not Allowed")
                    WebAppRequestPolicy.Request.Network -> null
                    WebAppRequestPolicy.Request.Blocked -> WebBundleResponses.blocked()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame || request.isRedirect) return true
                when (policy.navigation(request.url.toString(), request.hasGesture(), request.isRedirect)) {
                    WebAppRequestPolicy.Navigation.IN_APP -> return false
                    WebAppRequestPolicy.Navigation.EXTERNAL_BROWSER -> try {
                        startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE))
                    } catch (_: ActivityNotFoundException) {
                    }
                    WebAppRequestPolicy.Navigation.BLOCKED -> Unit
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                verifiedLoad = -1
                ownServer = null
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                pageShown = true
                WebSystemBars.observeTheme(view)
            }

            override fun onPageFinished(view: WebView, url: String) {
                pageShown = true
                WebSystemBars.observeTheme(view)
                if (intent.getBooleanExtra(EXTRA_AFTER_SIGNUP, false)) showSignupNote(view)
                val (load, marker) = servedMarker ?: return
                if (load != loads.get()) return
                // An error page or a network document at the same address cannot carry this marker.
                view.evaluateJavascript(
                    "(Array.from(document.childNodes).find(n => n.nodeType === 8 && n.data.startsWith('android-setup-')) || {}).data"
                ) { result ->
                    if (result == JSONObject.quote(marker) && load == loads.get()) verifiedLoad = load
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                handoff.cancel()
                // An account being created still finishes and reports itself.
                pageLost = true
                // Behind another app, Android may only have reclaimed the page's memory.
                if (!admitting) if (resumed) failed() else restart()
                return true
            }
        }
        view.webChromeClient = WebChromeClient()
        // The keyboard must not cover the password field; BaseActivity only pads for the system bars.
        view.setBackgroundColor(Color.TRANSPARENT)
        // The page reserves its first row for the theme switch and this native menu.
        val toolbar = Toolbar(this).apply {
            id = androidx.appcompat.R.id.action_bar
            setContentInsetsAbsolute(0, 0)
        }
        setContentView(FrameLayout(this).apply {
            addView(view)
            addView(toolbar, FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, resources.getDimensionPixelSize(R.dimen.touch_target_min),
                android.view.Gravity.TOP or android.view.Gravity.END))
            applySystemBarInsetsAsPadding(includeIme = true)
        })
        setSupportActionBar(toolbar)
        supportActionBar?.setDisplayShowTitleEnabled(false)
        view.loadUrl(bundle.originUrl + bundle.startPath)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.getBooleanExtra(EXTRA_AFTER_SIGNUP, false)) {
            setIntent(intent)
            webView?.let(::showSignupNote)
        }
    }

    private fun showSignupNote(view: WebView) {
        // Only a presentation flag crosses into the fresh sign-in profile.
        view.evaluateJavascript("""
            document.documentElement.dataset.afterSignup = '1';
            window.dispatchEvent(new Event('androidsignupcomplete'));
        """.trimIndent(), null)
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menuInflater.inflate(R.menu.activity_login, menu)
        unsyncedNotes.addTo(menu)
        webDarkTheme?.let { dark ->
            val ink = ColorStateList.valueOf(ContextCompat.getColor(pageColors(dark), R.color.semantic_on_surface))
            MenuItemCompat.setIconTintList(menu.getItem(0), ink)
            findViewById<Toolbar>(androidx.appcompat.R.id.action_bar)?.overflowIcon?.mutate()?.setTintList(ink)
        }
        return true
    }

    fun showHelp(item: MenuItem) = WebViewActivity.openUrl(this, Constants.androidSignInDocsUri)

    override fun onOptionsItemSelected(item: MenuItem): Boolean =
        (admitting && item.itemId == android.R.id.home) || unsyncedNotes.opens(item) || super.onOptionsItemSelected(item)

    override fun onResume() {
        super.onResume()
        resumed = true
        if (!pageShown) webView?.postDelayed(startTimeout, startTimeoutForTesting ?: START_TIMEOUT_MS)
    }

    override fun onPause() {
        resumed = false
        webView?.removeCallbacks(startTimeout)
        super.onPause()
    }

    override fun onDestroy() {
        EngineHost.webActivityDestroyed()
        handoff.cancel()
        webView?.let { view ->
            webView = null
            certificateQuestion?.dismiss()
            runCatching { WebViewCompat.removeWebMessageListener(view, BRIDGE) }
            view.destroy()
        }
        super.onDestroy()
    }

    private fun receive(view: WebView, bundle: WebAppBundle, raw: String?, reply: JavaScriptReplyProxy) {
        val path = runCatching { URI(view.url).rawPath }.getOrNull()
        if (isFinishing || !resumed || verifiedLoad != loads.get() || path != bundle.startPath || raw == null ||
            raw.length > SessionHandoff.MAX_SESSION_CHARS + 1024) return send(reply, error = "unavailable")
        val fields = runCatching {
            val json = JSONObject(raw)
            json.keys().asSequence().associateWith { json.get(it) }
        }.getOrNull() ?: return send(reply, error = "invalid")
        // Only a session of the row's own server can bring that row back.
        if (recovering != null && fields["op"] !in setOf("begin", "session")) return send(reply, error = "unavailable")
        when (fields["op"]) {
            "begin" -> if (fields.keys == setOf("v", "op") && fields["v"] == 1 && !admitting)
                send(reply, JSONObject().put("attempt", handoff.begin()))
            else send(reply, error = "invalid")
            "session" -> {
                val message = SessionHandoff.parse(fields)?.let(handoff::claim) ?: return send(reply, error = "invalid")
                val row = recovering
                finishWith(reply) {
                    WebSessionAdmission(applicationContext).run { if (row != null) recover(message, row) else admit(message) }
                }
            }
            "signIn" -> {
                val server = ownServer
                val username = (fields["username"] as? String)?.takeIf { SessionHandoff.validUsername(it) }
                val password = (fields["password"] as? String)?.takeIf { it.isNotEmpty() }
                if (server == null || username == null || password == null || admitting ||
                    fields.keys != setOf("v", "op", "server", "username", "password") || !names(fields, server))
                    return send(reply, error = "invalid")
                val codes = MfaCodePrompt.forActivity(this)
                finishWith(reply) {
                    WebSessionAdmission(applicationContext).signIn(server, username, password, codes) { !isFinishing && !isDestroyed }
                }
            }
            "certificate", "clearCertificate" -> {
                val server = ownServer
                val origin = server?.let { EtebaseClientCertificates.origin(it.base) }
                if (server == null || origin == null || admitting || certificateQuestion?.isShowing == true ||
                    fields.keys != setOf("v", "op", "server") || !names(fields, server)) return send(reply, error = "invalid")
                if (fields["op"] == "clearCertificate") {
                    val alias = EtebaseClientCertificates.alias(this, origin)
                    if (alias != null && usedByAccount(origin)) return askToClear(view, server, origin, alias, reply)
                    EtebaseClientCertificates.setAlias(this, origin, null)
                    return send(reply, describe(server))
                }
                try {
                    // The page learns only whether one is selected, never its name.
                    KeyChain.choosePrivateKeyAlias(this, { alias ->
                        if (alias != null) EtebaseClientCertificates.setAlias(applicationContext, origin, alias)
                        runOnUiThread { if (webView === view) send(reply, describe(server)) }
                    }, null, null, origin.host, origin.port, EtebaseClientCertificates.alias(this, origin))
                } catch (_: ActivityNotFoundException) {
                    send(reply, error = "unavailable")
                }
            }
            "signup" -> if (fields.keys == setOf("v", "op") && fields["v"] == 1 && !admitting) {
                send(reply)
                setResult(RESULT_SIGNUP)
                finish()
            } else send(reply, error = "invalid")
            "server" -> {
                val server = (fields["server"] as? String)
                    ?.takeIf { it.length <= MAX_SERVER_CHARS && it.toHttpUrlOrNull() != null }
                if (server == null || fields.keys != setOf("v", "op", "server") || fields["v"] != 1 || admitting)
                    return send(reply, error = "invalid")
                if (CustomServerHome.enabled()) {
                    val selected = CustomServerHome.typed(server, bundle) ?: return send(reply, error = "invalid")
                    ownServer = selected
                    return send(reply, describe(selected))
                }
                send(reply)
                setResult(RESULT_SERVER, Intent().putExtra(EXTRA_SERVER, server))
                finish()
            }
            else -> send(reply, error = "invalid")
        }
    }

    /** The choice belongs to the server's address, so an account that already syncs there uses it too. */
    private fun usedByAccount(origin: HttpUrl): Boolean {
        val manager = AccountManager.get(this)
        return manager.getAccountsByType(App.accountType).any {
            manager.getUserData(it, AccountSettings.KEY_URI)?.toHttpUrlOrNull()?.let(EtebaseClientCertificates::origin) == origin
        }
    }

    private fun askToClear(view: WebView, server: CustomSyncServer, origin: HttpUrl, alias: String, reply: JavaScriptReplyProxy) {
        certificateQuestion = appDialog(this)
            .setTitle(R.string.login_clear_client_certificate)
            .setMessage(getString(R.string.app_settings_client_certificate_selected, alias, origin.host))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(android.R.string.ok) { _, _ -> EtebaseClientCertificates.setAlias(this, origin, null) }
            // After either answer, the page learns whether one is still selected.
            .setOnDismissListener { if (webView === view) send(reply, describe(server)) }
            .show()
    }

    private fun names(fields: Map<String, Any?>, server: CustomSyncServer) =
        fields["v"] == 1 && fields["server"] == server.base.toString()

    private fun describe(server: CustomSyncServer) = JSONObject().put("server", server.base.toString())
        .put("certificate", EtebaseClientCertificates.origin(server.base)
            ?.let { EtebaseClientCertificates.alias(this, it) } != null)

    /** Creates the account off the main thread, then reports it and closes, or lets the page go on. */
    private fun finishWith(reply: JavaScriptReplyProxy, create: () -> WebSessionAdmission.Outcome) {
        admitting = true
        lifecycleScope.launch {
            val outcome = withContext(Dispatchers.IO) { create() }
            admitting = false
            when (outcome) {
                is WebSessionAdmission.Outcome.Committed -> {
                    // Consent for the home profile; opening the home repairs an interrupted one.
                    if (recovering == null) runCatching { WebCalendar.get().enable(ExactAccountIdentity(
                        outcome.account.type, outcome.account.name, outcome.creationId)) }
                    else {
                        Toast.makeText(this@WebSignInActivity, R.string.sign_in_again_success, Toast.LENGTH_LONG).show()
                        requestSync(applicationContext, outcome.account, userInitiated = false, expectedCreationId = outcome.creationId)
                    }
                    send(reply, JSONObject().put("outcome", "committed"))
                    setResult(RESULT_OK, Intent()
                        .putExtra(EXTRA_ACCOUNT, outcome.account.name)
                        .putExtra(EXTRA_CREATION_ID, outcome.creationId))
                    finish()
                }
                is WebSessionAdmission.Outcome.Rejected -> {
                    // The page only knows that Android refused; these two need another step than trying again.
                    when {
                        outcome.reason == WebSessionAdmission.NOT_PROTECTED -> R.string.sign_in_not_protected
                        recovering != null -> R.string.sign_in_again_failed
                        else -> null
                    }?.let { Toast.makeText(this@WebSignInActivity, it, Toast.LENGTH_LONG).show() }
                    if (pageLost) failed()
                    else send(reply, JSONObject().put("outcome", "rejected").put("reason", outcome.reason))
                }
                WebSessionAdmission.Outcome.Unknown -> {
                    send(reply, JSONObject().put("outcome", "unknown"))
                    setResult(RESULT_UNKNOWN)
                    finish()
                }
            }
        }
    }

    private fun send(reply: JavaScriptReplyProxy, result: JSONObject? = null, error: String? = null) {
        val message = (result ?: JSONObject()).put("v", 1)
        if (error != null) message.put("error", error)
        runCatching { reply.postMessage(message.toString()) }
    }

    /** Profiles of earlier sign-ins that ended with the process. */
    private fun deleteStaleProfiles() {
        runCatching {
            val store = ProfileStore.getInstance()
            store.allProfileNames.filter { it.startsWith(PROFILE_PREFIX) }.forEach { runCatching { store.deleteProfile(it) } }
        }
    }

    private fun failed() {
        setResult(RESULT_FAILED)
        finish()
    }

    private fun restart() {
        setResult(RESULT_RESTART)
        finish()
    }

    override fun finish() {
        super.finish()
        val name = profileName ?: return
        profileName = null
        // Deleting needs the view gone; it is destroyed before the next frame.
        window.decorView.post {
            webView?.let { it.destroy(); webView = null }
            runCatching { ProfileStore.getInstance().deleteProfile(name) }
        }
    }

    companion object {
        const val EXTRA_AFTER_SIGNUP = "afterSignup"
        const val EXTRA_ACCOUNT = "account"
        const val EXTRA_CREATION_ID = "creationId"
        /** The page cannot run on this device; the native form still can. */
        const val RESULT_FAILED = android.app.Activity.RESULT_FIRST_USER
        /** An account may exist; app start finishes or recovers it. */
        const val RESULT_UNKNOWN = android.app.Activity.RESULT_FIRST_USER + 1
        /** Android dropped the page before anyone signed in; the caller opens it again. */
        const val RESULT_RESTART = android.app.Activity.RESULT_FIRST_USER + 2
        /** Sign-up was chosen; the caller opens it in the browser. */
        const val RESULT_SIGNUP = android.app.Activity.RESULT_FIRST_USER + 3
        /** Another server was chosen, in [EXTRA_SERVER]; the caller signs in there. */
        const val RESULT_SERVER = android.app.Activity.RESULT_FIRST_USER + 4
        const val EXTRA_SERVER = "server"
        private const val MAX_SERVER_CHARS = 2048
        private const val BRIDGE = "silentSuiteAndroidSetup"
        private const val PROFILE_PREFIX = "websignin-"
        private const val START_TIMEOUT_MS = 15_000L

        @Volatile
        internal var startTimeoutForTesting: Long? = null

        /** Tests choose the entry without depending on the device's WebView or the packaged bundle. */
        @Volatile
        internal var entryAllowedForTesting: Boolean? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** False without the bundle or with a missing, broken or outdated WebView: the native form signs in then. */
        fun entryAllowed(): Boolean = entryAllowedForTesting ?: runCatching {
            // Password sign-in needs 256 MiB in the page, more than a 32-bit WebView can reliably allocate.
            Build.SUPPORTED_64_BIT_ABIS.isNotEmpty() && WebHomeBuildFlag.allowsEntry() && WebCalendar.get().bundle() != null && WebCalendar.supportsProfiles() &&
                WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        }.getOrDefault(false)

        fun newIntent(context: Context) = Intent(context, WebSignInActivity::class.java)

        /** Signs in again for this exact shared row; see [WebSessionAdmission.recover]. */
        fun recoveryIntent(context: Context, row: ExactAccountIdentity) = newIntent(context)
            .putExtra(EXTRA_ACCOUNT, row.name).putExtra(EXTRA_CREATION_ID, row.creationId)
    }
}
