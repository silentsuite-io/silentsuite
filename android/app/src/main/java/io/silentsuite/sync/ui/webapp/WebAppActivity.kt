/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.AssetManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.util.AndroidRuntimeException
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.VisibleForTesting
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.ui.account.SystemAppActions
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.account.AccountDashboardAction
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.NotificationPermissionFlow
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.appDialog
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.SignInAgain
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.utils.NotificationUtils
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.io.SequenceInputStream

/**
 * Shows the web app's login and calendar pages from files packaged into the app.
 *
 * The pages are answered locally under the hosted web app's address, because
 * the sync server accepts browser requests from that address only; direct
 * requests to that origin are handled locally. The Settings channel requires a local
 * document and an exact account row. The view signs in separately, and native
 * sync, reminders and widgets do not depend on it.
 * Its stored data lives in a web storage profile of its own, one per Android
 * account (see [WebAppAccountBinding]). Hosted accounts, and with [CustomServerHome]
 * an account on the user's own server, whose calls all go through [CustomServerTransport].
 *
 * The debug alias accepts the same account name, type and creation ID as [newIntent].
 */
class WebAppActivity : BaseActivity() {
    private var webView: WebView? = null
    private var lastBottomInset: Int? = null
    private var boundRow: ExactAccountIdentity? = null
    private var boundProfile: String? = null
    internal var reportDraft: Bundle? = null
    /** Types whose phone access was missing at the last resume. One still being switched on gets its own first sync. */
    @Volatile private var withoutAccess = emptySet<SystemSyncPolicy.Type>()
    private var listeningForAccounts = false
    private var settingsChannel: WebSettingsChannel? = null
    private var serverTransport: CustomServerTransport? = null
    private var permissionFlow: NotificationPermissionFlow? = null
    private var homeStatus: WebHomeStatus? = null
    private val isInternalEntry get() = intent.component?.className == WebAppActivity::class.java.name
    internal val isHome get() = isInternalEntry && intent.getBooleanExtra(EXTRA_HOME, false)
    override val firstRunBackground get() = isSetup
    /** The first-open sync choice of a row still in setup. Every exit reports a [SetupOutcome]. */
    internal val isSetup get() = isInternalEntry && !isHome && intent.getBooleanExtra(EXTRA_SETUP, false)
    internal val isUpgrading get() = upgrading
    /** A place asked for from outside. The restored page takes it once; see [io.silentsuite.sync.ui.AppRoutes]. */
    private var destination: String? = null
    // A session still moving over must finish first; onUpgradeSession announces the place then.
    internal val hasDestination get() = destination != null && !upgrading

    internal fun openDestination(path: String) {
        destination = path
        settingsChannel?.destinationChanged()
    }

    internal fun presentationChanged() { settingsChannel?.presentationChanged() }

    internal fun takeDestination(): String? = destination.also { destination = null }

    private val upgrading get() = isInternalEntry && !isHome && !isSetup && intent.getBooleanExtra(EXTRA_UPGRADE, false)
    internal val signInAgain = SignInAgain()
    private var upgradeDialog: androidx.appcompat.app.AlertDialog? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(), resultRegistryForTesting ?: activityResultRegistry,
    ) {
        permissionFlow?.onNotificationResult()?.let(::dispatchPermission)
    }
    internal var taskReminderHidden = false
    // Rotation retains the exact request. Process death discards it instead of replaying a picker result.
    internal class ExportState : ViewModel() {
        data class Pending(val row: ExactAccountIdentity, val profile: String, val type: String, val uid: String?)
        var pending: Pending? = null
        var writing = false
    }

    private val exportState by lazy { ViewModelProvider(this)[ExportState::class.java] }
    private val exportPicker = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(), resultRegistryForTesting ?: activityResultRegistry,
    ) { result ->
        val state = exportState
        val pending = state.pending ?: return@registerForActivityResult
        state.pending = null
        val uri = result.data?.data ?: return@registerForActivityResult
        if (result.resultCode != RESULT_OK || uri.scheme != "content" || !matchesBoundRow(pending.row) ||
            boundProfile != pending.profile) return@registerForActivityResult
        state.writing = true
        lifecycleScope.launch {
            try {
                val success = withContext(Dispatchers.IO) {
                    runCatching {
                        WebTransfers(applicationContext, pending.row, pending.profile)
                            .export(pending.type, pending.uid, uri)
                    }.getOrDefault(false)
                }
                if (matchesBoundRow(pending.row)) Toast.makeText(this@WebAppActivity,
                    if (success) R.string.export_data_success else R.string.export_data_failed, Toast.LENGTH_LONG).show()
            } finally {
                state.writing = false
            }
        }
    }

    internal fun pickExport(intent: Intent, pending: ExportState.Pending): Boolean {
        if (exportState.pending != null || exportState.writing || !matchesBoundRow(pending.row)) return false
        exportState.pending = pending
        return try {
            exportPicker.launch(intent)
            true
        } catch (_: RuntimeException) {
            exportState.pending = null
            false
        }
    }

    private val accountsListener = OnAccountsUpdateListener { closeUnlessStillBound() }

    /** The web view on screen, or null while a message is shown instead. Read by tests only. */
    @get:VisibleForTesting
    internal val webViewForTesting: WebView? get() = webView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        EngineHost.webActivityCreated()
        // Recents and process restore replay the original intent. Only the saved value is still wanted then.
        if (isInternalEntry) destination = if (savedInstanceState == null) intent.getStringExtra(EXTRA_DESTINATION)
            else savedInstanceState.getString(STATE_DESTINATION)

        val calendar = WebCalendar.get()
        val name = intent.getStringExtra(EXTRA_ACCOUNT)
        val type = intent.getStringExtra(EXTRA_ACCOUNT_TYPE)
        val creationId = intent.getStringExtra(EXTRA_CREATION_ID)
        if (isSetup) {
            val row = if (name.isNullOrBlank() || type.isNullOrBlank() || creationId.isNullOrBlank()) null
                else ExactAccountIdentity(type, name, creationId)
            // Stale only when the row no longer waits for this choice; anything else that stops the
            // page is a failure, so setup asks again instead of configuring without a choice.
            if (row == null || WebHome.setupPending(this, row) != true) return endSetup(SetupOutcome.STALE)
            if (!WebHome.canOpenSetup(row)) return endSetup(SetupOutcome.FAILED)
        }
        if (name.isNullOrBlank() || type.isNullOrBlank() || creationId.isNullOrBlank()) {
            finish()
            return
        }
        val row = ExactAccountIdentity(type, name, creationId)
        // Recents retains the original upgrade intent across process death. The saved
        // account choice, scoped to this creation ID, decides whether it became home.
        if (upgrading && WebHome.choice(this, row) == true) intent.putExtra(EXTRA_HOME, true)
        if (!isHome && !calendar.canOpenInBuild()) return refuse(R.string.web_calendar_missing_bundle)
        if (upgrading && !WebHome.canUpgrade(this, row)) return leaveForChoice(row)
        if (isHome) WebHome.recoveryReason(this, row)?.let { return openRecovery(row, it) }
        if (isHome && !WebHome.canOpen(this, row)) return leaveForChoice(row)
        val bundle = calendar.bundle() ?: return if (isHome) leaveForChoice(row)
            else refuse(R.string.web_calendar_missing_bundle)
        when (calendar.availability(row, bundle)) {
            WebCalendar.Availability.AVAILABLE -> Unit
            WebCalendar.Availability.BUILD_DISABLED, WebCalendar.Availability.MISSING_BUNDLE ->
                return refuse(R.string.web_calendar_missing_bundle)
            WebCalendar.Availability.UNSUPPORTED_WEBVIEW -> return refuse(R.string.web_calendar_unsupported_webview)
            WebCalendar.Availability.HOSTED_ACCOUNT_REQUIRED -> return refuse(R.string.web_calendar_needs_hosted_account)
            WebCalendar.Availability.UNAVAILABLE -> return refuse(null)
        }
        val profile = calendar.enabledProfile(row, bundle) ?: return if (isHome)
            leaveForChoice(row) else refuse(null)
        // An account on the user's own server has only the web home, which the user chose for it, and its setup.
        if (profile.server != null && !isHome && !isSetup) return refuse(null)
        if (isInternalEntry && !calendar.claimView(profile.name, this)) return refuse(null)
        boundRow = row
        boundProfile = profile.name
        // Saved history belongs to this profile and to the exact row that saved it.
        val history = savedInstanceState?.takeIf {
            it.getString(STATE_PROFILE) == profile.name && it.getString(EXTRA_CREATION_ID) == row.creationId
        }
        reportDraft = history?.getBundle(STATE_REPORT_DRAFT)
        taskReminderHidden = history?.getBoolean(STATE_TASK_REMINDER_HIDDEN) == true
        showWebView(bundle, row, profile.name, history, ownServer = profile.server != null)
        if (webView == null || isFinishing) return
        AccountManager.get(this).addOnAccountsUpdatedListener(accountsListener, null, false, arrayOf(App.accountType))
        listeningForAccounts = true
        if (isHome) {
            permissionFlow = NotificationPermissionFlow(
                savedInstanceState?.getBoolean(STATE_NOTIFICATION_PENDING) == true,
                savedInstanceState?.getBoolean(STATE_RUNTIME_STARTED) == true,
            )
        }
    }

    override fun onResume() {
        super.onResume()
        if (isHome) ReminderDelivery.rebuild(this)
        // Picks up interval, Wi-Fi-only and account changes made since the job was scheduled.
        if (isHome) BackgroundRefresh.schedule(applicationContext)
        closeUnlessStillBound()
        if (isFinishing) return
        // Calendar's permission button returns here without opening the native overview.
        val row = boundRow
        if (row != null && !isSetup) {
            lifecycleScope.launch(Dispatchers.IO) {
                val account = Account(row.name, row.type)
                val policy = SystemSyncPolicy(applicationContext)
                policy.resumePendingActivations(account, row.creationId)
                syncAfterGrant(policy, account, row.creationId)
            }
        }
        if (upgrading) webView?.postDelayed(upgradeTimeout, 10_000L)
        if (!pageShown) webView?.postDelayed(startTimeout, startTimeoutForTesting ?: START_TIMEOUT_MS)
        serverTransport?.resume()
        // A wallpaper change can update the palette without recreating the activity.
        languageMarker = WebBundleResponses.languageMarker(this).toByteArray()
        settingsChannel?.resume()
        homeStatus?.refresh()
    }

    /**
     * Sends what was changed in the phone's apps while access was missing, instead of leaving it for the next
     * scheduled run. Compared on resume, because access given in Android's settings returns no result.
     */
    private fun syncAfterGrant(policy: SystemSyncPolicy, account: Account, creationId: String) {
        val types = policy.read(account, creationId)?.takeIf { it.readable }?.types ?: return
        val granted = withoutAccess.any { types.getValue(it).automatic }
        withoutAccess = types.filterValues {
            it.mode.allowsAndroid && it.providerAvailable && !it.permissionGranted && !it.waiting
        }.keys
        if (granted) requestSync(applicationContext, account, userInitiated = false, expectedCreationId = creationId)
    }

    /**
     * Closes the screen when its account was removed, or removed and added
     * again. Runs on every resume and whenever the app's accounts change.
     */
    private fun closeUnlessStillBound() {
        val row = boundRow ?: return
        if (isSetup) {
            when {
                WebHome.setupPending(this, row) != true -> endSetup(SetupOutcome.STALE)
                !WebHome.canOpenSetup(row) || WebCalendar.get().enabledProfile(row)?.name != boundProfile ->
                    endSetup(SetupOutcome.FAILED)
            }
            return
        }
        if (WebCalendar.get().enabledProfile(row)?.name != boundProfile || (isHome && !WebHome.canOpen(this, row))) {
            if (!isHome) return closeProfile()
            // A device sign-out in progress for this row closes the home; its own screen continues.
            if (DeviceSignOut.readMarker(this)?.row == row) return closeProfile()
            leaveForChoice(row)
        }
    }

    override fun onPause() {
        statusPrompt?.dismiss()
        statusPrompt = null
        webView?.removeCallbacks(upgradeTimeout)
        webView?.removeCallbacks(startTimeout)
        settingsChannel?.pause()
        serverTransport?.pause()
        saveCookies()
        super.onPause()
    }

    // The web view writes cookies to disk only now and then. Without this, a
    // sign-in refreshed just before the app is killed is lost and the next
    // start cannot restore the session.
    private fun saveCookies() {
        val view = webView ?: return
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
            WebViewCompat.getProfile(view).cookieManager.flush()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_NOTIFICATION_PENDING, permissionFlow?.notificationRequestPending == true)
        outState.putBoolean(STATE_RUNTIME_STARTED, permissionFlow?.runtimePermissionFlowStarted == true)
        outState.putString(STATE_DESTINATION, destination)
        val view = webView ?: return
        outState.putBoolean(STATE_TASK_REMINDER_HIDDEN, taskReminderHidden)
        // The draft belongs only to this restored activity and exact profile, never to browser storage.
        if (WebSettingsChannel.reportFragment(view.url) != null) outState.putBundle(STATE_REPORT_DRAFT, reportDraft)
        view.saveState(outState)
        outState.putString(STATE_PROFILE, boundProfile)
        outState.putString(EXTRA_CREATION_ID, boundRow?.creationId)
    }

    override fun onDestroy() {
        upgradeDialog?.dismiss()
        if (listeningForAccounts) AccountManager.get(this).removeOnAccountsUpdatedListener(accountsListener)
        destroyWebView()
        EngineHost.webActivityDestroyed()
        super.onDestroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWebView(
        bundle: WebAppBundle, row: ExactAccountIdentity, profile: String, savedInstanceState: Bundle?, ownServer: Boolean,
    ) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
            return unsupportedWebView(row)
        val policy = WebAppRequestPolicy(bundle.origin, if (ownServer) emptySet() else bundle.connectOrigins,
            EngineHost.visiblePaths(bundle))
        val view = try {
            if (BuildConfig.DEBUG && webViewCreationFailsForTesting) throw AndroidRuntimeException("test")
            WebView(this)
        } catch (_: RuntimeException) {
            // A missing, disabled or updating WebView package throws here.
            return if (isHome) leaveHome(row, WebHome.RecoveryReason.WEBVIEW_MISSING)
                else refuse(R.string.web_calendar_unsupported_webview)
        }
        // Must happen before the view does anything else.
        try {
            WebViewCompat.setProfile(view, profile)
            WebViewCompat.getProfile(view).serviceWorkerController.setServiceWorkerClient(BlockedServiceWorkers)
        } catch (_: RuntimeException) {
            view.destroy()
            return unsupportedWebView(row)
        }

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            // The person signs in with the web app's own form; the view offers to save nothing.
            saveFormData = false
        }
        var transport: CustomServerTransport? = null
        val channel = try {
            WebSystemBars.listen(view, bundle, onInsets = { enabled ->
                if (webView === view) {
                    if (!enabled) lastBottomInset = null
                    webHandlesBottomBar = enabled
                }
            }, onSearch = { open ->
                if (webView === view) webSearchOpen = open
            }) { dark ->
                if (webView === view) applyPageTheme(dark)
            }
            if (isInternalEntry && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebSettingsChannel(view, bundle, row, currentRow = {
                    resultIsStillBound(view, bundle, row, profile)
                }, actions = WebSettingsActions(this, profile), setup = isSetup,
                    guide = if (!isSetup) WebGuideImport(this, row, lifecycleScope, profile) else null,
                    offerReady = { isHome && !startPermissionQuestions() && hasWindowFocus() &&
                        permissionFlow?.runtimePermissionFlowStarted == true },
                    upgradeSession = if (upgrading) { restored ->
                        view.post { onUpgradeSession(row, restored) }
                    } else null,
                    documentVerified = { transport?.documentVerified() },
                ).also {
                    it.register(lifecycleScope)
                    // The object's presence alone tells the page that it may not use the network itself.
                    if (ownServer) transport = CustomServerTransport(view, bundle, row, lifecycleScope,
                        documentLoad = it::verifiedLoad,
                        // Asked for every frame, so without reading the bundle again.
                        currentRow = {
                            isHome && webView === view && !isFinishing && !isDestroyed &&
                                WebCalendar.get().transferProfileCurrent(row, profile)
                        },
                        onStartPage = it::onStartPage,
                    ).also(CustomServerTransport::register)
                }
            } else null
        } catch (_: RuntimeException) {
            view.destroy()
            return unsupportedWebView(row)
        }
        if (upgrading && channel == null) {
            view.destroy()
            return leaveForChoice(row)
        }
        if ((isHome || isSetup) && channel == null) {
            view.destroy()
            return unsupportedWebView(row)
        }
        if (ownServer && transport == null) {
            view.destroy()
            return unsupportedWebView(row)
        }
        settingsChannel = channel
        serverTransport = transport
        languageMarker = WebBundleResponses.languageMarker(this).toByteArray()

        var pageFailed = false
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val load = if (request.isForMainFrame) channel?.startMainRequest() else null
                val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)
                if (BuildConfig.DEBUG)
                    requestObserverForTesting?.invoke(request.url, decision == WebAppRequestPolicy.Request.Network)
                return when (decision) {
                    is WebAppRequestPolicy.Request.Bundled -> bundled(bundle, decision.path, 200, "OK", ownServer) { stream ->
                        if (!request.isForMainFrame || request.isRedirect ||
                            bundle.file(decision.path)?.contentType != "text/html") return@bundled stream
                        val document = if (channel != null && load != null)
                            channel.markAssetResponse(load, decision.path, stream)
                        else stream
                        SequenceInputStream(ByteArrayInputStream(languageMarker), document)
                    }
                    WebAppRequestPolicy.Request.NotFound -> bundled(bundle, bundle.notFoundPath, 404, "Not Found", ownServer) { stream ->
                        if (request.isForMainFrame)
                            SequenceInputStream(ByteArrayInputStream(languageMarker), stream)
                        else stream
                    }
                    WebAppRequestPolicy.Request.MethodNotAllowed -> empty(405, "Method Not Allowed")
                    WebAppRequestPolicy.Request.Network -> {
                        // Its answer can replace the sign-in cookie, and the app can be killed without a pause.
                        // The web view does not report the answer, so save soon and again after the web app's timeout.
                        val path = request.url.path.orEmpty()
                        if (path.startsWith("/auth/") || path == "/account/password")
                            COOKIE_SAVE_DELAYS_MS.forEach { delay ->
                                view.postDelayed({ if (webView === view) saveCookies() }, delay)
                            }
                        null
                    }
                    WebAppRequestPolicy.Request.Blocked -> blocked()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return true
                if (request.isRedirect) {
                    channel?.navigationRefused()
                    return true
                }
                when (policy.navigation(request.url.toString(), request.hasGesture(), request.isRedirect)) {
                    WebAppRequestPolicy.Navigation.IN_APP -> return false
                    WebAppRequestPolicy.Navigation.EXTERNAL_BROWSER -> openInBrowser(request.url)
                    WebAppRequestPolicy.Navigation.BLOCKED -> Unit
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                webSearchOpen = false
                webHandlesBottomBar = false
                lastBottomInset = null
                pageFailed = false
                channel?.navigationStarted()
                transport?.navigationStarted()
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                channel?.locationChanged(url)
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                pageShown = true
                WebSystemBars.observeTheme(view)
                channel?.pageCommitted(url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                pageShown = true
                WebSystemBars.observeTheme(view)
                channel?.pageFinished(url)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) mainFrameFailed(request)
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                if (request.isForMainFrame) mainFrameFailed(request)
            }

            private fun mainFrameFailed(request: WebResourceRequest) {
                pageFailed = true
                channel?.navigationRefused()
                // Other pages fail into the bundled not-found page; without the start page there is nothing to show.
                // Leave after this callback returns, not while the view is still delivering it.
                if (isHome && request.url.path == bundle.startPath)
                    view.post { if (webView === view) leaveHome(row, WebHome.RecoveryReason.START_FAILED) }
                // Not from inside the view's own callback, which still uses it.
                if (isSetup) window.decorView.post { endSetup(SetupOutcome.FAILED) }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The view cannot be used again; close the screen instead of crashing the app.
                // Setup reports to the screen that opened it rather than reopening the account.
                if (isSetup) endSetup(SetupOutcome.FAILED)
                else if (isHome) leaveHome(row, WebHome.RecoveryReason.RENDERER_CRASHED)
                else if (isInternalEntry) openRecovery(row, WebHome.RecoveryReason.RENDERER_CRASHED) else closeProfile()
                return true
            }
        }
        // The default client denies every permission request, file chooser and new window.
        view.webChromeClient = WebChromeClient()

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            if (isHome) homeStatus = WebHomeStatus(this@WebAppActivity, row, this)
            addView(view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            // BaseActivity pads the content for the system bars; the keyboard is left to this view.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            v.setPadding(0, 0, 0, (keyboard - bars).coerceAtLeast(0))
            insets
        }
        setContentView(container)
        webView = view
        shownConfiguration = Configuration(resources.configuration)
        // Until the page reports its own choice it follows Android's.
        applyPageTheme((resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)
        // A broken page or missing bridge must never strand an existing user at sign-in.
        if (upgrading) {
            view.alpha = 0f
            view.setOnTouchListener { _, _ -> true }
            view.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            container.addView(android.widget.ProgressBar(this), 0)
        }
        if (!isInternalEntry) WebCalendar.get().attachView(profile, this)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // A failed page and the sign-in form have no menu. Recovery must work without the bridge.
                val url = view.url
                val atLogin = url.isNullOrEmpty() || url == "about:blank" || Uri.parse(url).path == bundle.startPath
                if (isSetup) {
                    // Each setup screen is a history entry. Back on the first one leaves the app and keeps
                    // setup open. A page that is not verified cancels instead, so nobody is stuck on it.
                    if (view.canGoBack()) view.goBack()
                    else if (settingsChannel?.onAppPage() != true || !moveTaskToBack(true)) endSetup(SetupOutcome.CANCELLED)
                } else if (upgrading) {
                    leaveForChoice(row)
                } else if (view.canGoBack()) {
                    view.goBack()
                } else if (isHome && (pageFailed || atLogin) && matchesBoundRow(row)) {
                    if (pageFailed) leaveHome(row, WebHome.RecoveryReason.START_FAILED)
                    else {
                        // Keep the live sign-in form underneath so Back preserves any unfinished input.
                        startActivity(WebRecoveryActivity.newIntent(this@WebAppActivity, row, WebHome.RecoveryReason.SIGN_IN))
                    }
                } else if (isHome) {
                    leaveDashboardOrHome()
                } else {
                    finish()
                }
            }
        })

        if (savedInstanceState == null || view.restoreState(savedInstanceState) == null) {
            // The fragment tells the login page which account this view belongs to.
            if (isSetup) view.loadUrl(bundle.originUrl + WebSettingsChannel.SETUP_PATH)
            else view.loadUrl(bundle.originUrl + bundle.startPath + "#android-account=" + Uri.encode(loginName(row)))
        }
    }

    /** The row keeps the name it was added with; the login email can have changed since. */
    private fun loginName(row: ExactAccountIdentity): String =
        AccountManager.get(this).getUserData(Account(row.name, row.type), AccountSettings.KEY_USERNAME) ?: row.name

    // Written for every changed language, read by the view's request threads.
    @Volatile private var languageMarker = ByteArray(0)
    private var shownConfiguration: Configuration? = null

    // The manifest keeps this screen for these changes, so an unsaved form survives them.
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val view = webView ?: return
        // AppCompat applies the app's own theme and language to the resources, not always to the argument.
        val now = Configuration(resources.configuration)
        val changed = shownConfiguration?.diff(now) ?: 0
        shownConfiguration = now
        if (changed and PAGE_CONFIGURATION == 0) return
        languageMarker = WebBundleResponses.languageMarker(this).toByteArray()
        WebSystemBars.configurationChanged(this, view)
        homeStatus?.configurationChanged()
        webDarkTheme?.let(::applyPageTheme)
    }

    override fun onWebBottomInset(pixels: Int) {
        val view = webView ?: return
        if (lastBottomInset == pixels) return
        lastBottomInset = pixels
        WebSystemBars.setBottomInset(view, pixels)
    }

    private fun applyPageTheme(dark: Boolean) {
        webDarkTheme = dark
        val colors = pageColors(dark)
        webView?.setBackgroundColor(if (isSetup) android.graphics.Color.TRANSPARENT else ContextCompat.getColor(colors, R.color.semantic_background))
        homeStatus?.applyColors(colors)
    }

    private fun resultIsStillBound(view: WebView, bundle: WebAppBundle, row: ExactAccountIdentity, profile: String): Boolean =
        runCatching {
            webView === view && !isFinishing && !isDestroyed && App.postLoginBootstrapSucceeded &&
                WebCalendar.get().enabledProfile(row, bundle)?.name == profile &&
                if (isSetup) WebHome.setupPending(this, row) == true
                else AccountSettings.setupState(AccountManager.get(this), Account(row.name, row.type),
                    PostLoginSetupMigration.isBootstrapped(this)) == PostLoginSetupState.COMPLETE
        }.getOrDefault(false)

    private fun bundled(
        bundle: WebAppBundle, path: String, status: Int, reason: String, localOnly: Boolean,
        decorate: (InputStream) -> InputStream = { it },
    ): WebResourceResponse = WebBundleResponses.bundled(bundle, path, status, reason, localOnly, decorate)

    private fun blocked() = WebBundleResponses.blocked()

    private fun empty(status: Int, reason: String) = WebBundleResponses.empty(status, reason)

    private fun openInBrowser(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            // No browser: the link simply does not open.
        }
    }

    private fun destroyWebView() {
        signInAgain.dismiss()
        boundProfile?.let { WebCalendar.get().detachView(it, this) }
        val view = webView ?: return
        webView = null
        serverTransport?.close()
        serverTransport = null
        settingsChannel?.close()
        settingsChannel = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private fun unsupportedWebView(row: ExactAccountIdentity) {
        if (isHome) leaveHome(row, WebHome.RecoveryReason.WEBVIEW_OUTDATED)
        else refuse(R.string.web_calendar_unsupported_webview)
    }

    /** A screen that cannot be shown: setup reports a failure, other entries explain or close. */
    private fun refuse(message: Int?) {
        if (upgrading && boundRow != null) leaveForChoice(checkNotNull(boundRow))
        else if (isSetup) endSetup(SetupOutcome.FAILED)
        else if (message == null) finish()
        else showMessage(message)
    }

    internal enum class SetupOutcome(val result: Int) {
        SAVED(RESULT_OK), CANCELLED(RESULT_CANCELED), STALE(RESULT_FIRST_USER), FAILED(RESULT_FIRST_USER + 1);

        companion object {
            fun of(result: Int) = entries.firstOrNull { it.result == result } ?: FAILED
        }
    }

    internal fun endSetup(outcome: SetupOutcome) {
        if (!isSetup || isFinishing) return
        setResult(outcome.result)
        boundRow = null
        destroyWebView()
        finish()
    }

    /**
     * Web home failed on this device. The recovery screen needs no renderer and shows the device
     * check's reason when there is one.
     */
    private fun leaveHome(row: ExactAccountIdentity, reason: WebHome.RecoveryReason) {
        openRecovery(row, WebHome.capabilityFailure(this, row) ?: reason)
    }

    /** This home cannot continue for the row. Nothing is deleted or opted out; the person chooses what to do. */
    internal fun leaveForChoice(row: ExactAccountIdentity) = leaveHome(row, WebHome.RecoveryReason.CHOICE)

    private fun openRecovery(row: ExactAccountIdentity, reason: WebHome.RecoveryReason) {
        startActivity(WebRecoveryActivity.newIntent(this, row, reason, destination))
        closeProfile()
    }

    // When Android cannot start the page's process, the view reports nothing and stays empty.
    private var pageShown = false
    private val startTimeout = Runnable {
        val row = boundRow
        if (pageShown || row == null || upgrading) return@Runnable
        if (isSetup) endSetup(SetupOutcome.FAILED)
        else if (isHome && matchesBoundRow(row)) leaveHome(row, WebHome.RecoveryReason.START_FAILED)
    }

    private val upgradeTimeout = Runnable { boundRow?.let { onUpgradeSession(it, false) } }

    private fun onUpgradeSession(row: ExactAccountIdentity, restored: Boolean) {
        if (!upgrading || !matchesBoundRow(row) ||
            !lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) return
        if (!restored || settingsChannel?.onAppPage() != true || !WebHome.finishUpgrade(this, row)) return leaveForChoice(row)
        intent.putExtra(EXTRA_HOME, true)
        val view = checkNotNull(webView)
        val container = view.parent as LinearLayout
        container.removeViewAt(0)
        homeStatus = WebHomeStatus(this, row, container).also { it.refresh() }
        webDarkTheme?.let(::applyPageTheme)
        view.bringToFront()
        view.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        view.setOnTouchListener(null)
        view.alpha = 1f
        ReminderDelivery.rebuild(this)
        BackgroundRefresh.schedule(applicationContext)
        if (hasDestination) settingsChannel?.destinationChanged()
        upgradeDialog = appDialog(this)
            .setTitle(R.string.overview_upgrade_title)
            .setMessage(R.string.overview_upgrade_message)
            .setPositiveButton(R.string.overview_upgrade_next) { _, _ ->
                upgradeDialog = appDialog(this)
                    .setTitle(R.string.overview_upgrade_sync_title)
                    .setMessage(R.string.overview_upgrade_sync)
                    .setPositiveButton(android.R.string.ok, null)
                    .show()
            }
            .setNegativeButton(R.string.skip, null)
            .show()
    }

    internal var statusPrompt: androidx.appcompat.app.AlertDialog? = null
        private set

    internal fun openStatusSettings(
        row: ExactAccountIdentity, subscription: Boolean, action: AccountDashboardAction? = null,
    ) {
        if (!matchesBoundRow(row)) return
        val view = webView ?: return
        val channel = settingsChannel ?: return
        val sameRoute = channel.currentRouteGuard()
        fun current() = lifecycle.currentState == androidx.lifecycle.Lifecycle.State.RESUMED &&
            channel === settingsChannel && sameRoute() && matchesBoundRow(row) &&
            DeviceSignOut.readMarker(this)?.row != row && WebHome.canOpen(this, row)

        // A live form can decline navigation. Confirm the repair over that page and check
        // the route, account and visible issue again before changing any Android setting.
        fun fallback() {
            if (!current() || statusPrompt?.isShowing == true) return
            if (!subscription) {
                if (action == null) return
                // Manual schedules don't benefit from a device-wide change. They sync once instead.
                val enable = action == AccountDashboardAction.ENABLE_SYNC && channel.canEnableMasterSync()
                val restore = action == AccountDashboardAction.OPEN_SYNC_SETTINGS
                fun offered() = current() && homeStatus?.offers(action) == true &&
                    (!enable || channel.canEnableMasterSync())
                if (!offered()) return
                statusPrompt = appDialog(this)
                    .setTitle(if (enable) R.string.dashboard_enable_sync else R.string.web_recovery_sync)
                    .setMessage(if (enable) getString(R.string.web_settings_device_scope)
                        else getString(R.string.web_settings_account_scope, row.name))
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(android.R.string.ok) { _, _ ->
                        if (!offered()) return@setPositiveButton
                        lifecycleScope.launch {
                            val ok = try {
                                if (enable) {
                                    SystemAppActions.enableMasterSync()
                                    ContentResolver.getMasterSyncAutomatically()
                                } else {
                                    if (restore) AccountSyncInterval(this@WebAppActivity, row).restore(::current)
                                    val account = Account(row.name, row.type)
                                    SystemSyncPolicy(this@WebAppActivity).read(account, row.creationId)?.readable == true && current() &&
                                        requestSync(applicationContext, account, forceCollectionRefresh = true,
                                            expectedCreationId = row.creationId)
                                }
                            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                                throw cancelled
                            } catch (_: Exception) {
                                false
                            }
                            if (!ok) Toast.makeText(this@WebAppActivity, R.string.web_recovery_sync_failed, Toast.LENGTH_LONG).show()
                            homeStatus?.refresh()
                        }
                    }.show()
                return
            }
            statusPrompt = appDialog(this)
                .setTitle(R.string.subscription_manage)
                .setMessage(getString(R.string.web_settings_open_subscription, row.name))
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(android.R.string.ok) { _, _ ->
                    if (current()) {
                        val target = Intent(Intent.ACTION_VIEW, Uri.parse(BillingManager.BILLING_MANAGE_URL))
                            .addCategory(Intent.CATEGORY_BROWSABLE)
                        if (!SystemAppActions.launchSystemApp(target) { startActivity(it) })
                            Toast.makeText(this, R.string.dashboard_open_app_unavailable, Toast.LENGTH_SHORT).show()
                    }
                }.show()
        }
        if (!channel.onAppPage()) return fallback()
        val event = if (subscription) "androidaccountsettings" else "androidsyncsettings"
        view.evaluateJavascript("window.dispatchEvent(new Event('$event', { cancelable: true }))") { unhandled ->
            if (unhandled == "true" && channel === settingsChannel && channel.onAppPage()) fallback()
        }
    }

    internal fun hasBundledNotes(): Boolean =
        WebCalendar.get().bundle()?.file("/notes/")?.contentType == "text/html"

    internal fun systemSyncChanged() {
        settingsChannel?.systemSyncChanged()
    }

    internal fun isInternalView() = isInternalEntry && !isFinishing && !isDestroyed

    internal fun matchesBoundRow(row: ExactAccountIdentity) =
        boundRow == row && webView != null && !isFinishing && !isDestroyed &&
            WebCalendar.get().current(row) && WebCalendar.get().enabledProfile(row)?.name == boundProfile

    internal fun requestReminderPermission() {
        if (isHome && NotificationUtils.shouldRequestPermission(this)) {
            NotificationUtils.markPermissionRequested(this)
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    /**
     * A question from Android pauses the page. One during the page's own sign-in would leave the login form
     * standing behind it, so they start when the page is signed in. True while one is on screen.
     */
    private fun startPermissionQuestions(): Boolean = permissionFlow?.let {
        dispatchPermission(it.start(notificationDueForTesting ?: NotificationUtils.shouldRequestPermission(this)))
    } == true

    private fun dispatchPermission(action: NotificationPermissionFlow.Action): Boolean {
        val row = boundRow ?: return false
        val account = Account(row.name, row.type)
        if (!WebHome.canOpen(this, row)) return false
        return when (action) {
            NotificationPermissionFlow.Action.LAUNCH_NOTIFICATION_REQUEST -> {
                NotificationUtils.markPermissionRequested(this)
                if (WebHome.canOpen(this, row)) notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                true
            }
            NotificationPermissionFlow.Action.CONTINUE_RUNTIME_PERMISSIONS ->
                !AccountSettings.limitedIntegrations(AccountManager.get(this), account) &&
                    PermissionsActivity.requestForAccount(this, account, row.creationId)
            NotificationPermissionFlow.Action.WAIT_FOR_NOTIFICATION_RESULT -> true
            NotificationPermissionFlow.Action.NONE -> false
        }
    }

    internal fun closeProfile() {
        boundRow = null
        destroyWebView()
        finish()
    }

    private fun showMessage(message: Int) {
        val text = TextView(this)
        text.setText(message)
        text.gravity = Gravity.CENTER
        val padding = (24 * resources.displayMetrics.density).toInt()
        text.setPadding(padding, padding, padding, padding)
        setContentView(text)
    }

    companion object {
        private const val PAGE_CONFIGURATION = ActivityInfo.CONFIG_UI_MODE or ActivityInfo.CONFIG_FONT_SCALE or
            ActivityInfo.CONFIG_DENSITY or ActivityInfo.CONFIG_LOCALE or ActivityInfo.CONFIG_LAYOUT_DIRECTION
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_ACCOUNT_TYPE = "accountType"
        private const val EXTRA_CREATION_ID = "creationId"
        private const val STATE_TASK_REMINDER_HIDDEN = "webapp.task_reminder_hidden"
        private const val STATE_REPORT_DRAFT = "webapp.report_draft"
        private const val STATE_PROFILE = "webapp.profile"
        internal const val EXTRA_UPGRADE = "webapp.upgrade"
        internal const val EXTRA_DESTINATION = "webapp.destination"
        private const val STATE_DESTINATION = "webapp.destination"
        private const val EXTRA_HOME = "webapp.home"
        private const val EXTRA_SETUP = "webapp.setup"
        private const val STATE_NOTIFICATION_PENDING = "webapp.notification_pending"
        private const val STATE_RUNTIME_STARTED = "webapp.runtime_started"
        private const val START_TIMEOUT_MS = 15_000L
        private val COOKIE_SAVE_DELAYS_MS = longArrayOf(3_000L, 16_000L)

        internal fun newIntent(context: Context, account: Account, creationId: String?): Intent =
            Intent(context, WebAppActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account.name)
                .putExtra(EXTRA_ACCOUNT_TYPE, account.type)
                .putExtra(EXTRA_CREATION_ID, creationId)

        internal fun homeIntent(context: Context, account: Account, creationId: String): Intent =
            newIntent(context, account, creationId).putExtra(EXTRA_HOME, true)

        internal fun setupIntent(context: Context, row: ExactAccountIdentity): Intent =
            newIntent(context, Account(row.name, row.type), row.creationId).putExtra(EXTRA_SETUP, true)

        @Volatile
        internal var resultRegistryForTesting: ActivityResultRegistry? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        @Volatile
        internal var notificationDueForTesting: Boolean? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** Instrumentation seam: tests load a small fixture bundle from their own APK. Null everywhere else. */
        @VisibleForTesting
        @Volatile
        internal var assetsOverride: AssetManager? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** Replaces the wait for a first page, so a test can end it before any page shows. */
        @VisibleForTesting
        @Volatile
        internal var startTimeoutForTesting: Long? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        /** Makes the WebView constructor throw, as it does when the WebView package is missing. */
        @VisibleForTesting
        @Volatile
        internal var webViewCreationFailsForTesting = false
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        @VisibleForTesting
        @Volatile
        internal var requestObserverForTesting: ((Uri, Boolean) -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }
    }
}
