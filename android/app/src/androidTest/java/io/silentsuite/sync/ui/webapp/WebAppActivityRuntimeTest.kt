/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Instrumentation
import android.content.ClipData
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.util.TypedValue
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckedTextView
import android.widget.TextView
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.ActivityOptionsCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.GravityCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.drawerlayout.widget.DrawerLayout
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.preference.SwitchPreferenceCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.assertion.ViewAssertions.doesNotExist
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import at.bitfire.ical4android.TaskProvider
import com.google.android.material.navigation.NavigationView
import com.etebase.client.Client
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.birthdays.BirthdayCalendar
import io.silentsuite.sync.dataexport.AndroidDataExporter
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.edit.HeldReason
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.syncadapter.requestSyncDispatchOverride
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.account.AccountActivity
import io.silentsuite.sync.ui.account.SystemAppActions
import io.silentsuite.sync.ui.notes.SensitiveClip
import io.silentsuite.sync.ui.report.ProblemReportTransport
import io.silentsuite.sync.ui.AccountInfo
import io.silentsuite.sync.ui.AccountInfoViewModel
import io.silentsuite.sync.ui.CollectionListItemInfo
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.AndroidCurrentAccountSignOut
import io.silentsuite.sync.ui.AppRoutes
import io.silentsuite.sync.ui.AppSettingsActivity
import io.silentsuite.sync.ui.NativeSyncSettings
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.CurrentAccountSignOutCoordinator
import io.silentsuite.sync.ui.CurrentAccountSignOutState
import io.silentsuite.sync.ui.finishSignOut
import io.silentsuite.sync.ui.CurrentAccountSignOutViewModel
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.HomeActivity
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.UnsyncedNotesDialogFragment
import io.silentsuite.sync.ui.UnsyncedNotesSignOutPolicy
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.settings.SettingsCategory
import io.silentsuite.sync.ui.setup.AccountCreationRegistry
import io.silentsuite.sync.ui.setup.ContextualPermissionPlan
import io.silentsuite.sync.ui.setup.GuardedRecoveryRemoval
import io.silentsuite.sync.ui.setup.LoginActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.PostLoginSyncConfigurator
import io.silentsuite.sync.utils.AndroidCompat
import io.silentsuite.sync.utils.NotificationUtils
import io.silentsuite.sync.utils.TaskProviderHandling
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.OkHttpClient
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.xmlpull.v1.XmlPullParser
import org.junit.runner.RunWith
import java.io.File
import java.net.InetAddress
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.ZipFile

/**
 * The debug web screen on the device's real WebView, showing a small fixture
 * bundle from this test APK (`src/androidTest/assets/webapp`, written by
 * `src/androidTest/webapp-fixture/generate.mjs`) instead of the web app. No
 * test needs the network: every page and script is answered from the fixture.
 *
 * A WebView without storage profiles (the API 29 emulator image) refuses the
 * screen; there each test checks that refusal instead of being skipped.
 */
@RunWith(AndroidJUnit4::class)
class WebAppActivityRuntimeTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context: Context get() = instrumentation.targetContext
    private val manager: AccountManager get() = AccountManager.get(context)
    // Every launch names its account, so rows that exist on the device already are
    // neither needed nor touched: the test removes only the rows it added.
    private val added = LinkedHashMap<Account, String?>()

    private var previousNotesToggleEffect: ((Context, Account, String, Boolean) -> Unit)? = null

    @Before
    fun setUp() {
        previousNotesToggleEffect = NativeSyncSettings.notesToggleEffectOverride
        NativeSyncSettings.notesToggleEffectOverride = { _, _, _, _ -> }
        WebAppActivity.assetsOverride = instrumentation.context.assets
        // Account entry shows its native choice, whatever this device's WebView can do.
        WebSignInActivity.entryAllowedForTesting = false
    }

    @After
    fun tearDown() {
        NativeSyncSettings.notesToggleEffectOverride = previousNotesToggleEffect
        WebHomeGateOverride.forceOff = false
        WebSignInActivity.entryAllowedForTesting = null
        WebAppActivity.requestObserverForTesting = null
        WebSettingsActions.beforeAccountReadForTesting = null
        WebSettingsActions.notesClockForTesting = null
        WebSettingsChannel.replyObserverForTesting = null
        var failure: Throwable? = null
        try { markFixtureProfilesForDeletion() } catch (t: Throwable) { failure = t }
        WebAppActivity.assetsOverride = null
        for (account in added.keys) {
            try { removeAccountAndWait(account) } catch (t: Throwable) { if (failure == null) failure = t }
        }
        failure?.let { throw it }
    }

    @Test
    fun launcherKeepsEarlierDrawerConsentNativeAndHonorsOnlyTheExactHomeChoice() {
        val account = addHostedAccount("launcher-home")
        val sibling = addHostedAccount("launcher-sibling")
        val row = identity(account)
        val active = ActiveAccountManager.getActiveIdentity(context)
        val notifications = context.getSharedPreferences("notification_permissions", Context.MODE_PRIVATE)
        val requested = "post_notifications_requested"
        val previousNotificationMarker = notifications.all[requested] as? Boolean
        val billing = AccountInfoViewModel.billingStatusOverride
        AccountInfoViewModel.billingStatusOverride = { _, _, _ ->
            io.silentsuite.sync.billing.BillingManager.SubscriptionStatus("active", null, null, null, null)
        }
        try {
            NotificationUtils.markPermissionRequested(context)
            // Use the package launcher through its real entry point, with the exact row saved.
            assertTrue(ActiveAccountManager.setActiveAccount(context, row))
            launchHomeEntry()
            // A session that cannot move over ends on the renderer-free way in, never on the old overview.
            val wayIn = await("the way in for an account that never chose this home") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<WebRecoveryActivity>().singleOrNull()
                        ?.takeIf { it.intent.getStringExtra("creationId") == row.creationId }
                }
            }
            assertNull(WebHome.choice(context, row))
            if (!onMain { WebHome.eligible(row) }) {
                assertFalse(WebHome.setChoice(context, row, enabled = true))
                finishRecovery(wayIn)
                return
            }

            assertTrue(onMain { WebHome.canUpgrade(context, row) })
            val before = WebCalendar.get().ownProfile(row)
            onMain {
                assertEquals(WebHome.RecoveryReason.CHOICE, wayIn.reasonForTesting)
                assertEquals(context.getString(R.string.web_home_enter),
                    wayIn.findViewById<android.widget.TextView>(R.id.web_recovery_retry).text.toString())
                assertTrue(wayIn.findViewById<View>(R.id.web_recovery_retry).performClick())
            }
            val entered = await("one tap to open the new home") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<WebAppActivity>().singleOrNull { it.matchesBoundRow(row) && it.isHome }
                }
            }
            assertEquals(true, WebHome.choice(context, row))
            assertEquals("The existing web copy is reused", before, WebCalendar.get().ownProfile(row))
            onMain { entered.finish() }
            instrumentation.waitForIdleSync()
            assertFalse(onMain { WebHome.canUpgrade(context, row) })
            assertNull(WebHome.choice(context, identity(sibling)))
            // The installed shortcut still asks for Sync, now inside the app.
            val shortcut = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
                .putExtra(AccountActivity.EXTRA_ACCOUNT, account)
                .putExtra(AccountActivity.EXTRA_CREATION_ID, row.creationId)
            context.startActivity(shortcut.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            val sync = await("the installed shortcut to open Sync in the exact home") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<WebAppActivity>().singleOrNull { it.matchesBoundRow(row) && it.isHome }
                }
            }
            onMain {
                assertEquals(AppRoutes.Page.SYNC.path, sync.intent.getStringExtra(WebAppActivity.EXTRA_DESTINATION))
                sync.finish()
            }
            instrumentation.waitForIdleSync()

            // Both completed setup and explicit selection must ignore the active sibling.
            for (entry in listOf(
                PostLoginSetupActivity.newIntent(context, account, row.creationId),
                HomeActivity.newIntent(context, row),
            )) {
                assertTrue(ActiveAccountManager.setActiveAccount(context, identity(sibling)))
                val overview = instrumentation.addMonitor(AccountActivity::class.java.name, null, false)
                try {
                    context.startActivity(entry.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    val resumed = await("the selected row to open the exact home") {
                        onMain {
                            ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                                .filterIsInstance<WebAppActivity>().singleOrNull { it.matchesBoundRow(row) && it.isHome }
                        }
                    }
                    try {
                        assertEquals(0, overview.hits)
                        assertEquals(row, ActiveAccountManager.getActiveIdentity(context))
                        assertFalse(onMain { io.silentsuite.sync.ui.importlocal.ImportGuide.takeOffer(row.creationId) })
                    } finally {
                        onMain { resumed.finish() }
                        instrumentation.waitForIdleSync()
                    }
                } finally {
                    instrumentation.removeMonitor(overview)
                }
            }
            val launcherOverview = instrumentation.addMonitor(AccountActivity::class.java.name, null, false)
            val home = try {
                launchHomeEntry()
                await("the launcher to open the opted-in web home") {
                    onMain {
                        ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                            .filterIsInstance<WebAppActivity>().singleOrNull()?.takeIf { it.matchesBoundRow(row) }
                    }
                }.also { assertEquals(0, launcherOverview.hits) }
            } finally {
                instrumentation.removeMonitor(launcherOverview)
            }
            assertEquals(0, home.intent.flags and Intent.FLAG_ACTIVITY_NEW_DOCUMENT)
            assertEquals(0, home.intent.flags and Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
            onMain { home.onBackPressedDispatcher.onBackPressed() }
            val options = awaitRecovery(row, WebHome.RecoveryReason.SIGN_IN)
            onMain { assertEquals(View.GONE, options.findViewById<View>(R.id.web_recovery_retained).visibility) }
            onMain {
                assertEquals(home.taskId, options.taskId)
                options.onBackPressedDispatcher.onBackPressed()
            }
            await("Back returns to the same web home") {
                onMain {
                    home.takeIf { ActivityLifecycleMonitorRegistry.getInstance().getLifecycleStageOf(it) == Stage.RESUMED }
                }
            }
            checkWebHomeReturn(home)
            onMain {
                home.finish()
            }
            instrumentation.waitForIdleSync()

            WebHomeGateOverride.forceOff = true
            launchHomeEntry()
            val fallback = awaitNativeDashboard(account)
            checkDashboardReturn(fallback)
            onMain { fallback.finish() }
            assertEquals(true, WebHome.choice(context, row))
        } finally {
            WebHomeGateOverride.forceOff = false
            AccountInfoViewModel.billingStatusOverride = billing
            notifications.edit().apply {
                if (previousNotificationMarker == null) remove(requested)
                else putBoolean(requested, previousNotificationMarker)
            }.commit()
            if (active == null) ActiveAccountManager.clearIfActive(context, row.name, row.creationId)
            else ActiveAccountManager.setActiveAccount(context, active)
        }
    }

    @Test
    fun webHomeStatusShowsSyncAuthPermissionSubscriptionAndTaskActions() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("home-status")
        val row = identity(account)
        val model = AtomicReference(AccountInfo())
        val billing = AtomicReference("active")
        val granted = AtomicBoolean(true)
        val permissionRequests = CopyOnWriteArrayList<Pair<Activity, List<String>>>()
        val previousMaster = ContentResolver.getMasterSyncAutomatically()
        val previousProvider = TaskProviderHandling.wantedProviderResolver
        val prefs = AppPreferences(context)
        val previousAdvisory = prefs.hideTaskAppReminder
        try {
            // The account fixture starts with disabled authorities. Avoid real sync and expose
            // only the native status conditions we want to exercise.
            ContentResolver.setMasterSyncAutomatically(true)
            TaskProviderHandling.wantedProviderResolver = { null }
            prefs.hideTaskAppReminder = false
            SystemSyncPolicy.permissionGrantedForTesting = { granted.get() }
            PermissionsActivity.accountPermissionRequestForTesting = { activity, permissions ->
                permissionRequests.add(activity to permissions)
            }
            withHomeFixture({ model.get() }, { billing.get() }) {
                assertTrue(onMain { WebHome.setChoice(context, row, enabled = true) })
                pauseHomeType(account, SystemSyncPolicy.Type.CONTACTS)
                pauseHomeType(account, SystemSyncPolicy.Type.TASKS)
                fun calendarState(failure: SyncStatusStore.FailureCategory? = null) {
                    model.set(AccountInfo().apply {
                        caldav = homeService(CollectionInfo.Type.CALENDAR, failure)
                    })
                }
                calendarState(SyncStatusStore.FailureCategory.NETWORK)
                launchWebHome(account).use { openStatusSettings(it, R.string.dashboard_status_network, "androidsyncsettings") }

                // A form with no settings router stays in place. Cancelling never requests sync.
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    val before = url(scenario)
                    val previousDispatch = requestSyncDispatchOverride
                    val requests = CopyOnWriteArrayList<Pair<Account?, String>>()
                    try {
                        requestSyncDispatchOverride = { owner, authority, _ -> requests.add(owner to authority) }
                        ContentResolver.setIsSyncable(account, CalendarContract.AUTHORITY, 1)
                        assertFalse(io.silentsuite.sync.syncadapter.requestSync(context, account,
                            expectedCreationId = "stale"))
                        val button = awaitHomeButton(scenario, R.string.dashboard_status_network)
                        onMain { assertTrue(button.performClick()) }
                        awaitStatusPrompt(scenario)
                        onView(withText(context.getString(R.string.web_settings_account_scope, row.name)))
                            .inRoot(isDialog()).check(matches(isDisplayed()))
                        onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                        assertTrue(requests.isEmpty())
                        assertEquals(before, url(scenario))

                        onMain { assertTrue(button.performClick()) }
                        awaitStatusPrompt(scenario)
                        onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                        assertEquals(listOf(account to CalendarContract.AUTHORITY), requests.toList())
                        assertEquals(before, url(scenario))

                        // A configuration problem is repaired over the same form. A manual schedule stays manual.
                        val sync = SystemSyncPolicy(context)
                        val interval = checkNotNull(sync.read(account, row.creationId)).interval
                        sync.setInterval(account, row.creationId, AccountSettings.SYNC_INTERVAL_MANUALLY)
                        try {
                            calendarState(SyncStatusStore.FailureCategory.CONFIGURATION)
                            scenario.onActivity { ViewModelProvider(it)[AccountInfoViewModel::class.java].loadAccount() }
                            val repair = awaitHomeButton(scenario, R.string.dashboard_status_configuration)
                            onMain { assertTrue(repair.performClick()) }
                            awaitStatusPrompt(scenario)
                            onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                            await("the repaired account to sync") { requests.takeIf { it.size == 2 } }
                            assertEquals(AccountSettings.SYNC_INTERVAL_MANUALLY,
                                checkNotNull(sync.read(account, row.creationId)).interval)
                            assertEquals(before, url(scenario))
                        } finally {
                            sync.setInterval(account, row.creationId, interval)
                        }
                    } finally {
                        ContentResolver.setIsSyncable(account, CalendarContract.AUTHORITY, 0)
                        requestSyncDispatchOverride = previousDispatch
                    }
                }

                // The next attempt is ordinary progress, which only the page's header shows.
                calendarState(SyncStatusStore.FailureCategory.NETWORK)
                launchWebHome(account).use { scenario ->
                    awaitHomeButton(scenario, R.string.dashboard_status_network)
                    model.set(AccountInfo().apply {
                        caldav = homeService(CollectionInfo.Type.CALENDAR).apply { refreshing = true }
                    })
                    scenario.onActivity { ViewModelProvider(it)[AccountInfoViewModel::class.java].loadAccount() }
                    await("sync progress to leave the native bar") {
                        var hidden = false
                        scenario.onActivity { activity ->
                            hidden = listOf(R.string.dashboard_status_network, R.string.dashboard_status_syncing)
                                .all { homeButton(activity, it) == null }
                        }
                        if (hidden) Unit else null
                    }
                }

                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_USERNAME, "android-user"))
                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_ETEBASE_SESSION, "fixture-only"))
                calendarState(SyncStatusStore.FailureCategory.AUTHENTICATION)
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    evaluate(scenario, "location.href = '/calendar/'; 'asked'")
                    awaitPage(scenario, SECOND_TITLE)
                    checkStatusSignIn(scenario, row)
                    assertEquals("$ORIGIN/calendar/", url(scenario))
                }
                // Restore/login has no authenticated settings listener.
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    checkStatusSignIn(scenario, row)
                }

                // Limited integrations skip the automatic prompt. The visible action may still
                // request the Calendar permissions explicitly, without touching Contacts or Tasks.
                assertTrue(AccountSettings.limitedIntegrations(manager, account))
                granted.set(false)
                calendarState()
                launchWebHome(account).use { scenario ->
                    val permissionButton = awaitHomeButton(scenario, R.string.dashboard_status_permission_needed)
                    assertTrue(permissionRequests.isEmpty())
                    scenario.onActivity { activity ->
                        // The fixture page is light, whatever Android's own theme is.
                        val page = activity.pageColors(dark = false)
                        assertEquals(page.getColor(R.color.semantic_background),
                            (permissionButton.background as ColorDrawable).color)
                        assertEquals(page.getColor(R.color.semantic_on_surface), permissionButton.currentTextColor)
                        assertTrue(permissionButton.minHeight >= activity.resources.getDimensionPixelSize(R.dimen.touch_target_min))
                        assertTrue(permissionButton.compoundDrawablesRelative[0] != null)
                        assertTrue(permissionButton.compoundDrawablesRelative[2] != null)
                        assertTrue(permissionButton.performClick())
                        assertEquals(listOf(activity to ContextualPermissionPlan.CALENDAR), permissionRequests.toList())
                    }
                }
                granted.set(true)

                billing.set("past_due")
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    val before = url(scenario)
                    val button = awaitHomeButton(scenario, R.string.subscription_status_past_due)
                    onMain { assertTrue(button.performClick()) }
                    awaitStatusPrompt(scenario)
                    onView(withText(R.string.subscription_manage)).inRoot(isDialog()).check(matches(isDisplayed()))
                    onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                    assertEquals(before, url(scenario))
                    openStatusSettings(scenario, R.string.subscription_status_past_due, "androidaccountsettings")
                }
                billing.set("active")

                val taskAdvisory = R.string.dashboard_status_task_app_needed
                model.set(AccountInfo().apply {
                    caldav = homeService(CollectionInfo.Type.CALENDAR, SyncStatusStore.FailureCategory.NETWORK)
                    taskdav = homeService(CollectionInfo.Type.TASKS)
                })
                launchWebHome(account).use { scenario ->
                    // Seeing Calendar's error proves the model arrived and that an ineligible
                    // Tasks advisory did not take precedence.
                    awaitHomeButton(scenario, R.string.dashboard_status_network)
                    scenario.onActivity { assertNull(homeButton(it, taskAdvisory)) }
                }
                // Tasks work here without a task app, so they need no notice in any mode.
                val policy = SystemSyncPolicy(context)
                await("the Tasks pause to settle") {
                    policy.read(account, row.creationId)?.types?.getValue(SystemSyncPolicy.Type.TASKS)
                        ?.takeIf { it.mode == SystemSyncPolicy.Mode.WEB_ONLY && !it.waiting }
                }
                val enabled = policy.setMode(account, row.creationId, SystemSyncPolicy.Type.TASKS, SystemSyncPolicy.Mode.BOTH)
                assertTrue(enabled in setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING))
                launchWebHome(account).use { scenario ->
                    awaitHomeButton(scenario, R.string.dashboard_status_network)
                    scenario.onActivity { assertNull(homeButton(it, taskAdvisory)) }
                }

                // A stale device-wide prompt must not enable anything after permission loss.
                val previousEnable = SystemAppActions.masterSyncEnableOverride
                var enableCalls = 0
                try {
                    SystemAppActions.masterSyncEnableOverride = { enableCalls++ }
                    ContentResolver.setMasterSyncAutomatically(false)
                    ContentResolver.setIsSyncable(account, CalendarContract.AUTHORITY, 1)
                    ContentResolver.setSyncAutomatically(account, CalendarContract.AUTHORITY, true)
                    calendarState()
                    launchWebHome(account).use { scenario ->
                        awaitPage(scenario, START_TITLE)
                        val before = url(scenario)
                        val button = awaitHomeButton(scenario, R.string.dashboard_status_paused)
                        onMain { assertTrue(button.performClick()) }
                        awaitStatusPrompt(scenario)
                        onView(withText(R.string.web_settings_device_scope)).inRoot(isDialog()).check(matches(isDisplayed()))
                        granted.set(false)
                        onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                        assertEquals(0, enableCalls)
                        assertFalse(ContentResolver.getMasterSyncAutomatically())
                        assertEquals(before, url(scenario))
                    }
                } finally {
                    ContentResolver.setSyncAutomatically(account, CalendarContract.AUTHORITY, false)
                    ContentResolver.setIsSyncable(account, CalendarContract.AUTHORITY, 0)
                    SystemAppActions.masterSyncEnableOverride = previousEnable
                }
            }
        } finally {
            ContentResolver.setMasterSyncAutomatically(previousMaster)
            TaskProviderHandling.wantedProviderResolver = previousProvider
            prefs.hideTaskAppReminder = previousAdvisory
            SystemSyncPolicy.permissionGrantedForTesting = null
            PermissionsActivity.accountPermissionRequestForTesting = null
        }
    }

    @Test
    fun webHomeRequestsNotificationsBeforeOneEligibleRuntimeHandoffAcrossRotation() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("home-permission-sequence")
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, null))
        pauseHomeType(account, SystemSyncPolicy.Type.CONTACTS)
        pauseHomeType(account, SystemSyncPolicy.Type.TASKS)
        withHomeFixture {
            val (key, value) = AccountSettings.webHomeChoiceField(identity(account).creationId, enabled = true)
            check(AccountSettings.writeVerified(manager, account, key, value))
            val notifications = HomeNotificationRegistry()
            withHomePermissionFixture(notifications) { requests ->
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    // The page is still at its own sign-in; a question now would leave the form behind it.
                    assertTrue(notifications.inputs.isEmpty())
                    reportRestoredSession(scenario)
                    scenario.onActivity {
                        assertEquals(listOf(Manifest.permission.POST_NOTIFICATIONS), notifications.inputs)
                        assertTrue(requests.isEmpty())
                    }
                    val original = AtomicReference<WebAppActivity>()
                    scenario.onActivity { original.set(it) }
                    scenario.recreate()
                    scenario.onActivity { recreated ->
                        assertTrue(recreated !== original.get())
                        assertEquals(listOf(Manifest.permission.POST_NOTIFICATIONS), notifications.inputs)
                        assertTrue(requests.isEmpty())
                        assertTrue(notifications.answer())
                        assertEquals(listOf(recreated to ContextualPermissionPlan.CALENDAR), requests.toList())
                    }
                    scenario.recreate()
                    awaitPage(scenario, SETTINGS_TITLE)
                    awaitSettings(scenario)
                    reportRestoredSession(scenario)
                    scenario.onActivity {
                        assertEquals(1, notifications.inputs.size)
                        assertEquals("a completed handoff must not repeat after recreation", 1, requests.size)
                    }
                }
            }
        }
    }

    @Test
    fun webHomePermissionResultSkipsLimitedAndReplacedRows() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val limited = addHostedAccount("home-permission-limited")
        val replaced = addHostedAccount("home-permission-replaced")
        val replacedRow = identity(replaced)
        assertTrue(AccountSettings.writeVerified(manager, replaced, AccountSettings.KEY_LIMITED_INTEGRATIONS, null))
        for (account in listOf(limited, replaced)) {
            pauseHomeType(account, SystemSyncPolicy.Type.CONTACTS)
            pauseHomeType(account, SystemSyncPolicy.Type.TASKS)
        }
        withHomeFixture {
            for (account in listOf(limited, replaced)) {
                val notifications = HomeNotificationRegistry()
                withHomePermissionFixture(notifications) { requests ->
                    val (key, value) = AccountSettings.webHomeChoiceField(identity(account).creationId, enabled = true)
            check(AccountSettings.writeVerified(manager, account, key, value))
                    launchWebHome(account).use { scenario ->
                        awaitPage(scenario, START_TITLE)
                        reportRestoredSession(scenario)
                        scenario.onActivity {
                            assertEquals(listOf(Manifest.permission.POST_NOTIFICATIONS), notifications.inputs)
                            assertTrue(requests.isEmpty())
                            if (account == replaced) {
                                assertTrue(AccountSettings.writeVerified(manager, replaced, AccountSettings.KEY_CREATION_ID,
                                    "replacement-generation"))
                            }
                            try {
                                // Deliver through the still-alive activity before any automatic
                                // account-change callback can hide a missing generation check.
                                assertTrue(notifications.answer())
                                assertTrue(requests.isEmpty())
                            } finally {
                                if (account == replaced) {
                                    assertTrue(AccountSettings.writeVerified(manager, replaced, AccountSettings.KEY_CREATION_ID,
                                        replacedRow.creationId))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    @Test
    fun webHomeShowsRecoveryWithUnsupportedWebViewOrLostRendererAndKeepsProfile() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("home-fallback")
        val row = identity(account)
        withHomeFixture {
            assertTrue(onMain { WebHome.setChoice(context, row, enabled = true) })
            val profile = checkNotNull(WebCalendar.get().ownProfile(row))
            val sibling = identity(addHostedAccount("recovery-choice"))
            assertTrue(onMain { WebHome.setChoice(context, sibling, enabled = true) })
            try {
                assertTrue(ActiveAccountManager.setActiveAccount(context, row))
                WebHome.settingsChannelSupportedForTesting = false
                launchHomeEntry()
                val outdated = awaitRecovery(row, WebHome.RecoveryReason.WEBVIEW_OUTDATED)
                onMain { assertTrue(outdated.findViewById<View>(R.id.web_recovery_browser).isShown) }
                finishRecovery(outdated)

                WebCalendar.webViewProviderOverride = false
                WebHome.webViewMissingForTesting = true
                launchHomeEntry()
                checkRecoveryAccountActions(row, sibling)
                assertTrue(ActiveAccountManager.setActiveAccount(context, row))
            } finally {
                WebCalendar.webViewProviderOverride = null
                WebHome.webViewMissingForTesting = null
                WebHome.settingsChannelSupportedForTesting = null
            }
            assertEquals(true, WebHome.choice(context, row))
            assertEquals(profile, WebCalendar.get().ownProfile(row))

            launchWebHome(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                fun binding() = settingsCommand(scenario, "readPresentation").getJSONObject("result")
                    .getString("offlineBinding")
                val first = binding()
                assertTrue(first.matches(Regex("[0-9a-f]{64}")))
                assertTrue(first == binding() && first == WebOfflineBinding.read(context, profile))
                // A place asked for from outside is offered until the page takes it, exactly once.
                fun offered() = settingsCommand(scenario, "readPresentation").getJSONObject("result").has("destination")
                fun taken() = settingsCommand(scenario, "takeDestination").getJSONObject("result")
                assertFalse(offered())
                scenario.onActivity { it.openDestination(checkNotNull(AppRoutes.Page.SYNC.path)) }
                assertTrue(offered())
                assertEquals(AppRoutes.Page.SYNC.path, taken().getString("path"))
                assertFalse(offered())
                assertTrue(taken().isNull("path"))
                val nonce = java.io.File(context.noBackupFilesDir, "web_offline_installation").readBytes()
                assertEquals(32, nonce.size)
                assertFalse(first == WebOfflineBinding.derive(ByteArray(32), profile))
                assertFalse(first == WebOfflineBinding.derive(nonce, profile.copy(owner = row.copy(creationId = "replacement"))))
                assertFalse(first == WebOfflineBinding.derive(nonce, profile.copy(generation = profile.generation + 1)))
                scenario.onActivity { home ->
                    val webView = checkNotNull(home.webViewForTesting)
                    @Suppress("DEPRECATION")
                    val detail = object : RenderProcessGoneDetail() {
                        override fun didCrash() = true
                        override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
                    }
                    assertTrue(webView.webViewClient.onRenderProcessGone(webView, detail))
                    assertNull(home.webViewForTesting)
                }
                finishRecovery(awaitRecovery(row, WebHome.RecoveryReason.RENDERER_CRASHED))
                assertEquals(true, WebHome.choice(context, row))
                assertEquals(profile, WebCalendar.get().ownProfile(row))
            }
            // No page within the limit: recovery comes back instead of an empty screen.
            WebAppActivity.startTimeoutForTesting = 0L
            try {
                launchWebHome(account).use {
                    val stopped = awaitRecovery(row, WebHome.RecoveryReason.START_FAILED)
                    onMain {
                        val detail = stopped.findViewById<TextView>(R.id.web_recovery_detail)
                        assertTrue(detail.isShown)
                        assertEquals(context.getString(R.string.web_recovery_restart), detail.text.toString())
                        assertFalse(stopped.findViewById<View>(R.id.web_recovery_browser).isShown)
                    }
                    finishRecovery(stopped)
                }
            } finally {
                WebAppActivity.startTimeoutForTesting = null
            }
        }
    }

    /** Used only by the credential-free parity run. Never capture an existing device account. */
    fun captureMissingProvider(night: Boolean, capture: java.util.function.Consumer<String>) {
        check(manager.getAccountsByType(App.accountType).isEmpty())
        setUp()
        try {
            withHomeFixture {
                val sample = if (night) "night" else "day"
                val row = identity(addAccount("sample-$sample@example.invalid", "sample-$sample-row", HOSTED_SERVER))
                assertTrue(onMain { WebHome.setChoice(context, row, enabled = true) })
                WebCalendar.webViewProviderOverride = false
                WebHome.webViewMissingForTesting = true
                try {
                    onMain { context.startActivity(HomeActivity.newIntent(context, row).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    val panel = awaitRecovery(row, WebHome.RecoveryReason.WEBVIEW_MISSING)
                    try {
                        onView(withId(R.id.web_recovery_message)).check(matches(isDisplayed()))
                        onMain {
                            val mode = panel.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
                            assertEquals(night, mode == Configuration.UI_MODE_NIGHT_YES)
                            assertEquals(row.name, panel.findViewById<TextView>(R.id.web_recovery_account).text.toString())
                        }
                        val theme = if (night) "dark" else "light"
                        capture.accept("parity-recovery-$theme")
                        onView(withId(R.id.web_recovery_sign_out))
                            .perform(androidx.test.espresso.action.ViewActions.scrollTo())
                            .check(matches(androidx.test.espresso.matcher.ViewMatchers.isCompletelyDisplayed()))
                        capture.accept("parity-recovery-actions-$theme")
                    } finally {
                        finishRecovery(panel)
                    }
                } finally {
                    WebHome.webViewMissingForTesting = null
                    WebCalendar.webViewProviderOverride = null
                }
            }
        } finally {
            tearDown()
        }
    }

    private fun checkRecoveryAccountActions(row: ExactAccountIdentity, sibling: ExactAccountIdentity) {
        val reason = WebHome.RecoveryReason.WEBVIEW_MISSING
        val recovery = awaitRecovery(row, reason)
        val device = UiDevice.getInstance(instrumentation)
        fun unchanged() {
            await("the same recovery screen to regain focus") {
                onMain { true.takeIf { recovery.hasWindowFocus() && !recovery.isFinishing } }
            }
            assertEquals(row, ActiveAccountManager.getActiveIdentity(context))
            assertTrue(recovery === awaitRecovery(row, reason))
        }
        fun pick() {
            onMain { assertTrue(recovery.findViewById<View>(R.id.web_recovery_switch).performClick()) }
            onView(withText(sibling.name)).inRoot(isDialog()).check(matches(isDisplayed()))
        }

        pick()
        device.pressBack()
        unchanged()
        pick()
        onView(withText(row.name)).inRoot(isDialog()).perform(click())
        unchanged()

        onMain { assertTrue(recovery.findViewById<View>(R.id.web_recovery_add).performClick()) }
        await("native account entry above recovery") {
            onMain {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<LoginActivity>().singleOrNull()?.takeIf { it.hasWindowFocus() }
            }
        }
        device.pressBack()
        unchanged()

        // A removed and re-added destination must not inherit the original tap.
        val stale = addHostedAccount("recovery-stale", optIn = false)
        val generation = identity(stale).creationId
        pick()
        try {
            check(AccountSettings.writeVerified(manager, stale, AccountSettings.KEY_CREATION_ID, "replacement"))
            onView(withText(stale.name)).inRoot(isDialog()).perform(click())
            unchanged()
        } finally {
            check(AccountSettings.writeVerified(manager, stale, AccountSettings.KEY_CREATION_ID, generation))
        }

        // Even with the channel unavailable, selection follows the sibling's own home preference.
        pick()
        onView(withText(sibling.name)).inRoot(isDialog()).perform(click())
        val selected = awaitRecovery(sibling, reason)
        assertTrue(onMain { recovery.isFinishing || recovery.isDestroyed })
        assertEquals(sibling, ActiveAccountManager.getActiveIdentity(context))
        assertEquals(true, WebHome.choice(context, sibling))
        finishRecovery(selected)
    }

    private fun checkRecoveryActions(recovery: WebRecoveryActivity, account: Account) {
        val requested = CopyOnWriteArrayList<Account?>()
        val previousDispatch = requestSyncDispatchOverride
        val previousCopy = SensitiveClip.clipboardOverride
        val copied = AtomicReference<ClipData>()
        val shared = AtomicReference<Intent>()
        val chooser = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_CHOOSER) return null
                shared.set(intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        instrumentation.addMonitor(chooser)
        try {
            requestSyncDispatchOverride = { owner, _, _ -> requested.add(owner) }
            SensitiveClip.clipboardOverride = { copied.set(it) }
            assertFalse(io.silentsuite.sync.syncadapter.requestSync(context, account, expectedCreationId = "stale"))
            assertFalse(io.silentsuite.sync.syncadapter.requestSync(context, null, notesOnly = true))
            assertTrue(requested.isEmpty())
            onMain {
                assertEquals(account.name, recovery.findViewById<TextView>(R.id.web_recovery_account).text.toString())
                assertEquals(View.VISIBLE, recovery.findViewById<View>(R.id.web_recovery_retained).visibility)
                assertTrue(recovery.findViewById<View>(R.id.web_recovery_sync).performClick())
                assertEquals(context.getString(R.string.web_recovery_sync_requested),
                    recovery.findViewById<TextView>(R.id.web_recovery_sync_status).text.toString())
                assertTrue(recovery.findViewById<View>(R.id.web_recovery_report).performClick())
            }
            assertEquals(setOf(account), requested.toSet())
            await("the recovery report is ready") {
                onMain { recovery.findViewById<View>(R.id.web_recovery_report).isEnabled.takeIf { it } }
            }
            onView(withText(R.string.debug_info_title)).inRoot(isDialog()).check(matches(isDisplayed()))
            assertNull(copied.get())
            assertNull(shared.get())
            onView(withId(android.R.id.button3)).inRoot(isDialog()).perform(click())
            val report = copied.get().getItemAt(0).text.toString()
            assertTrue(report.contains("Web app: could not open (BUNDLE)"))
            assertFalse(report.contains(account.name))
            onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
            assertEquals(Intent.ACTION_SEND, shared.get().action)
            assertEquals(report, shared.get().getStringExtra(Intent.EXTRA_TEXT))
            onView(withId(android.R.id.button2)).inRoot(isDialog()).perform(click())
        } finally {
            instrumentation.removeMonitor(chooser)
            SensitiveClip.clipboardOverride = previousCopy
            requestSyncDispatchOverride = previousDispatch
        }
    }

    @Test
    fun recoveryOpensWebHomeOnlyOnTryAgainAndKeepsEveryOtherRouteAndTheProfile() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("home-recovery")
        val row = identity(account)
        val homeLaunches = instrumentation.addMonitor(WebAppActivity::class.java.name, null, false)
        fun launches() = homeLaunches.hits
        fun pauseAndResume(recovery: WebRecoveryActivity) {
            // Calling onResume directly skips the framework's post-resume dispatch. The report
            // waits for AndroidX RESUMED, so put a real native screen on top and return from it.
            val monitor = ActivityLifecycleMonitorRegistry.getInstance()
            onMain { recovery.startActivity(Intent(recovery, LoginActivity::class.java)) }
            val child = await("the account choice over recovery") {
                onMain {
                    monitor.getActivitiesInStage(Stage.RESUMED).filterIsInstance<LoginActivity>()
                        .singleOrNull()?.takeIf {
                            it.taskId == recovery.taskId && recovery.lifecycle.currentState != Lifecycle.State.RESUMED
                        }
                }
            }
            onMain { child.finish() }
            await("the same recovery activity fully resumed") {
                onMain {
                    recovery.takeIf { monitor.getLifecycleStageOf(it) == Stage.RESUMED &&
                        it.lifecycle.currentState == Lifecycle.State.RESUMED }
                }
            }
        }
        fun tapRetry(recovery: WebRecoveryActivity) = onMain {
            assertTrue(recovery.findViewById<View>(R.id.web_recovery_retry).performClick())
        }
        fun awaitHome() = await("web home for the recovered row") {
            onMain {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<WebAppActivity>().singleOrNull()?.takeIf { it.matchesBoundRow(row) }
            }
        }
        try {
            withHomeFixture {
                assertTrue(onMain { WebHome.setChoice(context, row, enabled = true) })
                val profile = checkNotNull(WebCalendar.get().ownProfile(row))
                assertTrue(ActiveAccountManager.setActiveAccount(context, row))

                // (a, c, d) A missing bundle reaches recovery from the launcher; Try again stays while it is missing.
                WebAppActivity.assetsOverride = context.createPackageContext("android", 0).assets
                launchHomeEntry()
                val missing = awaitRecovery(row, WebHome.RecoveryReason.BUNDLE)
                val permissions = instrumentation.addMonitor(PermissionsActivity::class.java.name, null, true)
                val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
                try {
                    val lastSync = System.currentTimeMillis() - 3_600_000L
                    assertTrue(SyncStatusStore(context).recordSuccess(account, SyncStatusStore.Service.CALENDAR, lastSync))
                    SystemSyncPolicy.permissionGrantedForTesting = { false }
                    pauseAndResume(missing)
                    val summary = await("recovery offers permission repair without a renderer") {
                        onMain {
                            missing.findViewById<TextView>(R.id.web_recovery_summary).text.toString().takeIf {
                                missing.findViewById<View>(R.id.web_recovery_permissions).isShown
                            }
                        }
                    }
                    for (title in listOf(R.string.post_login_integration_calendar,
                            R.string.post_login_integration_contacts, R.string.post_login_integration_tasks))
                        assertTrue(summary.contains(context.getString(title)))
                    assertTrue(summary.contains(context.getString(R.string.dashboard_status_permission_needed)))
                    val stamp = android.text.format.DateUtils.formatDateTime(missing, lastSync,
                        android.text.format.DateUtils.FORMAT_SHOW_DATE or android.text.format.DateUtils.FORMAT_SHOW_TIME)
                    assertTrue(summary.lineSequence().first().contains(missing.getString(R.string.dashboard_last_success, stamp)))
                    assertEquals(0, permissions.hits)
                    onMain { assertTrue(missing.findViewById<View>(R.id.web_recovery_permissions).performClick()) }
                    assertEquals(1, permissions.hits)
                    SystemSyncPolicy.permissionGrantedForTesting = { true }
                    pauseAndResume(missing)
                    await("recovery rechecks permissions on return") {
                        onMain {
                            missing.findViewById<TextView>(R.id.web_recovery_summary).text.toString().takeIf {
                                it.lines().size == 3 && !missing.findViewById<View>(R.id.web_recovery_permissions).isShown
                            }
                        }
                    }
                    assertEquals(1, permissions.hits)

                    // Only a refused Android session offers to sign in again. A hosted account has no certificate.
                    onMain {
                        assertEquals(View.GONE, missing.findViewById<View>(R.id.web_recovery_sign_in).visibility)
                        assertEquals(View.GONE, missing.findViewById<View>(R.id.web_recovery_certificate).visibility)
                        assertEquals(View.GONE, missing.findViewById<View>(R.id.web_recovery_data).visibility)
                    }
                    assertTrue(SyncStatusStore(context).recordFailure(account, SyncStatusStore.Service.CALENDAR,
                        SyncStatusStore.FailureCategory.AUTHENTICATION))
                    pauseAndResume(missing)
                    await("recovery offers to sign in again") {
                        onMain { missing.findViewById<View>(R.id.web_recovery_sign_in).takeIf { it.isShown } }
                    }
                    assertTrue(SyncStatusStore(context).recordSuccess(account, SyncStatusStore.Service.CALENDAR))
                } finally {
                    SystemSyncPolicy.permissionGrantedForTesting = previousPermission
                    instrumentation.removeMonitor(permissions)
                }
                // This fixture has no syncable adapters. Only the unmanaged row admits manual dispatch.
                checkRecoveryActions(missing, account)

                // A managed interval is still available when no legacy authority is syncable.
                pauseHomeType(account, SystemSyncPolicy.Type.TASKS)
                val previousDispatch = requestSyncDispatchOverride
                val blockedRequests = CopyOnWriteArrayList<Account?>()
                try {
                    requestSyncDispatchOverride = { owner, _, _ -> blockedRequests.add(owner) }
                    onMain {
                        assertTrue(missing.findViewById<View>(R.id.web_recovery_sync).performClick())
                        assertEquals(context.getString(R.string.web_recovery_sync_failed),
                            missing.findViewById<TextView>(R.id.web_recovery_sync_status).text.toString())
                    }
                    assertTrue(blockedRequests.isEmpty())
                } finally {
                    requestSyncDispatchOverride = previousDispatch
                }
                val settings = AccountSettings(context, account)
                val before = checkNotNull(SystemSyncPolicy(context).read(account, row.creationId)).interval
                settings.syncWifiOnlySSID = "synthetic-network"
                try {
                    pauseAndResume(missing)
                    await("one shared interval and network rule in recovery") {
                        onMain {
                            missing.findViewById<View>(R.id.web_recovery_interval).takeIf { it.isShown &&
                                missing.findViewById<View>(R.id.web_recovery_wifi).isShown &&
                                missing.findViewById<View>(R.id.web_recovery_network).isShown }
                        }
                    }
                    onMain { assertTrue(missing.findViewById<View>(R.id.web_recovery_interval).performClick()) }
                    onView(withText(R.string.settings_sync_interval)).inRoot(isDialog()).check(matches(isDisplayed()))
                    onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                    assertEquals(before, checkNotNull(SystemSyncPolicy(context).read(account, row.creationId)).interval)
                    onMain { assertTrue(missing.findViewById<View>(R.id.web_recovery_network).performClick()) }
                    onView(withText(R.string.settings_sync_wifi_only_ssid_remove_title)).inRoot(isDialog()).check(matches(isDisplayed()))
                    onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                    assertEquals("synthetic-network", settings.syncWifiOnlySSID)

                    // A type that is only in the web app can be synced to Android from here, after one question.
                    fun taskMode() = SystemSyncPolicy(context).read(account, row.creationId)
                        ?.types?.get(SystemSyncPolicy.Type.TASKS)?.mode
                    assertEquals(SystemSyncPolicy.Mode.WEB_ONLY, taskMode())
                    requestSyncDispatchOverride = { _, _, _ -> }
                    try {
                        for (accept in listOf(false, true)) {
                            onMain { assertTrue(missing.findViewById<View>(R.id.web_recovery_modes).performClick()) }
                            onView(withText(R.string.settings_taskdav)).inRoot(isDialog()).perform(click())
                            onView(withText(context.getString(R.string.web_settings_account_scope, account.name) + "\n\n" +
                                context.getString(R.string.web_settings_sync_both))).inRoot(isDialog()).check(matches(isDisplayed()))
                            onView(withText(if (accept) android.R.string.ok else android.R.string.cancel))
                                .inRoot(isDialog()).perform(click())
                            if (!accept) assertEquals(SystemSyncPolicy.Mode.WEB_ONLY, taskMode())
                        }
                        await("Tasks sync to Android too") { true.takeIf { taskMode() == SystemSyncPolicy.Mode.BOTH } }
                        await("the control for web-only types is gone") {
                            onMain { true.takeIf { !missing.findViewById<View>(R.id.web_recovery_modes).isShown &&
                                missing.findViewById<View>(R.id.web_recovery_interval).isShown } }
                        }
                    } finally {
                        requestSyncDispatchOverride = previousDispatch
                    }
                } finally {
                    settings.syncWifiOnlySSID = null
                }
                assertEquals(profile, WebCalendar.get().ownProfile(row))
                tapRetry(missing)
                assertEquals(WebHome.RecoveryReason.BUNDLE, onMain { missing.reasonForTesting })
                assertFalse(onMain { missing.isFinishing })
                assertEquals(0, launches())
                WebAppActivity.assetsOverride = instrumentation.context.assets
                pauseAndResume(missing)
                assertEquals(0, launches())
                tapRetry(missing)
                awaitHome().let { home -> onMain { home.finish() } }
                assertEquals(1, launches())

                // (f) Renderer loss and a failed start page: no launch on display or resume, one per tap.
                for (reason in listOf(WebHome.RecoveryReason.RENDERER_CRASHED, WebHome.RecoveryReason.START_FAILED)) {
                    launchWebHome(account).use { scenario ->
                        awaitPage(scenario, START_TITLE)
                        val before = launches()
                        scenario.onActivity { home -> failRunningHome(home, reason) }
                        val recovery = awaitRecovery(row, reason)
                        pauseAndResume(recovery)
                        assertEquals(before, launches())
                        tapRetry(recovery)
                        awaitHome().let { home -> onMain { home.finish() } }
                        assertEquals(before + 1, launches())
                    }
                }

                // (g) A WebView that cannot be created keeps failing: every tap is exactly one attempt.
                WebAppActivity.webViewCreationFailsForTesting = true
                try {
                    launchHomeEntry()
                    var recovery = awaitRecovery(row, WebHome.RecoveryReason.WEBVIEW_MISSING)
                    val before = launches()
                    pauseAndResume(recovery)
                    assertEquals(before, launches())
                    val previousDispatch = requestSyncDispatchOverride
                    try {
                        requestSyncDispatchOverride = { owner, _, _ -> assertEquals(account, owner) }
                        onMain { assertTrue(recovery.findViewById<View>(R.id.web_recovery_sign_out).performClick()) }
                        awaitSignOutReview(account)
                        onView(withText(R.string.account_synchronize_now)).inRoot(isDialog()).perform(click())
                        recovery = awaitRecovery(row, WebHome.RecoveryReason.WEBVIEW_MISSING)
                        assertEquals(before, launches())
                    } finally {
                        requestSyncDispatchOverride = previousDispatch
                    }
                    onMain { assertTrue(recovery.findViewById<View>(R.id.web_recovery_sign_out).performClick()) }
                    awaitSignOutReview(account)
                    onView(withText(account.name + "\n\n" + context.getString(R.string.device_sign_out_unknown)))
                        .inRoot(isDialog()).check(matches(isDisplayed()))
                    onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                    recovery = awaitRecovery(row, WebHome.RecoveryReason.WEBVIEW_MISSING)
                    assertEquals(before, launches())
                    assertFalse(onMain { DeviceSignOut.takeSyncFirst(row, profile.name) })
                    assertNull(DeviceSignOut.readMarker(context))
                    assertEquals(profile, WebCalendar.get().ownProfile(row))
                    assertTrue(account in manager.getAccountsByType(App.accountType))
                    repeat(2) { tap ->
                        val previous = recovery
                        tapRetry(previous)
                        recovery = await("the next recovery screen") {
                            onMain {
                                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                                    .filterIsInstance<WebRecoveryActivity>().singleOrNull()?.takeIf { it !== previous }
                            }
                        }
                        assertEquals(WebHome.RecoveryReason.WEBVIEW_MISSING, onMain { recovery.reasonForTesting })
                        assertEquals(before + tap + 1, launches())
                    }
                    finishRecovery(recovery)
                } finally {
                    WebAppActivity.webViewCreationFailsForTesting = false
                }

                // (h) Recovery deleted nothing.
                assertEquals(true, WebHome.choice(context, row))
                assertEquals(profile, WebCalendar.get().ownProfile(row))

                // A sign-out started after recovery opened must win over Retry and a fresh launch.
                WebAppActivity.assetsOverride = context.createPackageContext("android", 0).assets
                launchHomeEntry()
                val pending = awaitRecovery(row, WebHome.RecoveryReason.BUNDLE)
                val beforeRetry = launches()
                assertNull(DeviceSignOut.readMarker(context))
                try {
                    assertTrue(DeviceSignOut.writeMarker(context, DeviceSignOut.Marker(row, profile.name, profile.generation)))
                    WebAppActivity.assetsOverride = instrumentation.context.assets
                    assertTrue(onMain { WebHome.canOpen(pending, row) })
                    assertFalse(onMain { WebHome.openSelected(pending, row) })
                    tapRetry(pending)
                    finishSignOutReview(account)
                    WebAppActivity.assetsOverride = context.createPackageContext("android", 0).assets
                    launchHomeEntry()
                    finishSignOutReview(account)
                    assertEquals(beforeRetry, launches())
                    assertEquals(row, DeviceSignOut.readMarker(context)?.row)
                    assertEquals(true, WebHome.choice(context, row))
                } finally {
                    DeviceSignOut.deleteMarker(context, row)
                }

                // (e) A choice turned off in an earlier version meets the same screen, never the old overview.
                // Try again changes nothing while the bundle is missing, sign-out asks and returns here, and
                // one tap gets back in once the device can open the app.
                WebAppActivity.assetsOverride = context.createPackageContext("android", 0).assets
                assertTrue(onMain { WebHome.setChoice(context, row, enabled = false) })
                assertEquals(WebHome.RecoveryReason.BUNDLE, onMain { WebHome.deviceFailure(context, row) })
                assertNull(onMain { WebHome.recoveryReason(context, row) })
                launchHomeEntry()
                var stuck = awaitRecovery(row, WebHome.RecoveryReason.BUNDLE)
                tapRetry(stuck)
                assertFalse(onMain { stuck.isFinishing })
                onMain { assertTrue(stuck.findViewById<View>(R.id.web_recovery_sign_out).performClick()) }
                awaitSignOutReview(account)
                onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                stuck = awaitRecovery(row, WebHome.RecoveryReason.BUNDLE)
                assertNull(DeviceSignOut.readMarker(context))
                assertEquals(false, WebHome.choice(context, row))
                assertEquals(profile, WebCalendar.get().ownProfile(row))
                WebAppActivity.assetsOverride = instrumentation.context.assets
                tapRetry(stuck)
                awaitHome().let { home -> onMain { home.finish() } }
                instrumentation.waitForIdleSync()
                assertEquals(true, WebHome.choice(context, row))
                assertEquals(profile, WebCalendar.get().ownProfile(row))
            }
        } finally {
            WebAppActivity.assetsOverride = instrumentation.context.assets
            instrumentation.removeMonitor(homeLaunches)
        }
    }

    private fun failRunningHome(home: WebAppActivity, reason: WebHome.RecoveryReason) {
        val view = checkNotNull(home.webViewForTesting)
        when (reason) {
            WebHome.RecoveryReason.RENDERER_CRASHED -> {
                @Suppress("DEPRECATION")
                val detail = object : RenderProcessGoneDetail() {
                    override fun didCrash() = true
                    override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
                }
                assertTrue(view.webViewClient.onRenderProcessGone(view, detail))
            }
            WebHome.RecoveryReason.START_FAILED -> {
                val start = object : WebResourceRequest {
                    override fun getUrl(): Uri = Uri.parse("$ORIGIN/login/")
                    override fun isForMainFrame() = true
                    override fun isRedirect() = false
                    override fun hasGesture() = false
                    override fun getMethod() = "GET"
                    override fun getRequestHeaders(): Map<String, String> = emptyMap()
                }
                view.webViewClient.onReceivedHttpError(view, start,
                    WebResourceResponse("text/plain", "utf-8", 500, "Error", emptyMap(), null))
            }
            else -> error("not a runtime failure: $reason")
        }
    }

    private fun awaitRecovery(row: ExactAccountIdentity, reason: WebHome.RecoveryReason): WebRecoveryActivity =
        await("the recovery screen for $reason") {
            onMain {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<WebRecoveryActivity>().singleOrNull()
                    ?.takeIf { it.reasonForTesting == reason && it.intent.getStringExtra("creationId") == row.creationId }
            }
        }

    private fun finishRecovery(recovery: WebRecoveryActivity) {
        onMain { recovery.finish() }
        instrumentation.waitForIdleSync()
    }

    @Test
    fun signedOutOfflineWebHomeOpensExactNativeOverviewBeforeSettingsMessages() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("home-offline")
        val row = identity(account)
        val replies = CopyOnWriteArrayList<String>()
        WebSettingsChannel.replyObserverForTesting = { replies.add(it) }
        withHomeFixture {
            assertTrue(onMain { WebHome.setChoice(context, row, enabled = true) })
            launchWebHome(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                assertStored(scenario, null)
                // A failed navigation still has a working page behind it. Only the next Back
                // should offer account actions from the initial sign-in page.
                scenario.onActivity { checkNotNull(it.webViewForTesting).loadUrl("$ORIGIN/never-bundled/") }
                awaitPage(scenario, NOT_FOUND_TITLE)
                UiDevice.getInstance(instrumentation).pressBack()
                awaitPage(scenario, START_TITLE)
                scenario.onActivity { checkNotNull(it.webViewForTesting).setNetworkAvailable(false) }
                await("the signed-out page to observe that it is offline") {
                    true.takeIf { evaluateOrNull(scenario, "navigator.onLine") == false }
                }
                assertEquals(true, evaluateOrNull(scenario, "window.unfinishedInput = true"))
                UiDevice.getInstance(instrumentation).pressBack()
                val options = awaitRecovery(row, WebHome.RecoveryReason.SIGN_IN)
                onMain {
                    assertEquals(row.name, options.findViewById<android.widget.TextView>(R.id.web_recovery_message).text.toString())
                    assertTrue(options.findViewById<View>(R.id.web_recovery_switch).performClick())
                }
                onView(withText(row.name)).inRoot(isDialog()).check(matches(isDisplayed()))
                UiDevice.getInstance(instrumentation).pressBack()
                await("Back dismisses only the account picker") { onMain { true.takeIf { options.hasWindowFocus() } } }
                UiDevice.getInstance(instrumentation).pressBack()
                await("return to sign-in") { true.takeIf { scenario.state == Lifecycle.State.RESUMED } }
                awaitPage(scenario, START_TITLE)
                assertEquals(true, evaluateOrNull(scenario, "window.unfinishedInput"))
                UiDevice.getInstance(instrumentation).pressBack()
                val beforeCancel = awaitRecovery(row, WebHome.RecoveryReason.SIGN_IN)
                onMain { assertTrue(beforeCancel.findViewById<View>(R.id.web_recovery_sign_out).performClick()) }
                awaitSignOutReview(account)
                onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                awaitRecovery(row, WebHome.RecoveryReason.SIGN_IN)
                UiDevice.getInstance(instrumentation).pressBack()
                await("Back after Cancel restores sign-in") { true.takeIf { scenario.state == Lifecycle.State.RESUMED } }
                assertEquals(true, evaluateOrNull(scenario, "window.unfinishedInput"))
                assertNull(DeviceSignOut.readMarker(context))
                UiDevice.getInstance(instrumentation).pressBack()
                val signIn = awaitRecovery(row, WebHome.RecoveryReason.SIGN_IN)
                onMain { assertTrue(signIn.findViewById<View>(R.id.web_recovery_retry).performClick()) }
                await("Sign in returns to the existing form") { true.takeIf { scenario.state == Lifecycle.State.RESUMED } }
                awaitPage(scenario, START_TITLE)
                assertEquals(true, evaluateOrNull(scenario, "window.unfinishedInput"))
                UiDevice.getInstance(instrumentation).pressBack()
                finishRecovery(awaitRecovery(row, WebHome.RecoveryReason.SIGN_IN))
                assertTrue("account actions must work before the document issues a Settings command", replies.isEmpty())
                assertEquals(true, WebHome.choice(context, row))
                assertTrue(WebCalendar.get().enabledProfile(row) != null)
            }
        }
    }

    @Test
    fun startupWithoutAWebViewProviderTreatsWebViewAsUnsupportedAndOffersRecovery() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("no-webview-provider")
        val row = identity(account)
        withHomeFixture {
            WebCalendar.webViewProviderOverride = false
            try {
                // The same start App.onCreate runs; with no provider it must not reach any WebView API.
                onMain { WebCalendar.start(context) }
                assertFalse(WebCalendar.supportsProfiles())
                assertEquals(WebCalendar.Availability.UNSUPPORTED_WEBVIEW, WebCalendar.get().availability(row))
                assertFalse(WebHome.eligible(row))
                assertNotNull(WebHome.capabilityFailure(context, row))
            } finally {
                WebCalendar.webViewProviderOverride = null
                onMain { WebCalendar.start(context) }
            }
            assertEquals(WebCalendar.Availability.AVAILABLE, WebCalendar.get().availability(row))
        }
    }

    @Test
    fun sharedRowStartPageAdoptsTheAccountSessionOnceOverTheSettingsChannel() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val shared = addHostedAccount("adopt-shared")
        val legacy = addHostedAccount("adopt-legacy")
        for (account in listOf(shared, legacy)) {
            AccountSettings(context, account).etebaseSession = "fixture-session-${account.name}"
            val (key, value) = AccountSettings.webHomeChoiceField(identity(account).creationId, enabled = true)
            check(AccountSettings.writeVerified(manager, account, key, value))
        }
        check(AccountSettings.writeVerified(manager, shared, AccountSettings.KEY_SESSION_SHARED,
            io.silentsuite.sync.ui.setup.SharedSessionRows.MARKER))
        withHomeFixture {
            launch(shared).use { scenario ->
                awaitPage(scenario, START_TITLE)
                // The empty start page asks as the login page does; the row's own session comes back once.
                val first = await("the shared session") {
                    settingsCommand(scenario, "adoptSession").optJSONObject("result")
                }
                assertEquals("fixture-session-${shared.name}", first.getString("session"))
                assertEquals("unavailable", settingsCommand(scenario, "adoptSession").getString("error"))
                loadSettings(scenario)
                evaluate(scenario, "history.replaceState(null, '', '/settings/account/'); true")
                assertFalse(settingsCommand(scenario, "readAccountSettings").getJSONObject("result").getBoolean("canSignInAgain"))
                assertEquals("unavailable", settingsCommand(scenario, "openSignInAgain").getString("error"))
                scenario.onActivity { assertNull(it.signInAgain.dialog) }
            }
            // A row with its own web session never hands the native one to the page.
            check(AccountSettings.writeVerified(manager, legacy, AccountSettings.KEY_USERNAME, "native-only-user"))
            launch(legacy).use { scenario ->
                awaitPage(scenario, START_TITLE)
                assertEquals("unavailable", settingsCommand(scenario, "adoptSession").getString("error"))
                loadSettings(scenario)
                assertEquals("unavailable", settingsCommand(scenario, "openSignInAgain").getString("error"))
                evaluate(scenario, "history.replaceState(null, '', '/settings/account/'); true")
                val snapshot = settingsCommand(scenario, "readAccountSettings").getJSONObject("result")
                assertTrue(snapshot.getBoolean("canSignInAgain"))
                assertFalse(snapshot.toString().contains("native-only-user"))
                assertFalse(snapshot.toString().contains("fixture-session"))
                assertEquals("invalid", settingsCommand(scenario, "openSignInAgain",
                    """{"account":"other"}""").getString("error"))
                val opened = settingsCommand(scenario, "openSignInAgain")
                assertTrue(opened.getBoolean("ok"))
                assertTrue(opened.isNull("result"))
                scenario.onActivity { activity ->
                    val form = checkNotNull(activity.signInAgain.dialog)
                    assertTrue(form.isShowing)
                    assertEquals("native-only-user", form.findViewById<android.widget.EditText>(R.id.relogin_username)?.text.toString())
                    assertFalse(io.silentsuite.sync.ui.setup.SignInAgain.available(activity, identity(legacy).copy(creationId = "stale")))
                }
                evaluate(scenario, "history.replaceState(null, '', '/calendar/'); true")
                await("leaving Account closes the native prompt") {
                    var closed = false
                    scenario.onActivity { closed = it.signInAgain.dialog == null }
                    true.takeIf { closed }
                }
            }

            // Simulate the authenticated shell after its own remembered session restores.
            val upgrade = addHostedAccount("upgrade-restored")
            val row = identity(upgrade)
            val intent = WebAppActivity.newIntent(context, upgrade, row.creationId)
                .putExtra(WebAppActivity.EXTRA_UPGRADE, true)
            ActivityScenario.launch<WebAppActivity>(intent).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                assertTrue(settingsCommand(scenario, "readPresentation").getBoolean("ok"))
                assertNull(WebHome.choice(context, row))
                assertTrue(settingsCommand(scenario, "readPresentation", """{"restored":true}""").getBoolean("ok"))
                val device = UiDevice.getInstance(instrumentation)
                val next = context.getString(R.string.overview_upgrade_next)
                requireNotNull(device.wait(Until.findObject(By.text(java.util.regex.Pattern.compile(
                    java.util.regex.Pattern.quote(next), java.util.regex.Pattern.CASE_INSENSITIVE))), 5_000)).click()
                assertTrue(device.wait(Until.hasObject(By.text(context.getString(R.string.overview_upgrade_sync_title))), 5_000))
                device.pressBack()
                assertEquals(true, WebHome.choice(context, row))
                assertFalse(onMain { WebHome.canUpgrade(context, row) })
            }
            // A fresh copy of the system's original Recents intent lacks EXTRA_HOME.
            val original = WebAppActivity.newIntent(context, upgrade, row.creationId)
                .putExtra(WebAppActivity.EXTRA_UPGRADE, true)
            ActivityScenario.launch<WebAppActivity>(original).use { scenario ->
                awaitPage(scenario, START_TITLE)
                scenario.onActivity { assertTrue(it.isHome) }
            }
        }
    }

    @Test
    fun settingsChannelConfirmsHomeChoiceInBothDirectionsAndReportsBoundCapabilities() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("home-settings")
        val row = identity(account)
        val sibling = addHostedAccount("home-settings-sibling")
        val profile = checkNotNull(WebCalendar.get().ownProfile(row))
        withHomeFixture {
            fun snapshot(scenario: ActivityScenario<WebAppActivity>, useHome: Boolean) {
                val result = settingsCommand(scenario, "readAccountSettings").getJSONObject("result")
                assertEquals(useHome, result.getBoolean("useWebHome"))
                assertFalse(result.getBoolean("connectedCalendarsEnabled"))
                for (field in listOf("activeConsent", "matchesBoundAccount", "canRemoveAccount")) {
                    assertTrue(field, result.getBoolean(field))
                }
            }
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                store(scenario, "retained-after-home-disabled")
                loadSettings(scenario)
                fun pressDialog(button: Int) = onView(withText(button)).inRoot(isDialog()).perform(click())

                val presentation = settingsCommand(scenario, "readPresentation").getJSONObject("result")
                assertFalse(presentation.has("offlineBinding"))
                assertFalse(presentation.has("connectedCalendarsEnabled"))
                snapshot(scenario, useHome = false)
                assertEquals("unavailable", settingsCommand(scenario, "enableMasterSync").getString("error"))
                assertEquals("unavailable", settingsCommand(scenario, "readTransfers", """{"offset":0}""").getString("error"))
                val back = postSettings(scenario, "openAccountPicker")
                fun checkRow(name: String, current: Boolean) {
                    onView(withText(name)).inRoot(isDialog()).check { view, missing ->
                        if (missing != null) throw missing
                        val choice = view as CheckedTextView
                        assertEquals(current, choice.isChecked)
                        val color = if (current) R.color.semantic_action_text else R.color.semantic_on_surface
                        assertEquals(ContextCompat.getColor(choice.context, color), choice.currentTextColor)
                    }
                }
                checkRow(account.name, true)
                checkRow(sibling.name, false)
                UiDevice.getInstance(instrumentation).pressBack()
                val cancelled = awaitSettingsReply(scenario, back)
                assertEquals("cancelled", cancelled.getString("error"))
                assertFalse(cancelled.toString().contains(sibling.name))
                scenario.onActivity { assertTrue(it.matchesBoundRow(row)) }

                val same = postSettings(scenario, "openAccountPicker")
                onView(withText(account.name)).inRoot(isDialog()).perform(click())
                assertEquals("cancelled", awaitSettingsReply(scenario, same).getString("error"))

                val picker = postSettings(scenario, "openAccountPicker")
                onView(withText(sibling.name)).inRoot(isDialog()).check(matches(isDisplayed()))
                pressDialog(android.R.string.cancel)
                assertEquals("cancelled", awaitSettingsReply(scenario, picker).getString("error"))
                scenario.onActivity { assertTrue(it.matchesBoundRow(row)) }

                val original = identity(sibling)
                val stale = postSettings(scenario, "openAccountPicker")
                onView(withText(sibling.name)).inRoot(isDialog()).check(matches(isDisplayed()))
                try {
                    assertTrue(AccountSettings.writeVerified(manager, sibling, AccountSettings.KEY_CREATION_ID, "replacement"))
                    onView(withText(sibling.name)).inRoot(isDialog()).perform(click())
                    assertEquals("unavailable", awaitSettingsReply(scenario, stale).getString("error"))
                    scenario.onActivity { assertTrue(it.matchesBoundRow(row)) }
                } finally {
                    check(AccountSettings.writeVerified(manager, sibling, AccountSettings.KEY_CREATION_ID, original.creationId))
                }
                assertNull(WebHome.choice(context, row))
                assertTrue(onMain { WebHome.setChoice(context, row, true) })
                assertEquals(true, WebHome.choice(context, row))
                snapshot(scenario, useHome = true)

                // The fixture has no completed native sync. A handcrafted ZIP request must not open a picker.
                val transfers = settingsCommand(scenario, "readTransfers", """{"offset":0}""").getJSONObject("result")
                assertEquals(0, transfers.getJSONArray("ready").length())
                assertEquals(0, transfers.getJSONArray("collections").length())
                assertEquals("failed", settingsCommand(scenario, "exportData", """{"type":"zip"}""").getString("error"))
                // Leaving the app closes the question. The page still gets its answer and is usable again.
                val left = postSettings(scenario, "openAccountPicker")
                onView(withText(android.R.string.cancel)).inRoot(isDialog()).check(matches(isDisplayed()))
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.moveToState(Lifecycle.State.RESUMED)
                assertEquals("cancelled", awaitSettingsReply(scenario, left).getString("error"))
                snapshot(scenario, useHome = true)

                // Older versions could turn this home off. The page then leaves for the way in and keeps its data.
                assertTrue(onMain { WebHome.setChoice(context, row, false) })
                scenario.onActivity { it.leaveForChoice(row) }
                finishRecovery(awaitRecovery(row, WebHome.RecoveryReason.CHOICE))
                assertEquals(false, WebHome.choice(context, row))
                assertNull(WebHome.choice(context, identity(sibling)))
                assertEquals(profile, WebCalendar.get().ownProfile(row))
                await("the web surface to close after switching to Android home") {
                    true.takeIf { scenario.state == Lifecycle.State.DESTROYED }
                }
            }
            launch(account).use { reopened ->
                awaitPage(reopened, START_TITLE)
                assertStored(reopened, "retained-after-home-disabled")
                loadSettings(reopened)
                snapshot(reopened, useHome = false)
                val target = identity(sibling)
                assertTrue(onMain { WebHome.setChoice(context, target, true) })
                val overview = instrumentation.addMonitor(AccountActivity::class.java.name, null, false)
                try {
                    postSettings(reopened, "openAccountPicker")
                    onView(withText(sibling.name)).inRoot(isDialog()).perform(click())
                    val home = await("the selected account’s web home") {
                        onMain {
                            ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                                .filterIsInstance<WebAppActivity>().singleOrNull()?.takeIf { it.matchesBoundRow(target) }
                        }
                    }
                    try {
                        assertEquals(target, ActiveAccountManager.getActiveIdentity(context))
                        assertTrue(home.isHome)
                        assertEquals(0, overview.hits)
                    } finally {
                        onMain { home.finish() }
                        instrumentation.waitForIdleSync()
                    }
                } finally {
                    instrumentation.removeMonitor(overview)
                }
            }
            val local = addAccount(uniqueName("local"), "local-row", "https://etebase.example.invalid/")
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                val entry = instrumentation.addMonitor(HomeActivity::class.java.name, null, false)
                try {
                    postSettings(scenario, "openAccountPicker")
                    onView(withText(local.name)).inRoot(isDialog()).perform(click())
                    finishExactOverview(local)
                    assertEquals(1, entry.hits)
                    assertEquals(identity(local), ActiveAccountManager.getActiveIdentity(context))
                    await("the previous account to close after switching") {
                        true.takeIf { scenario.state == Lifecycle.State.DESTROYED }
                    }
                } finally {
                    instrumentation.removeMonitor(entry)
                }
            }
            assertSyncRepairCapabilities()
        }
    }

    private fun assertSyncRepairCapabilities() {
        val account = addHostedAccount("sync-repairs")
        val row = identity(account)
        val prefs = AppPreferences(context)
        val previousReminder = prefs.hideTaskAppReminder
        val previousProvider = TaskProviderHandling.wantedProviderResolver
        val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
        val previousMaster = ContentResolver.getMasterSyncAutomatically()
        val previousEnable = SystemAppActions.masterSyncEnableOverride
        val authority = CalendarContract.AUTHORITY
        val policyKey = SystemSyncPolicy.KEY
        try {
            prefs.hideTaskAppReminder = false
            TaskProviderHandling.wantedProviderResolver = { null }
            SystemSyncPolicy.permissionGrantedForTesting = { true }
            ContentResolver.setMasterSyncAutomatically(false)
            var enableCalls = 0
            SystemAppActions.masterSyncEnableOverride = { enableCalls++ }
            assertTrue(onMain { WebHome.setChoice(context, row, true) })
            launch(account).use { scenario ->
                fun settings() = settingsCommand(scenario, "readAccountSettings").getJSONObject("result")
                fun repairs() = settings().getJSONObject("repairs")
                fun press(positive: Boolean) = onView(withId(if (positive) android.R.id.button1 else android.R.id.button2))
                    .inRoot(isDialog()).perform(click())
                fun answer(operation: String, positive: Boolean): JSONObject {
                    val id = postSettings(scenario, operation)
                    press(positive)
                    return awaitSettingsReply(scenario, id)
                }

                awaitPage(scenario, START_TITLE)
                assertEquals("unavailable", settingsCommand(scenario, "resetSyncModes").getString("error"))
                loadSettings(scenario)
                for (operation in WebSettingsProtocol.Operation.entries.filter { it.syncRepair }) {
                    assertEquals("invalid", settingsCommand(scenario, operation.name,
                        """{"package":"arbitrary"}""").getString("error"))
                }
                assertEquals("unavailable", settingsCommand(scenario, "resetSyncModes").getString("error"))
                assertTrue(AccountSettings.writeVerified(manager, account, policyKey, "broken"))
                assertTrue(repairs().getBoolean("unreadable"))
                assertEquals("unavailable", settingsCommand(scenario, "setSyncInterval",
                    """{"seconds":1800}""").getString("error"))
                assertEquals("cancelled", answer("resetSyncModes", false).getString("error"))
                assertEquals("broken", manager.getUserData(account, policyKey))

                // An account replaced while the question is open must keep its own choices.
                postSettings(scenario, "resetSyncModes")
                onView(withId(android.R.id.button1)).inRoot(isDialog()).check(matches(isDisplayed()))
                try {
                    assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement"))
                    press(true)
                    assertEquals("broken", manager.getUserData(account, policyKey))
                } finally {
                    check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, row.creationId))
                }
                val syncable = ContentResolver.getIsSyncable(account, authority)
                assertTrue(answer("resetSyncModes", true).getBoolean("ok"))
                assertNull(manager.getUserData(account, policyKey))
                assertFalse(repairs().getBoolean("unreadable"))
                assertEquals(syncable, ContentResolver.getIsSyncable(account, authority))
                assertFalse(ContentResolver.getSyncAutomatically(account, authority))

                ContentResolver.setIsSyncable(account, authority, 1)
                // Reset removes managed modes. Both default adapters receive manual sync while automatic sync is paused.
                val previousDispatch = requestSyncDispatchOverride
                val dispatched = mutableListOf<String>()
                try {
                    requestSyncDispatchOverride = { owner, target, extras ->
                        assertEquals(account, owner)
                        assertTrue(extras.getBoolean(ContentResolver.SYNC_EXTRAS_MANUAL))
                        dispatched.add(target)
                    }
                    assertTrue(settingsCommand(scenario, "syncAll").getBoolean("ok"))
                    assertEquals(listOf(App.addressBooksAuthority, authority), dispatched)
                } finally {
                    requestSyncDispatchOverride = previousDispatch
                }
                assertFalse(repairs().getBoolean("masterPaused"))
                assertEquals("unavailable", settingsCommand(scenario, "enableMasterSync").getString("error"))
                ContentResolver.setSyncAutomatically(account, authority, true)
                assertTrue(repairs().getBoolean("masterPaused"))
                SystemSyncPolicy.permissionGrantedForTesting = { false }
                assertEquals("permissionRequired", settings().getJSONObject("integrations")
                    .getJSONObject("calendar").getString("availability"))
                assertFalse(repairs().getBoolean("masterPaused"))
                scenario.moveToState(Lifecycle.State.STARTED)
                SystemSyncPolicy.permissionGrantedForTesting = { true }
                scenario.moveToState(Lifecycle.State.RESUMED)
                awaitSettings(scenario)
                assertTrue(repairs().getBoolean("masterPaused"))
                val status = settings().getJSONObject("integrations").getJSONObject("calendar").getJSONObject("status")
                assertTrue(status.getString("label").isNotBlank())
                assertTrue(status.has("lastSuccessAt"))
                assertEquals(2, status.length())
                assertEquals("cancelled", answer("enableMasterSync", false).getString("error"))
                assertEquals(0, enableCalls)
                // The stand-in records the call without flipping the global switch. Readback must catch that.
                assertEquals("failed", answer("enableMasterSync", true).getString("error"))
                assertEquals(1, enableCalls)
                assertFalse(ContentResolver.getMasterSyncAutomatically())
                ContentResolver.setSyncAutomatically(account, authority, false)
                ContentResolver.setIsSyncable(account, authority, 0)

                assertEquals("unavailable", settingsCommand(scenario, "openIntegrationPermissions",
                    """{"type":"tasks"}""").getString("error"))
                assertTrue(repairs().getBoolean("taskReminder"))
                val attempts = mutableListOf<Uri?>()
                val missingStore = object : android.app.Instrumentation.ActivityMonitor() {
                    override fun onStartActivity(intent: Intent): android.app.Instrumentation.ActivityResult? {
                        if (intent.action != Intent.ACTION_VIEW) return null
                        attempts.add(intent.data)
                        throw android.content.ActivityNotFoundException()
                    }
                }
                instrumentation.addMonitor(missingStore)
                try {
                    assertEquals("failed", settingsCommand(scenario, "installTasksOrg").getString("error"))
                    assertEquals("failed", settingsCommand(scenario, "installOpenTasks").getString("error"))
                    assertEquals(listOf(SystemAppActions.tasksOrgPackage, SystemAppActions.openTasksPackage),
                        attempts.map { uri -> uri?.getQueryParameter("id") ?: uri?.lastPathSegment })
                } finally {
                    instrumentation.removeMonitor(missingStore)
                }
                assertTrue(answer("hideTaskReminder", true).getBoolean("ok"))
                assertFalse(prefs.hideTaskAppReminder)
                scenario.recreate()
                awaitPage(scenario, SETTINGS_TITLE)
                awaitSettings(scenario)
                assertFalse(repairs().getBoolean("taskReminder"))
                assertEquals("unavailable", settings().getJSONObject("integrations").getJSONObject("tasks").getString("availability"))

                // A permission grant can return directly to the web screen, with no sync settings event.
                val policy = SystemSyncPolicy(context)
                val calendar = SystemSyncPolicy.Type.CALENDAR
                pauseHomeType(account, calendar)
                await("Calendar to finish pausing") {
                    policy.reconcile(account, row.creationId, calendar).takeIf { it == SystemSyncPolicy.Result.APPLIED }
                }
                SystemSyncPolicy.permissionGrantedForTesting = { false }
                assertEquals(SystemSyncPolicy.Result.WAITING,
                    policy.setMode(account, row.creationId, calendar, SystemSyncPolicy.Mode.ANDROID_ONLY))
                fun availability() = settings().getJSONObject("integrations").getJSONObject("calendar").getString("availability")
                assertEquals("waiting", availability())
                scenario.moveToState(Lifecycle.State.STARTED)
                assertEquals(0, ContentResolver.getIsSyncable(account, authority))
                SystemSyncPolicy.permissionGrantedForTesting = { true }
                scenario.moveToState(Lifecycle.State.RESUMED)
                awaitSettings(scenario)
                await("Calendar to become ready after the grant") { availability().takeIf { it == "ready" } }
                assertEquals(1, ContentResolver.getIsSyncable(account, authority))
            }
            launch(account).use { fresh ->
                awaitPage(fresh, START_TITLE)
                loadSettings(fresh)
                val id = postSettings(fresh, "hideTaskReminder")
                onView(withId(R.id.task_reminder_dont_show_again)).inRoot(isDialog()).perform(click())
                onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                assertTrue(awaitSettingsReply(fresh, id).getBoolean("ok"))
                assertTrue(prefs.hideTaskAppReminder)
            }
        } finally {
            SystemAppActions.masterSyncEnableOverride = previousEnable
            SystemSyncPolicy.permissionGrantedForTesting = previousPermission
            TaskProviderHandling.wantedProviderResolver = previousProvider
            prefs.hideTaskAppReminder = previousReminder
            ContentResolver.setSyncAutomatically(account, authority, false)
            ContentResolver.setIsSyncable(account, authority, 0)
            ContentResolver.setMasterSyncAutomatically(previousMaster)
        }
    }

    private class ExportRegistry : ActivityResultRegistry() {
        var importMime: String? = null
        private var code: Int? = null
        var launches = 0

        override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I,
                                     options: ActivityOptionsCompat?) {
            if (contract is ActivityResultContracts.GetContent) {
                importMime = input as String
                code = requestCode
                return
            }
            assertEquals(Intent.ACTION_CREATE_DOCUMENT, (input as Intent).action)
            code = requestCode
            launches++
        }

        fun answer(result: Int, uri: Uri) {
            assertTrue(dispatchResult(checkNotNull(code), result, Intent().setData(uri)))
        }
    }

    @Test
    fun syncReportOffersStayBoundToTheDisplayedFailureAndClearingRevokesThePreview() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        withHomeFixture {
            val account = addHostedAccount("channel-sync-report")
            val row = identity(account)
            assertTrue(onMain { WebHome.setChoice(context, row, true) })
            val store = SyncStatusStore(context)
            val owner = store.identity(account, row.creationId)
            val service = SyncStatusStore.Service.CALENDAR
            try {
                val now = System.currentTimeMillis()
                assertTrue(store.beginAttempt(account, service, "private-attempt", now, null))
                assertTrue(store.recordFailure(account, service, "private-attempt", SyncStatusStore.FailureCategory.NETWORK, now))
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    loadSettings(scenario)
                    evaluate(scenario, "location.hash = 'system-sync'; true")
                    fun offer(recent: Boolean): String {
                        val item = settingsCommand(scenario, "readAccountSettings").getJSONObject("result")
                            .getJSONObject("repairs").getJSONArray("failures").getJSONObject(0)
                        assertEquals(setOf("service", "recent", "ticket"), item.keys().asSequence().toSet())
                        assertEquals("calendar", item.getString("service"))
                        assertEquals(recent, item.getBoolean("recent"))
                        val ref = checkNotNull(store.reportFailure(owner, service, store.status(owner, service)))
                        return item.getString("ticket").also { assertNotEquals(ref.event.toString(), it) }
                    }
                    fun read(ticket: String, preview: String = "", offset: Int = 0) =
                        settingsCommand(scenario, "readReportPreview",
                            """{"scope":"report","failure":"$ticket","preview":"$preview","offset":$offset}""")
                    val current = offer(false)
                    val recovered = System.currentTimeMillis()
                    assertTrue(store.beginAttempt(account, service, "recovery-attempt", recovered, null))
                    assertTrue(store.recordSuccess(account, service, "recovery-attempt", recovered))
                    assertEquals("stale", read(current).getString("error"))
                    val recent = offer(true)
                    assertNotEquals(current, recent)
                    evaluate(scenario, "location.hash = 'help'; true")
                    assertEquals("unavailable", read(recent).getString("error"))
                    evaluate(scenario, "location.hash = 'system-sync'; true")
                    val selected = offer(true)
                    val first = read(selected).getJSONObject("result")
                    val preview = first.getString("preview")
                    val history = StringBuilder()
                    var part = first
                    var offset = 0
                    while (true) {
                        val text = part.getString("text")
                        if (part.optBoolean("history")) history.append(text)
                        if (!part.getBoolean("more")) break
                        offset += text.length
                        part = read(selected, preview, offset).getJSONObject("result")
                    }
                    val json = JSONObject(history.toString())
                    assertEquals("network", json.getJSONObject("failure").getString("reason"))
                    assertEquals("recovered", json.getJSONArray("history").getJSONObject(1).getString("kind"))
                    for (privateValue in listOf(account.name, row.creationId, owner.storageKey, "private-attempt", "recovery-attempt"))
                        assertFalse(history.contains(privateValue))
                    val args = JSONObject().put("action", "send").put("preview", preview).put("includeSync", true)
                        .put("kind", "problem").put("summary", "Example").put("description", "").put("email", "").put("include", false)
                    val review = postSettings(scenario, "useReport", args.toString())
                    onView(withId(android.R.id.message)).inRoot(isDialog()).check { view, missing ->
                        if (missing != null) throw missing
                        assertTrue((view as android.widget.TextView).text.contains(history.toString()))
                    }
                    onView(withId(android.R.id.button2)).inRoot(isDialog()).perform(click())
                    assertEquals("cancelled", awaitSettingsReply(scenario, review).getString("error"))
                    val clear = postSettings(scenario, "useReport", """{"action":"clear","preview":"$preview"}""")
                    onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                    assertEquals("cleared", awaitSettingsReply(scenario, clear).getJSONObject("result").getString("status"))
                    args.put("action", "copy")
                    assertEquals("expired", settingsCommand(scenario, "useReport", args.toString())
                        .getJSONObject("result").getString("status"))
                    assertNull(store.reportFailure(owner, service, store.status(owner, service)))
                }
            } finally {
                store.clear(account)
            }
        }
    }

    @Test
    fun reportConfirmationCancelsOnPauseAndOnlyTheSameOwnerCanRestoreADraft() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        withHomeFixture {
            val account = addHostedAccount("channel-draft")
            assertTrue(onMain { WebHome.setChoice(context, identity(account), true) })
            launchWebHome(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                evaluate(scenario, "location.hash = 'help'; true")
                val draft = JSONObject().put("owner", "first").put("text", "local draft")
                assertTrue(settingsCommand(scenario, "saveReportDraft", draft.toString()).getBoolean("ok"))
                val preview = settingsCommand(scenario, "readReportPreview",
                    """{"scope":"report","preview":"","offset":0}""").getJSONObject("result")
                val args = JSONObject().put("preview", preview.getString("preview")).put("action", "send")
                    .put("kind", "problem").put("summary", "Example").put("description", "😀".repeat(4000))
                    .put("email", "").put("include", false)
                val raw = settingsMessage(UUID.randomUUID().toString(), "useReport", args.toString())
                assertTrue(raw.toByteArray().size > 4096)
                assertNotNull(WebSettingsProtocol.decode(raw)?.second)
                args.put("summary", "x".repeat(121))
                val invalid = settingsCommand(scenario, "useReport", args.toString()).getJSONObject("result")
                assertEquals("SUMMARY", invalid.getString("field"))
                assertEquals("tooLong", invalid.getString("status"))
                args.put("summary", "Example").put("description", "Review before sending")
                fun confirm(): String {
                    val id = postSettings(scenario, "useReport", args.toString())
                    onView(withText(R.string.report_problem_send)).inRoot(isDialog()).check(matches(isDisplayed()))
                    return id
                }
                val cancelled = confirm()
                onView(withId(android.R.id.button2)).inRoot(isDialog()).perform(click())
                assertEquals("cancelled", awaitSettingsReply(scenario, cancelled).getString("error"))
                val paused = confirm()
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.moveToState(Lifecycle.State.RESUMED)
                assertEquals("cancelled", awaitSettingsReply(scenario, paused).getString("error"))
                scenario.recreate()
                awaitPage(scenario, SETTINGS_TITLE)
                awaitSettings(scenario)
                fun restore(owner: String) = settingsCommand(scenario, "readReportDraft",
                    """{"owner":"$owner","offset":0}""")
                val restored = restore("first").getJSONObject("result")
                assertEquals("local draft", restored.getString("text"))
                assertFalse(restored.getBoolean("locked"))
                assertTrue(restore("second").isNull("result"))
                assertTrue(restore("first").isNull("result"))

                // Only the confirmed tap posts, once. An answer that never came is not sent again.
                val sent = CopyOnWriteArrayList<String>()
                WebReports.transportForTesting = {
                    sent += it.toString(Charsets.UTF_8)
                    ProblemReportTransport.Result.UNCONFIRMED
                }
                try {
                    assertTrue(settingsCommand(scenario, "saveReportDraft", draft.toString()).getBoolean("ok"))
                    args.put("preview", settingsCommand(scenario, "readReportPreview",
                        """{"scope":"report","preview":"","offset":0}""").getJSONObject("result").getString("preview"))
                    val confirmed = confirm()
                    assertTrue(sent.isEmpty())
                    onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                    assertEquals("unconfirmed", awaitSettingsReply(scenario, confirmed)
                        .getJSONObject("result").getString("status"))
                    assertEquals("unconfirmed", settingsCommand(scenario, "useReport", args.toString())
                        .getJSONObject("result").getString("status"))
                    assertTrue(restore("first").getJSONObject("result").getBoolean("locked"))
                    assertEquals("Review before sending", JSONObject(sent.single()).getString("description"))
                } finally {
                    WebReports.transportForTesting = null
                }
            }
        }
    }

    @Test
    fun settingsReportsSeparateHelpFromSchedulingAndRejectStaleSnapshots() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        withHomeFixture {
            val account = addHostedAccount("channel-report")
            assertTrue(onMain { WebHome.setChoice(context, identity(account), true) })
            launchWebHome(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                fun read(scope: String) = settingsCommand(scenario, "readReportPreview",
                    """{"scope":"$scope","preview":"","offset":0}""")
                assertEquals("unavailable", read("report").getString("error"))
                evaluate(scenario, "location.hash = 'help'; true")
                assertEquals("unavailable", read("debug").getString("error"))
                val report = read("report").getJSONObject("result")
                assertTrue(JSONObject(report.getString("text")).has("app_version"))
                assertFalse(report.getString("text").contains(account.name))
                evaluate(scenario, "location.hash = 'diagnostics'; true")
                val scheduling = read("scheduling").getJSONObject("result")
                assertTrue(scheduling.getString("text").startsWith("--- BEGIN SCHEDULING DIAGNOSTICS"))
                fun copy(id: String) = settingsCommand(scenario, "useDebugInfo", """{"preview":"$id","action":"copy"}""")
                assertEquals("stale", copy(report.getString("preview")).getString("error"))
                assertEquals("failed", copy(scheduling.getString("preview")).getString("error"))
            }
        }
    }

    @Test
    fun settingsChannelRestrictsTransfersToSyncedDataAndConsumesPickerResultsOnce() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        withHomeFixture { syncedTransferCapabilities() }
        checkSyncSummary()
    }

    /** Pending counts and terminal results belong to the Sync page only and carry no private names. */
    private fun checkSyncSummary() {
        val account = addHostedAccount("summary")
        val row = identity(account)
        val store = PendingNotesStore.forIdentity(context, row.type, row.name, row.creationId)
        val note = "private-note-fixture"
        val info = AccountInfo().apply {
            notesEnabled = true
            notes = AccountInfo.ServiceInfo().apply {
                pending = true
                status = SyncStatusStore.Status(lastSuccessAt = 100L, lastFailureAt = 200L,
                    lastFailureCategory = SyncStatusStore.FailureCategory.NETWORK,
                    lastTerminalAt = 100L, lastTerminalResult = SyncStatusStore.TerminalResult.SUCCESS)
            }
        }
        try {
            assertTrue(store.saveLocal(note, "private-notebook", "r1", byteArrayOf(1), isCreate = false)
                is PendingNotesStore.SaveOutcome.Saved)
            assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_NOTES_ENABLED, "true"))
            assertTrue(onMain { WebHome.setChoice(context, row, true) })
            withHomeFixture(load = { info }) {
                launchWebHome(account).use { scenario ->
                    awaitPage(scenario, START_TITLE)
                    loadSettings(scenario)
                    fun repairs() = settingsCommand(scenario, "readAccountSettings").getJSONObject("result")
                        .getJSONObject("repairs")
                    evaluate(scenario, "location.hash = 'system-sync'; true")
                    val summary = await("Notes queue in Sync settings") {
                        repairs().takeIf { it.optJSONObject("notesStatus")?.optString("label") == "QUEUED" }
                    }
                    assertEquals(1, summary.getInt("pendingNotes"))
                    val status = summary.getJSONObject("notesStatus")
                    assertEquals(100L, status.getLong("lastSuccessAt"))
                    val issue = status.getJSONObject("lastIssue")
                    assertEquals(200L, issue.getLong("at"))
                    assertTrue(issue.getBoolean("recovered"))
                    assertEquals("NETWORK", issue.getString("reason"))
                    for (privateValue in listOf(note, "private-notebook", row.creationId, account.name))
                        assertFalse(summary.toString().contains(privateValue))
                    evaluate(scenario, "location.hash = 'help'; true")
                    val help = repairs()
                    assertFalse(help.has("pendingNotes"))
                    assertFalse(help.has("notesStatus"))
                    checkSetupIssue(scenario, account, row)
                }
            }
        } finally {
            store.discard(note)
        }
    }

    private fun checkSetupIssue(scenario: ActivityScenario<WebAppActivity>, account: Account, row: ExactAccountIdentity) {
        val store = SyncStatusStore(context)
        val owner = store.identity(account, row.creationId)
        val service = SyncStatusStore.Service.CALENDAR
        try {
            // A setup failure leads to Sync settings, or to one sync over a form that stays open.
            val type = SystemSyncPolicy.Type.CALENDAR
            assertEquals(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy(context)
                .setMode(account, row.creationId, type, SystemSyncPolicy.Mode.BOTH))
            val at = System.currentTimeMillis()
            assertTrue(store.beginAttempt(account, service, "setup-review", at, null))
            assertTrue(store.recordFailure(account, service, "setup-review", SyncStatusStore.FailureCategory.SETUP_REQUIRED, at))
            val displayed = store.status(owner, service)
            val empty = AccountInfo().apply {
                caldav = AccountInfo.ServiceInfo().apply { infos = emptyList(); status = displayed }
                carddav = homeService(CollectionInfo.Type.ADDRESS_BOOK)
                taskdav = homeService(CollectionInfo.Type.TASKS)
            }
            withHomeFixture(load = { empty }) {
                lateinit var host: WebAppActivity
                scenario.onActivity {
                    host = it
                    ViewModelProvider(it)[AccountInfoViewModel::class.java].loadAccount()
                }
                await("empty calendar review") {
                    onMain { ViewModelProvider(host)[AccountInfoViewModel::class.java].value?.takeIf { it === empty } }
                }
                val before = url(scenario)
                // The page declines to leave its form, so the same document offers one sync instead.
                val setupButton = awaitHomeButton(scenario, R.string.dashboard_status_setup_needed)
                onMain { assertTrue(setupButton.performClick()) }
                awaitStatusPrompt(scenario)
                onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                assertEquals(before, url(scenario))
            }
        } finally {
            store.clear(account)
        }
    }

    private fun syncedTransferCapabilities() {
        val account = addHostedAccount("channel-transfer")
        val row = identity(account)
        assertTrue(onMain { WebHome.setChoice(context, row, true) })
        launchWebHome(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            loadSettings(scenario)
            fun status() = settingsCommand(scenario, "readGuideStatus", """{"type":"calendar"}""")
            assertEquals("unavailable", status().getString("error"))
            evaluate(scenario, "history.replaceState(null, '', '/settings/android/#transfers'); true")
            assertEquals("idle", status().getJSONObject("result").getString("state"))
            evaluate(scenario, "location.hash = 'system-sync'; true")
            assertEquals("unavailable", status().getString("error"))
            evaluate(scenario, "location.hash = 'transfers'; true")
            assertEquals("idle", status().getJSONObject("result").getString("state"))
            assertEquals("invalid", settingsCommand(scenario, "readGuideStatus", """{"type":"tasks"}""").getString("error"))
        }
        val profile = checkNotNull(WebCalendar.get().ownProfile(row)).name
        val fake = FakeEtebaseServer(HOSTED_SERVER).apply { signupToken = "a".repeat(40) }
        val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val server = com.etebase.client.Account.signup(
            client, User("transfer", "transfer@example.invalid"), "stand-in-server-only")
        val collections = server.collectionManager
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        fun seed(type: String, marker: String, vararg contents: String, synced: Boolean = true): String {
            val collection = collections.create(type, ItemMetadata().apply { name = "Fixture" }, marker)
            collections.upload(collection)
            val items = collections.getItemManager(collection)
            synchronized(cache) {
                cache.collectionSet(collections, collection)
                for (content in contents) {
                    cache.itemSet(items, collection.uid, items.create(ItemMetadata().apply { mtime = 2000L }, content))
                }
                if (synced) cache.collectionSaveStoken(collection.uid, "synced")
            }
            return collection.uid
        }

        val registry = ExportRegistry()
        val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
        val previousProvider = TaskProviderHandling.wantedProviderResolver
        val previousInterceptor = HttpClient.testInterceptor
        val provider = TaskProvider.TASK_PROVIDERS.first()
        val authorities = listOf(CalendarContract.AUTHORITY, App.addressBooksAuthority, provider.authority)
        val status = SyncStatusStore(context)
        val directory = File(context.cacheDir, "debug-info").apply { mkdirs() }
        val destination = File.createTempFile("transfer", ".tmp", directory)
        val untouched = File.createTempFile("untouched", ".tmp", directory)
        try {
            WebAppActivity.resultRegistryForTesting = registry
            HttpClient.testInterceptor = okhttp3.Interceptor { chain ->
                val request = chain.request()
                if (request.url.encodedPath == "/api/v1/hosted-plan/") {
                    okhttp3.Response.Builder().request(request).protocol(okhttp3.Protocol.HTTP_1_1)
                        .code(200).message("OK").body("""{"plan":"premium"}""".toResponseBody()).build()
                } else fake.intercept(chain)
            }
            AccountSettings(context, account).apply {
                username("transfer")
                etebaseSession = server.save(null)
            }
            val birthday = BirthdayCalendar.BirthdayEvent(BirthdayCalendar.eventUid("book", "person"), "Alice", 1, 2)
            val birthdays = seed(Constants.ETEBASE_TYPE_CALENDAR,
                """{"type":"silentsuite.birthdays","v":1,"state":"active"}""", BirthdayCalendar.eventIcs(birthday),
                "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:unrelated\r\nEND:VEVENT\r\nEND:VCALENDAR")
            val book = seed(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "",
                "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Fixture Contact\r\nEND:VCARD")
            val tasks = seed(Constants.ETEBASE_TYPE_TASKS, "",
                "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:fixture-task\r\nEND:VTODO\r\nEND:VCALENDAR")
            TaskProviderHandling.wantedProviderResolver = { provider }
            authorities.forEach { ContentResolver.setIsSyncable(account, it, 1) }
            assertTrue(status.recordSuccess(account, SyncStatusStore.Service.CALENDAR))
            assertTrue(status.recordSuccess(account, SyncStatusStore.Service.TASKS))
            val now = System.currentTimeMillis()
            val owner = status.identity(account, row.creationId)
            val child = status.childIdentity(account, "fixture-child")
            assertTrue(status.beginAttempt(account, SyncStatusStore.Service.CONTACTS, "transfer", now, null))
            assertTrue(status.attachContactsChildren(owner, "transfer", setOf(child), now) is SyncStatusStore.ContactsStart.Started)
            status.recordContactsChild(owner, "transfer", child, SyncStatusStore.ChildResult.SUCCESS)

            fun listing() = WebTransfers(context, row, profile)
            SystemSyncPolicy.permissionGrantedForTesting = { false }
            assertEquals(0, listing().page(0).getJSONArray("ready").length())
            SystemSyncPolicy.permissionGrantedForTesting = { true }
            TaskProviderHandling.wantedProviderResolver = { null }
            val partial = listing()
            assertEquals(2, partial.page(0).getJSONArray("ready").length())
            assertTrue(runCatching { partial.exportIntent("zip", null) }.isFailure)
            TaskProviderHandling.wantedProviderResolver = { provider }

            val identity = CollectionLifecycleIdentity.existing(account, row.creationId, tasks, Constants.ETEBASE_TYPE_TASKS)
            val beforeDowngrade = WebTransfers.importGuard(context, identity, profile)
            assertTrue(beforeDowngrade())
            fake.setAccessLevel(tasks, 0L)
            val readOnly = collections.fetch(tasks)
            synchronized(cache) { cache.collectionSet(collections, readOnly) }
            assertFalse(beforeDowngrade())
            assertTrue(runCatching { WebTransfers.importGuard(context, identity, profile) }.isFailure)

            val uri = transferUri(destination)
            val transfers = listing()
            assertTrue(transfers.export("contacts", book, uri))
            val vcf = destination.readText()
            assertTrue(vcf.startsWith("BEGIN:VCARD") && vcf.contains("FN:Fixture Contact"))
            assertTrue(transfers.export("zip", null, uri))
            ZipFile(destination).use { zip ->
                assertEquals(listOf("calendar.ics", "contacts.vcf", "tasks.ics"),
                    zip.entries().asSequence().map { it.name }.sorted().toList())
                fun entry(name: String) = zip.getInputStream(zip.getEntry(name)).bufferedReader().use { it.readText() }
                assertBirthdayExport(entry("calendar.ics"), birthday.uid)
                assertTrue(entry("tasks.ics").contains("UID:fixture-task"))
                assertTrue(entry("contacts.vcf").contains("FN:Fixture Contact"))
            }
            destination.writeText("before")
            untouched.writeText("before")
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                evaluate(scenario, "history.replaceState(null, '', '/settings/experimental/'); true")
                awaitSettings(scenario)
                fun read() = settingsCommand(scenario, "readTransfers", """{"offset":0}""")
                assertEquals("unavailable", read().getString("error"))
                evaluate(scenario, "history.replaceState(null, '', '/settings/android/'); true")
                assertEquals(3, read().getJSONObject("result").getJSONArray("ready").length())
                fun review(type: String, uid: String) = settingsCommand(scenario, "importCollection",
                    """{"type":"$type","uid":"$uid","file":true,"id":"","offset":0}""")
                assertEquals("unavailable", review("contacts", book).getString("error"))
                evaluate(scenario, "history.replaceState(null, '', '/settings/android/#transfers'); true")
                for ((type, uid) in listOf("calendar" to birthdays, "tasks" to tasks)) {
                    assertEquals("unavailable", review(type, uid).getJSONObject("result").getString("reason"))
                }
                val ticket = review("contacts", book).getJSONObject("result").getString("id")
                fun start() = settingsCommand(scenario, "startGuide",
                    """{"type":"contacts","uid":"$book","id":"$ticket","target":0,"sources":"file"}""")
                assertEquals("running", start().getJSONObject("result").getString("state"))
                assertEquals("text/x-vcard", registry.importMime)
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.onActivity { registry.answer(Activity.RESULT_CANCELED, transferUri(untouched)) }
                scenario.moveToState(Lifecycle.State.RESUMED)
                awaitSettings(scenario)
                assertEquals("cancelled", settingsCommand(scenario, "readGuideStatus",
                    """{"type":"contacts","uid":"$book"}""").getJSONObject("result").getString("state"))
                assertEquals("unavailable", start().getString("error"))
                assertEquals("before", untouched.readText())
                evaluate(scenario, "history.replaceState(null, '', '/settings/android/'); true")
                checkExportPicker(scenario, registry, birthdays, birthday.uid, destination, untouched, row, profile, book)
            }
            val uid = seed(Constants.ETEBASE_TYPE_CALENDAR, "")
            val cached = synchronized(cache) { cache.collectionGet(collections, uid) }
            for (permission in listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR))
                instrumentation.uiAutomation.grantRuntimePermission(context.packageName, permission)
            val calendars = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
            try {
                LocalCalendar.create(account, calendars, cached)
                val local = checkNotNull(LocalCalendar.findByName(account, calendars, LocalCalendar.Factory, uid))
                try {
                    checkCalendarImport(account, row, uid, local, registry, destination)
                } finally {
                    local.delete()
                }
                // The test intercepts the adapter dispatch after the Settings import.
                assertTrue(status.recordSuccess(account, SyncStatusStore.Service.CALENDAR))
                val empty = seed(Constants.ETEBASE_TYPE_CALENDAR, "", synced = false)
                fake.setMembers(empty, listOf("transfer" to 1L))
                LocalCalendar.create(account, calendars, synchronized(cache) { cache.collectionGet(collections, empty) })
                val target = checkNotNull(LocalCalendar.findByName(account, calendars, LocalCalendar.Factory, empty))
                try {
                    checkGuideFile(account, row, empty, target, registry, destination, fake)
                } finally {
                    target.delete()
                }
            } finally {
                calendars.release()
            }
        } finally {
            WebAppActivity.resultRegistryForTesting = null
            TaskProviderHandling.wantedProviderResolver = previousProvider
            SystemSyncPolicy.permissionGrantedForTesting = previousPermission
            HttpClient.testInterceptor = previousInterceptor
            fake.releaseAll()
            destination.delete()
            untouched.delete()
            authorities.forEach { ContentResolver.setIsSyncable(account, it, 0) }
            status.clear(account)
            EtebaseLocalCache.clearUserCache(context, account.name)
        }
    }

    private fun checkGuideFile(account: Account, row: ExactAccountIdentity, uid: String, local: LocalCalendar,
                               registry: ExportRegistry, file: File, fake: FakeEtebaseServer) {
        val active = ActiveAccountManager.getActiveIdentity(context)
        val previous = requestSyncDispatchOverride
        val provider = TaskProviderHandling.wantedProviderResolver
        val permission = SystemSyncPolicy.permissionGrantedForTesting
        val prefs = context.getSharedPreferences("import_guide", Context.MODE_PRIVATE)
        val pending = "${row.creationId}.pending.CALENDAR.guide.file"
        val synced = AtomicBoolean()
        try {
            assertTrue(ActiveAccountManager.setActiveAccount(context, row))
            requestSyncDispatchOverride = { owner, authority, _ ->
                if (owner == account && authority == CalendarContract.AUTHORITY) synced.set(true)
            }
            launchWebHome(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                evaluate(scenario, "history.replaceState(null, '', '/settings/android/#transfers'); true")
                val domain = "\"type\":\"calendar\",\"file\":true"
                fun status(state: String) = await("file guide $state") {
                    settingsCommand(scenario, "readGuideStatus", "{$domain}").getJSONObject("result")
                        .takeIf { it.getString("state") == state }
                }
                fun start(): String {
                    val page = settingsCommand(scenario, "reviewGuide", """{$domain,"offset":0,"id":""}""").getJSONObject("result")
                    assertEquals(0, page.getJSONArray("sources").length())
                    assertEquals(1, page.getJSONArray("targets").length())
                    val id = page.getString("id")
                    assertTrue(settingsCommand(scenario, "startGuide",
                        """{$domain,"id":"$id","target":0,"sources":"file"}""").getBoolean("ok"))
                    assertEquals("*/*", registry.importMime)
                    return id
                }
                SystemSyncPolicy.permissionGrantedForTesting = { false }
                for (type in listOf("calendar", "contacts", "tasks")) {
                    assertEquals("permission", settingsCommand(scenario, "reviewGuide",
                        """{"type":"$type","file":true,"id":"","offset":0}""").getJSONObject("result").getString("reason"))
                }
                TaskProviderHandling.wantedProviderResolver = { null }
                assertEquals("taskApp", settingsCommand(scenario, "reviewGuide",
                    """{"type":"tasks","file":true,"id":"","offset":0}""").getJSONObject("result").getString("reason"))
                TaskProviderHandling.wantedProviderResolver = provider
                SystemSyncPolicy.permissionGrantedForTesting = permission

                prefs.edit().putBoolean(pending, true).commit()
                status("interrupted")
                assertEquals("idle", settingsCommand(scenario, "readGuideStatus",
                    """{"type":"calendar"}""").getJSONObject("result").getString("state"))
                start()
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.onActivity { registry.answer(Activity.RESULT_CANCELED, transferUri(file)) }
                scenario.moveToState(Lifecycle.State.RESUMED)
                awaitSettings(scenario)
                status("cancelled")
                assertFalse(synced.get())

                // The collection picker requires a token. The guide can prove a new calendar empty.
                start()
                scenario.onActivity { registry.answer(Activity.RESULT_OK, transferUri(file)) }
                onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                assertEquals(1, status("finished").getInt("added"))
                assertEquals("Edited", local.findByUid("fixture-import")?.event?.summary)
                assertFalse(prefs.contains(pending))
                assertTrue(synced.get())
                synced.set(false)

                assertEquals("sync", settingsCommand(scenario, "reviewGuide",
                    """{$domain,"offset":0,"id":""}""").getJSONObject("result").getString("reason"))
                assertTrue(SyncStatusStore(context).recordSuccess(account, SyncStatusStore.Service.CALENDAR))
                val retry = start()
                scenario.onActivity { registry.answer(Activity.RESULT_OK, transferUri(file)) }
                onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                status("choice")
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.moveToState(Lifecycle.State.RESUMED)
                awaitSettings(scenario)
                assertEquals(retry, status("choice").getString("id"))
                fake.setMembers(uid, listOf("transfer" to 1L, "other" to 0L))
                assertTrue(settingsCommand(scenario, "decideGuide",
                    """{$domain,"id":"$retry","choice":"update"}""").getBoolean("ok"))
                onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                status("nothing")
                assertFalse(synced.get())
                assertFalse(prefs.contains(pending))
            }
        } finally {
            requestSyncDispatchOverride = previous
            SystemSyncPolicy.permissionGrantedForTesting = permission
            TaskProviderHandling.wantedProviderResolver = provider
            prefs.edit().remove(pending).apply()
            if (active == null) ActiveAccountManager.clearIfActive(context, row.name, row.creationId)
            else ActiveAccountManager.setActiveAccount(context, active)
        }
    }

    private fun checkCalendarImport(account: Account, row: ExactAccountIdentity, uid: String, local: LocalCalendar,
                                    registry: ExportRegistry, file: File) {
        fun ics(title: String) =
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:fixture-import\r\n" +
                "DTSTAMP:20300101T000000Z\r\nDTSTART:20300101T100000Z\r\nDTEND:20300101T110000Z\r\n" +
                "SUMMARY:$title\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        val event = at.bitfire.ical4android.Event.eventsFromReader(ics("Original").reader()).single()
        LocalEvent(local, event, "fixture-import", null).addAsDirty()
        file.writeText(ics("Edited"))
        val prefs = context.getSharedPreferences("import_guide", Context.MODE_PRIVATE)
        val pending = "${row.creationId}.pending.CALENDAR.$uid"
        val synced = AtomicBoolean()
        val previous = requestSyncDispatchOverride
        try {
            requestSyncDispatchOverride = { owner, authority, _ ->
                if (owner == account && authority == CalendarContract.AUTHORITY) synced.set(true)
            }
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                evaluate(scenario, "history.replaceState(null, '', '/settings/android/#transfers'); true")
                val target = "\"type\":\"calendar\",\"uid\":\"$uid\""
                fun status(state: String) = await("collection import $state") {
                    settingsCommand(scenario, "readGuideStatus", "{$target}").getJSONObject("result")
                        .takeIf { it.getString("state") == state }
                }
                fun press(button: Int) = onView(withId(button)).inRoot(isDialog()).perform(click())
                for (approve in listOf(false, true)) {
                    val id = settingsCommand(scenario, "importCollection", """{$target,"file":true,"id":"","offset":0}""")
                        .getJSONObject("result").getString("id")
                    val start = """{$target,"id":"$id","target":0,"sources":"file"}"""
                    assertTrue(settingsCommand(scenario, "startGuide", start).getBoolean("ok"))
                    scenario.onActivity { registry.answer(Activity.RESULT_OK, transferUri(file)) }
                    press(android.R.id.button1)
                    status("choice")
                    assertFalse(prefs.contains(pending))
                    scenario.moveToState(Lifecycle.State.STARTED)
                    scenario.moveToState(Lifecycle.State.RESUMED)
                    awaitSettings(scenario)
                    assertEquals(id, status("choice").getString("id"))
                    assertTrue(settingsCommand(scenario, "decideGuide",
                        """{$target,"id":"$id","choice":"update"}""").getBoolean("ok"))
                    press(if (approve) android.R.id.button1 else android.R.id.button2)
                    if (approve) assertEquals(1, status("finished").getInt("updated")) else status("cancelled")
                    assertFalse(prefs.contains(pending))
                    assertEquals(approve, synced.get())
                    assertEquals(if (approve) "Edited" else "Original", local.findByUid("fixture-import")?.event?.summary)
                    assertEquals("unavailable", settingsCommand(scenario, "startGuide", start).getString("error"))
                }
            }
        } finally {
            requestSyncDispatchOverride = previous
            prefs.edit().remove(pending).apply()
        }
    }

    private fun transferUri(file: File) =
        FileProvider.getUriForFile(context, context.getString(R.string.authority_log_provider), file)

    private fun assertBirthdayExport(ics: String, uid: String) {
        assertTrue(ics.startsWith("BEGIN:VCALENDAR"))
        assertTrue(ics.contains("UID:$uid"))
        assertFalse(ics.contains("unrelated"))
    }

    private fun checkExportPicker(
        scenario: ActivityScenario<WebAppActivity>, registry: ExportRegistry, birthdays: String, event: String,
        destination: File, untouched: File, row: ExactAccountIdentity, profile: String, book: String,
    ) {
        val account = Account(row.name, row.type)
        val uri = transferUri(destination)
        val other = transferUri(untouched)
        fun pick() {
            assertTrue(settingsCommand(scenario, "exportData",
                """{"type":"calendar","uid":"$birthdays"}""").getBoolean("ok"))
        }
        fun state(activity: WebAppActivity) = ViewModelProvider(activity)[WebAppActivity.ExportState::class.java]
        fun awaitIdle() {
            await("the picker result to finish") {
                var idle = false
                scenario.onActivity { idle = state(it).run { pending == null && !writing } }
                true.takeIf { idle }
            }
        }
        fun resume() {
            scenario.moveToState(Lifecycle.State.STARTED)
            scenario.moveToState(Lifecycle.State.RESUMED)
            awaitSettings(scenario)
        }

        pick()
        scenario.onActivity {
            registry.answer(Activity.RESULT_CANCELED, uri)
            assertNull(state(it).pending)
            assertFalse(state(it).writing)
        }
        assertEquals("before", destination.readText())
        resume()

        pick()
        scenario.recreate()
        awaitPage(scenario, SETTINGS_TITLE)
        awaitSettings(scenario)
        assertEquals(2, registry.launches)
        scenario.onActivity {
            registry.answer(Activity.RESULT_OK, uri)
            assertNull(state(it).pending)
            assertTrue(state(it).writing)
        }
        awaitIdle()
        assertBirthdayExport(destination.readText(), event)
        scenario.onActivity { registry.answer(Activity.RESULT_OK, other) }
        // A duplicate result can be queued until the next start.
        scenario.moveToState(Lifecycle.State.CREATED)
        scenario.moveToState(Lifecycle.State.RESUMED)
        awaitSettings(scenario)
        awaitIdle()
        assertEquals("before", untouched.readText())

        pick()
        scenario.onActivity {
            try {
                assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement"))
                registry.answer(Activity.RESULT_OK, other)
                assertNull(state(it).pending)
                assertFalse(state(it).writing)
            } finally {
                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, row.creationId))
            }
        }
        assertEquals("before", untouched.readText())
        resume()

        val identity = CollectionLifecycleIdentity.existing(account, row.creationId, book, Constants.ETEBASE_TYPE_ADDRESS_BOOK)
        val guard = WebTransfers.importGuard(context, identity, profile)
        assertTrue(guard())
        val key = AccountSettings.KEY_WEB_CALENDAR_ENABLED
        val consent = checkNotNull(manager.getUserData(account, key))
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        pick()
        try {
            scenario.onActivity { activity ->
                // Hold the listing lock until consent changes, after dispatch but before the worker can write.
                synchronized(cache) {
                    registry.answer(Activity.RESULT_OK, other)
                    assertTrue(state(activity).writing)
                    assertTrue(AccountSettings.writeVerified(manager, account, key, null))
                }
            }
            awaitIdle()
            assertEquals("before", untouched.readText())
            assertFalse(guard())
            assertTrue(runCatching { WebTransfers.importGuard(context, identity, profile) }.isFailure)
            assertFalse(AndroidDataExporter.finalizePublishedExport(true,
                { AndroidDataExporter.clearExportDestination(context, uri) }, guard))
            assertEquals(0L, destination.length())
        } finally {
            check(AccountSettings.writeVerified(manager, account, key, consent))
        }
    }

    private fun homeService(type: CollectionInfo.Type, failure: SyncStatusStore.FailureCategory? = null) =
        AccountInfo.ServiceInfo().apply {
            infos = listOf(CollectionListItemInfo("fixture-${type.name}", type, "Fixture collection",
                "", null, isReadOnly = false, isAdmin = true))
            status = if (failure == null) SyncStatusStore.Status(lastSuccessAt = System.currentTimeMillis()) else
                SyncStatusStore.Status(lastFailureAt = System.currentTimeMillis(), lastFailureCategory = failure,
                    lastTerminalResult = SyncStatusStore.TerminalResult.FAILURE)
        }

    private fun pauseHomeType(account: Account, type: SystemSyncPolicy.Type) {
        val result = SystemSyncPolicy(context).setMode(account, identity(account).creationId, type, SystemSyncPolicy.Mode.WEB_ONLY)
        assertTrue("could not pause $type: $result", result in setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING))
    }

    private fun launchWebHome(account: Account): ActivityScenario<WebAppActivity> =
        ActivityScenario.launch(WebAppActivity.homeIntent(context, account, identity(account).creationId))

    private fun homeButton(scenarioActivity: WebAppActivity, label: Int): Button? {
        var result: Button? = null
        walk(scenarioActivity.window.decorView) { view ->
            if (view is Button && view.isShown && view.text.toString() == scenarioActivity.getString(label)) result = view
        }
        return result
    }

    private fun awaitHomeButton(scenario: ActivityScenario<WebAppActivity>, label: Int): Button =
        await("web home to show ${context.getString(label)}") {
            var button: Button? = null
            scenario.onActivity { button = homeButton(it, label) }
            button
        }

    private fun awaitStatusPrompt(scenario: ActivityScenario<WebAppActivity>) {
        await("review over the current form") {
            var visible = false
            scenario.onActivity { visible = it.statusPrompt?.isShowing == true }
            true.takeIf { visible }
        }
    }

    private fun openStatusSettings(scenario: ActivityScenario<WebAppActivity>, label: Int, event: String) {
        awaitPage(scenario, START_TITLE)
        evaluate(scenario, "location.href = '/calendar/'; 'asked'")
        awaitPage(scenario, SECOND_TITLE)
        evaluate(scenario, "window.addEventListener('$event', e => { e.preventDefault(); window.openedSettings = true }); true")
        val button = awaitHomeButton(scenario, label)
        onMain { assertTrue(button.performClick()) }
        await("settings in the current web home") {
            true.takeIf { evaluate(scenario, "window.openedSettings === true") == true }
        }
    }

    private fun checkStatusSignIn(scenario: ActivityScenario<WebAppActivity>, row: ExactAccountIdentity) {
        val button = awaitHomeButton(scenario, R.string.dashboard_status_authentication)
        scenario.onActivity { activity ->
            assertTrue(button.performClick())
            val form = checkNotNull(activity.signInAgain.dialog)
            assertTrue(form.isShowing)
            assertTrue(activity.matchesBoundRow(row))
            assertTrue(button.performClick())
            assertTrue(form === activity.signInAgain.dialog)
            val login = checkNotNull(form.findViewById<android.widget.EditText>(R.id.relogin_username))
            val password = checkNotNull(form.findViewById<android.widget.EditText>(R.id.relogin_password))
            assertEquals("android-user", login.text.toString())
            assertFalse(password.isSaveEnabled)
            assertFalse(login.isSaveEnabled)
            val submit = form.getButton(android.content.DialogInterface.BUTTON_POSITIVE)
            assertFalse(submit.isEnabled)
            password.setText("fixture-only")
            assertTrue(submit.isEnabled)
            login.setText(" ")
            assertFalse(submit.isEnabled)
            form.cancel()
        }
        instrumentation.waitForIdleSync()
        scenario.onActivity { assertNull(it.signInAgain.dialog) }
    }

    private fun awaitSignOutReview(account: Account): DeviceSignOutActivity {
        val expected = identity(account)
        return await("device sign-out for the exact account") {
            onMain {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<DeviceSignOutActivity>().singleOrNull { it.row == expected && it.showingQuestion }
            }
        }
    }

    private fun finishSignOutReview(account: Account) {
        val review = awaitSignOutReview(account)
        onView(withText(R.string.account_delete_confirmation_title)).inRoot(isDialog()).check { view, missing ->
            if (missing != null) throw missing
            assertTrue(view.isShown)
        }
        // Simulate leaving before a decision. Only explicit Cancel or Sync now clears the marker.
        onMain { review.finish() }
        instrumentation.waitForIdleSync()
    }

    private fun finishExactOverview(account: Account) {
        val expected = identity(account)
        val dashboard = awaitNativeDashboard(account)
        onMain {
            try {
                assertEquals(expected.creationId, dashboard.intent.getStringExtra(AccountActivity.EXTRA_CREATION_ID))
            } finally {
                dashboard.finish()
            }
        }
        instrumentation.waitForIdleSync()
    }

    private fun withHomeFixture(
        load: () -> AccountInfo = { AccountInfo() },
        billing: () -> String = { "active" },
        test: () -> Unit,
    ) {
        val previousLoad = AccountInfoViewModel.accountLoaderOverride
        val previousBilling = AccountInfoViewModel.billingStatusOverride
        val previousActive = ActiveAccountManager.getActiveIdentity(context)
        val notifications = context.getSharedPreferences("notification_permissions", Context.MODE_PRIVATE)
        val requested = "post_notifications_requested"
        val previousMarker = notifications.all[requested] as? Boolean
        try {
            AccountInfoViewModel.accountLoaderOverride = { _, _, _ -> load() }
            AccountInfoViewModel.billingStatusOverride = { _, _, _ ->
                BillingManager.SubscriptionStatus(billing(), null, null, null, null)
            }
            NotificationUtils.markPermissionRequested(context)
            test()
        } finally {
            notifications.edit().apply {
                if (previousMarker == null) remove(requested) else putBoolean(requested, previousMarker)
            }.commit()
            AccountInfoViewModel.accountLoaderOverride = previousLoad
            AccountInfoViewModel.billingStatusOverride = previousBilling
            if (previousActive == null) ActiveAccountManager.clearActiveAccount(context)
            else ActiveAccountManager.setActiveAccount(context, previousActive)
        }
    }

    private fun withHomePermissionFixture(
        registry: HomeNotificationRegistry,
        test: (List<Pair<Activity, List<String>>>) -> Unit,
    ) {
        val requests = CopyOnWriteArrayList<Pair<Activity, List<String>>>()
        WebAppActivity.resultRegistryForTesting = registry
        WebAppActivity.notificationDueForTesting = true
        SystemSyncPolicy.permissionGrantedForTesting = { false }
        PermissionsActivity.accountPermissionRequestForTesting = { activity, permissions -> requests.add(activity to permissions) }
        try {
            test(requests)
        } finally {
            PermissionsActivity.accountPermissionRequestForTesting = null
            SystemSyncPolicy.permissionGrantedForTesting = null
            WebAppActivity.notificationDueForTesting = null
            WebAppActivity.resultRegistryForTesting = null
        }
    }

    private class HomeNotificationRegistry : ActivityResultRegistry() {
        val inputs = mutableListOf<String>()
        private var code: Int? = null

        override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I,
                                     options: ActivityOptionsCompat?) {
            inputs.add(input as String)
            code = requestCode
        }

        fun answer(): Boolean = dispatchResult(checkNotNull(code), false)
    }

    private fun backgroundAndReturn(root: androidx.activity.ComponentActivity) {
        val lifecycle = ActivityLifecycleMonitorRegistry.getInstance()
        onMain {
            assertTrue(root.isTaskRoot)
            root.onBackPressedDispatcher.onBackPressed()
        }
        await("Back to background the root without finishing it") {
            onMain { root.takeIf { lifecycle.getLifecycleStageOf(it) == Stage.STOPPED } }
        }
        launchHomeEntry()
        await("the launcher to resume the same root") {
            onMain { root.takeIf { lifecycle.getLifecycleStageOf(it) == Stage.RESUMED } }
        }
    }

    private fun checkDashboardReturn(native: AccountActivity) {
        backgroundAndReturn(native)
        val drawer = onMain {
            native.findViewById<DrawerLayout>(R.id.drawer_layout).also {
                it.openDrawer(GravityCompat.START, false)
                assertTrue(it.isDrawerOpen(GravityCompat.START))
                native.onBackPressedDispatcher.onBackPressed()
            }
        }
        await("Back to close the drawer after returning") {
            onMain { drawer.takeUnless { it.isDrawerVisible(GravityCompat.START) } }
        }
        onMain {
            val menu = native.findViewById<NavigationView>(R.id.nav_view).menu
            assertTrue(native.onNavigationItemSelected(menu.findItem(R.id.nav_app_settings)))
        }
        val lifecycle = ActivityLifecycleMonitorRegistry.getInstance()
        val settings = await("child settings") {
            onMain {
                lifecycle.getActivitiesInStage(Stage.RESUMED).filterIsInstance<AppSettingsActivity>()
                    .singleOrNull { it.taskId == native.taskId }
            }
        }
        onMain { settings.onBackPressedDispatcher.onBackPressed() }
        await("Back from Settings to resume the same dashboard") {
            onMain { native.takeIf { lifecycle.getLifecycleStageOf(it) == Stage.RESUMED } }
        }
    }

    private fun checkWebHomeReturn(home: WebAppActivity) {
        val page = "$ORIGIN/calendar/"
        val view = onMain { checkNotNull(home.webViewForTesting).also { it.loadUrl(page) } }
        await("the calendar fixture") {
            onMain { view.takeIf { it.url == page && it.title == SECOND_TITLE && it.progress == 100 } }
        }
        onMain { view.clearHistory() }
        await("the calendar to be the history root") { onMain { view.takeUnless { it.canGoBack() } } }
        backgroundAndReturn(home)
        // Chromium can skip history entries without user activation. Tap the fixture like the drawer.
        val ready = CountDownLatch(1)
        onMain {
            view.evaluateJavascript("""
                document.addEventListener("click", () => {
                    history.pushState(null, "", "#drawer");
                }, {once: true});
            """.trimIndent()) { ready.countDown() }
        }
        assertTrue("Install the drawer tap handler", ready.await(10, TimeUnit.SECONDS))
        val bounds = await("the returned web home to have focus") {
            onMain { android.graphics.Rect().takeIf { view.hasWindowFocus() && view.getGlobalVisibleRect(it) } }
        }
        assertTrue(UiDevice.getInstance(instrumentation).click(bounds.centerX(), bounds.centerY()))
        await("the drawer history entry") {
            onMain { view.takeIf { it.url == "$page#drawer" && it.canGoBack() } }
        }
        onMain { home.onBackPressedDispatcher.onBackPressed() }
        await("Back to dismiss the drawer entry after returning") {
            onMain { view.takeIf { it.url == page && !it.canGoBack() } }
        }
    }

    private fun launchHomeEntry() {
        val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        onMain { context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    private fun awaitNativeDashboard(account: Account): AccountActivity =
        await("the selected account’s Android sync overview") {
            onMain {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<AccountActivity>().singleOrNull()?.takeIf { it.title == account.name }
            }
        }

    @Test
    fun firstSetupDoesNotOfferWebHomeAndConfiguresAndroid() {
        val account = addHostedAccount("web-home-no-offer", optIn = false)
        val row = identity(account)
        if (!onMain { WebHome.eligible(row) }) {
            assertFalse(WebHome.canOpen(context, row))
            return
        }
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.ACCOUNT_CREATED))
        val configured = AtomicReference<SystemSyncPolicy.Snapshot?>()
        val previous = PostLoginSyncConfigurator.configureOverride
        PostLoginSyncConfigurator.configureOverride = { configContext, exact ->
            if (exact == account) configured.set(SystemSyncPolicy(configContext).read(exact, row.creationId))
            false
        }
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, account, row.creationId)).use {
                // Web home is opt-in from Settings > Experimental only: setup reaches Android without a prompt.
                await("the provider configurator to run without a web home prompt") { configured.get() }
                assertNull(WebHome.choice(context, row))
                assertFalse(WebHome.canOpen(context, row))
            }
        } finally {
            PostLoginSyncConfigurator.configureOverride = previous
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        }
    }

    @Test
    fun firstOpenChoiceSavesFromTheBundledPageBeforeConfiguringAndroid() = firstOpenSetup("setup-save") { f ->
        val previousProvider = TaskProviderHandling.wantedProviderResolver
        TaskProviderHandling.wantedProviderResolver = { null }
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, f.account, f.row.creationId)).use {
                val page = setupPage(f)
                assertNothingConfigured(f)
                // The setup document runs nothing else, the reminder teardown included, and only its exact shape.
                for ((operation, args) in listOf("revokeReminders" to "{}", "readPresentation" to "{}",
                        "setNotesEnabled" to """{"enabled":true}""", "saveSetupModes" to """{"calendar":"both","contacts":"webOnly","tasks":"webOnly"}""")) {
                    assertEquals(operation, "unavailable", setupReply(page, operation, args)?.getString("error"))
                }
                assertNothingConfigured(f)
                saveOnSetupPage(f, page)
                val snapshot = await("configuration after the saved choice") { f.configured.get() }
                assertEquals(mapOf(
                    SystemSyncPolicy.Type.CALENDAR to SystemSyncPolicy.Mode.WEB_ONLY,
                    SystemSyncPolicy.Type.CONTACTS to SystemSyncPolicy.Mode.ANDROID_ONLY,
                    SystemSyncPolicy.Type.TASKS to SystemSyncPolicy.Mode.WEB_ONLY, // No task app on this device.
                ), snapshot.types.mapValues { (_, type) -> type.mode })
                assertEquals(true, WebHome.choice(context, f.row))
                assertEquals(1, f.monitor.hits)
            }
        } finally {
            TaskProviderHandling.wantedProviderResolver = previousProvider
        }
    }

    @Test
    fun setupWaitsWithoutTheWebViewChannelAndOpensOnlyOnTryAgain() = firstOpenSetup("setup-unsupported") { f ->
        WebHome.settingsChannelSupportedForTesting = false
        ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, f.account, f.row.creationId)).use { scenario ->
            assertSetupDialog(failed = true)
            scenario.recreate()
            assertSetupDialog(failed = true)
            assertEquals(0, f.monitor.hits)
            assertNothingConfigured(f)
            WebHome.settingsChannelSupportedForTesting = null
            onView(withText(R.string.dashboard_retry_sync)).inRoot(isDialog()).perform(click())
            saveOnSetupPage(f, setupPage(f))
            await("configuration after the saved choice") { f.configured.get() }
            assertEquals(1, f.monitor.hits)
        }
    }

    @Test
    fun aMissingWebProfileWaitsWithoutRelaunchingThePage() = firstOpenSetup("setup-profile") { f ->
        // Without its consent the web profile is no longer enabled; the web-home choice stays on.
        val consent = manager.getUserData(f.account, AccountSettings.KEY_WEB_CALENDAR_ENABLED)
        assertTrue(AccountSettings.writeVerified(manager, f.account, AccountSettings.KEY_WEB_CALENDAR_ENABLED, null))
        assertNull(onMain { WebCalendar.get().enabledProfile(f.row) })
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, f.account, f.row.creationId)).use { scenario ->
                assertSetupDialog(failed = true)
                repeat(2) {
                    scenario.moveToState(Lifecycle.State.CREATED)
                    scenario.moveToState(Lifecycle.State.RESUMED)
                    assertSetupDialog(failed = true)
                }
                assertEquals(0, f.monitor.hits)
                assertNothingConfigured(f)
            }
        } finally {
            check(AccountSettings.writeVerified(manager, f.account, AccountSettings.KEY_WEB_CALENDAR_ENABLED, consent))
        }
    }

    @Test
    fun rendererLossAndCancelOnTheSetupPageAskAgainWithoutConfiguring() = firstOpenSetup("setup-renderer") { f ->
        ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, f.account, f.row.creationId)).use {
            val first = setupPage(f)
            onMain {
                val webView = checkNotNull(first.webViewForTesting)
                @Suppress("DEPRECATION")
                val detail = object : RenderProcessGoneDetail() {
                    override fun didCrash() = true
                    override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
                }
                assertTrue(webView.webViewClient.onRenderProcessGone(webView, detail))
            }
            assertSetupDialog(failed = true)
            assertNothingConfigured(f)
            assertEquals(1, f.monitor.hits)

            onView(withText(R.string.dashboard_retry_sync)).inRoot(isDialog()).perform(click())
            val second = setupPage(f)
            // What Back does when it cannot leave the app; leaving it would end this scenario's foreground.
            onMain { second.endSetup(WebAppActivity.SetupOutcome.CANCELLED) }
            assertSetupDialog(failed = false)
            assertNothingConfigured(f)
            assertEquals(2, f.monitor.hits)

            // The explicit, explained recommended setup is the only way on without the page.
            onView(withText(R.string.web_home_setup_recommended)).inRoot(isDialog()).perform(click())
            val snapshot = await("configuration after the recommended setup") { f.configured.get() }
            assertEquals(SystemSyncPolicy.Mode.ANDROID_ONLY, snapshot.types.getValue(SystemSyncPolicy.Type.CALENDAR).mode)
            assertEquals(SystemSyncPolicy.Mode.ANDROID_ONLY, snapshot.types.getValue(SystemSyncPolicy.Type.CONTACTS).mode)
            assertEquals(true, WebHome.choice(context, f.row))
        }
    }

    @Test
    fun aStaleResultForARowThatStillWaitsAsksInsteadOfReopening() = firstOpenSetup("setup-stale") { f ->
        ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, f.account, f.row.creationId)).use {
            val page = setupPage(f)
            onMain { page.endSetup(WebAppActivity.SetupOutcome.STALE) }
            assertSetupDialog(failed = false)
            assertEquals(1, f.monitor.hits)
            assertNothingConfigured(f)
        }
    }

    @Test
    fun aBuildWithoutWebHomeOffersOnlyKeepAndroidHome() = firstOpenSetup("setup-build") { f ->
        WebHomeGateOverride.forceOff = true
        ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, f.account, f.row.creationId)).use {
            assertSetupDialog(failed = true, R.string.web_home_setup_keep_android_notice)
            onView(withText(R.string.dashboard_retry_sync)).inRoot(isDialog()).check(doesNotExist())
            assertEquals(0, f.monitor.hits)
            assertNothingConfigured(f)
            onView(withText(R.string.web_home_keep_android)).inRoot(isDialog()).perform(click())
            await("legacy configuration after Keep Android home") { true.takeIf { f.calls.get() > 0 } }
            assertEquals(false, WebHome.choice(context, f.row))
        }
    }

    @Test
    fun appPagesCannotSaveSetupModes() {
        val account = addHostedAccount("setup-home")
        val row = identity(account)
        if (!onMain { WebHome.eligible(row) }) return
        launch(account).use { scenario ->
            loadSettings(scenario)
            assertEquals("unavailable", settingsCommand(scenario, "saveSetupModes", SETUP_MODES).getString("error"))
            // The setup document is not admitted by an ordinary channel either.
            scenario.onActivity { checkNotNull(it.webViewForTesting).loadUrl("$ORIGIN/setup/") }
            awaitPage(scenario, "fixture setup")
            assertEquals("unavailable", settingsCommand(scenario, "saveSetupModes", SETUP_MODES).getString("error"))
            assertFalse(SystemSyncPolicy(context).hasManagedModes(account))
        }
    }

    private class SetupFixture(
        val account: Account,
        val row: ExactAccountIdentity,
        val configured: AtomicReference<SystemSyncPolicy.Snapshot?>,
        val calls: AtomicInteger,
        val monitor: Instrumentation.ActivityMonitor,
    )

    /** A new web-home row at ACCOUNT_CREATED, with the configurator replaced by a recorder. */
    private fun firstOpenSetup(prefix: String, test: (SetupFixture) -> Unit) {
        val account = addHostedAccount(prefix, optIn = false)
        val row = identity(account)
        if (!onMain { WebHome.eligible(row) }) {
            assertFalse(WebHome.canOpen(context, row))
            return
        }
        assertTrue(onMain { WebHome.setChoice(context, row, enabled = true) })
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.ACCOUNT_CREATED))
        val configured = AtomicReference<SystemSyncPolicy.Snapshot?>()
        val calls = AtomicInteger()
        val previous = PostLoginSyncConfigurator.configureOverride
        PostLoginSyncConfigurator.configureOverride = { configContext, exact ->
            if (exact == account) {
                calls.incrementAndGet()
                configured.set(SystemSyncPolicy(configContext).read(exact, row.creationId))
            }
            false
        }
        val monitor = instrumentation.addMonitor(WebAppActivity::class.java.name, null, false)
        try {
            test(SetupFixture(account, row, configured, calls, monitor))
        } finally {
            instrumentation.removeMonitor(monitor)
            PostLoginSyncConfigurator.configureOverride = previous
            WebHome.settingsChannelSupportedForTesting = null
            WebHomeGateOverride.forceOff = false
            // Restore the fixture to the same route through which tearDown removes its profile.
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        }
    }

    private fun assertNothingConfigured(f: SetupFixture) {
        assertEquals(0, f.calls.get())
        assertEquals(PostLoginSetupState.ACCOUNT_CREATED, AccountSettings.setupState(manager, f.account, true))
        assertEquals(true, WebHome.choice(context, f.row))
        assertFalse(SystemSyncPolicy(context).hasManagedModes(f.account))
    }

    private fun assertSetupDialog(failed: Boolean, noticeId: Int = R.string.web_home_setup_recommended_notice) {
        val notice = context.getString(noticeId)
        val message = if (failed) context.getString(R.string.web_home_setup_page_failed) + "\n\n" + notice else notice
        onView(withText(message)).inRoot(isDialog()).check(matches(isDisplayed()))
    }

    private fun setupPage(f: SetupFixture): WebAppActivity {
        val page = checkNotNull(f.monitor.waitForActivityWithTimeout(15_000) as? WebAppActivity) { "the setup page did not open" }
        await("the bundled setup document") { true.takeIf { evaluateIn(page, "document.title") == "fixture setup" } }
        return page
    }

    private fun saveOnSetupPage(f: SetupFixture, page: WebAppActivity) {
        // Admission waits for the verified document; the save is idempotent for the same choice.
        // A saved choice closes the page and destroys its WebView straight after the reply, so the
        // reply can be gone before it is read: then the closed page and the durable choice count.
        await("the setup page to save the choice") {
            setupReply(page, "saveSetupModes", SETUP_MODES)?.takeIf { it.optBoolean("ok") }
                ?: true.takeIf { onMain { page.isFinishing || page.isDestroyed } &&
                    SystemSyncPolicy(context).hasManagedModes(f.account) }
        }
    }

    private fun setupReply(page: WebAppActivity, operation: String, args: String): JSONObject? {
        val id = UUID.randomUUID().toString()
        val raw = settingsMessage(id, operation, args)
        val posted = evaluateIn(page, """
            (() => {
                const port = window.silentSuiteAndroidSettings
                if (!port) return false
                window.fixtureSettingsReplies ||= {}
                port.onmessage = event => { window.fixtureSettingsReplies[JSON.parse(event.data).id] = event.data }
                port.postMessage(${JSONObject.quote(raw)})
                return true
            })()
        """.trimIndent())
        if (posted != true) return null
        val deadline = SystemClock.uptimeMillis() + 5_000
        while (SystemClock.uptimeMillis() < deadline) {
            (evaluateIn(page, "window.fixtureSettingsReplies?.[${JSONObject.quote(id)}]") as? String)?.let { return JSONObject(it) }
            SystemClock.sleep(100)
        }
        return null
    }

    private fun evaluateIn(page: WebAppActivity, script: String): Any? {
        val answered = CountDownLatch(1)
        val answer = AtomicReference<String?>()
        val present = onMain {
            page.webViewForTesting?.evaluateJavascript(script) { value ->
                answer.set(value ?: "null")
                answered.countDown()
            } != null
        }
        if (!present || !answered.await(5, TimeUnit.SECONDS)) return null
        return decode(answer.get()!!)
    }

    @Test
    fun theStartPageLoadsFromTheBundleAndNamesItsAccount() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("start")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val expected = "$ORIGIN/login/#android-account=" + Uri.encode(account.name)
            assertEquals(expected, url(scenario))
            assertEquals(expected, evaluate(scenario, "location.href"))
            assertEquals(account.name, evaluate(scenario, "decodeURIComponent(location.hash.slice('#android-account='.length))"))
            assertEquals("The page's own script file comes from the fixture bundle", "object", evaluate(scenario, "typeof window.fixture"))
            if (onMain { WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) }) {
                awaitWebBars(scenario, dark = false)
                evaluate(scenario, "document.documentElement.classList.add('dark'); true")
                awaitWebBars(scenario, dark = true)
                evaluate(scenario, "document.documentElement.classList.remove('dark'); true")
                awaitWebBars(scenario, dark = false)
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.moveToState(Lifecycle.State.RESUMED)
                awaitWebBars(scenario, dark = false)

                evaluate(scenario, "document.documentElement.dataset.androidInsets = '1'")
                awaitWebBars(scenario, dark = false, overlay = true)
                evaluate(scenario, "document.documentElement.dataset.androidSearch = '1'")
                awaitWebBars(scenario, dark = false, overlay = true, search = true)
                evaluate(scenario, "delete document.documentElement.dataset.androidSearch")
                awaitWebBars(scenario, dark = false, overlay = true)
                evaluate(scenario, "document.documentElement.classList.add('dark'); true")
                awaitWebBars(scenario, dark = true, overlay = true)
                evaluate(scenario, "delete document.documentElement.dataset.androidInsets")
                awaitWebBars(scenario, dark = true)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun awaitWebBars(
        scenario: ActivityScenario<WebAppActivity>,
        dark: Boolean,
        overlay: Boolean = false,
        search: Boolean = false,
    ) {
        await("web bars, icons and bottom inset, dark=$dark overlay=$overlay search=$search") {
            var matches = false
            var overlap = 0
            scenario.onActivity { activity ->
                val window = activity.window
                val decor = window.decorView
                val icons = WindowCompat.getInsetsController(window, decor)
                val page = activity.pageColors(dark).getColor(R.color.semantic_background)
                val color = if (search) Color.rgb(
                    Color.red(page) * 2 / 5, Color.green(page) * 2 / 5, Color.blue(page) * 2 / 5,
                ) else page
                val navColor = if (overlay) Color.TRANSPARENT else color
                val insets = ViewCompat.getRootWindowInsets(decor) ?: return@onActivity
                val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val content = checkNotNull(decor.findViewById<View>(android.R.id.content))
                if (overlay && insets.getInsets(WindowInsetsCompat.Type.ime()).bottom == 0) {
                    overlap = (insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom -
                        insets.getInsets(WindowInsetsCompat.Type.displayCutout()).bottom).coerceAtLeast(0)
                }
                if (content.paddingBottom != safe.bottom - overlap) return@onActivity
                val colorsMatch = if (Build.VERSION.SDK_INT >= 35) {
                    listOf(BaseActivity.STATUS_BAR_SCRIM_TAG, BaseActivity.NAVIGATION_BAR_SCRIM_TAG).all { tag ->
                        BaseActivity.SCRIM_EDGES.all { (_, edge) ->
                            val scrim = decor.findViewWithTag<View>("$tag-$edge")
                            val expected = if (tag == BaseActivity.NAVIGATION_BAR_SCRIM_TAG && edge == "bottom")
                                navColor else color
                            (scrim?.background as? ColorDrawable)?.color == expected
                        }
                    }
                } else window.statusBarColor == color && window.navigationBarColor == navColor
                val darkIcons = !dark && !search
                matches = colorsMatch && icons.isAppearanceLightStatusBars == darkIcons &&
                    icons.isAppearanceLightNavigationBars == darkIcons
            }
            if (!matches) return@await null
            val css = "document.documentElement.style.getPropertyValue('--android-bottom')"
            val check = if (overlay) "Math.round(parseFloat($css) * devicePixelRatio) === $overlap" else "$css === ''"
            if (evaluate(scenario, check) == true) Unit else null
        }
    }

    // Inspect the installed target, including on the API floor where WebView profiles
    // are unavailable. The root exclusion covers WebView's private app directories.
    private fun assertInstalledBackupPolicy() {
        val info = context.applicationInfo
        assertEquals(0, info.flags and ApplicationInfo.FLAG_ALLOW_BACKUP)
        assertNull(info.backupAgentName)
        val android = "http://schemas.android.com/apk/res/android"
        // The instrumentation APK also contributes AndroidManifest.xml. Select
        // the APK containing the target's rules instead of searching both assets.
        val rules = TypedValue()
        context.resources.getValue(R.xml.data_extraction_rules, rules, true)
        assertTrue(rules.assetCookie > 0)
        context.assets.openXmlResourceParser(rules.assetCookie, "AndroidManifest.xml").use { xml ->
            while (xml.next() != XmlPullParser.START_TAG) check(xml.eventType != XmlPullParser.END_DOCUMENT)
            assertEquals("manifest", xml.name)
            assertEquals(context.packageName, xml.getAttributeValue(null, "package"))
            while (xml.next() != XmlPullParser.END_DOCUMENT) {
                if (xml.eventType == XmlPullParser.START_TAG && xml.name == "application") break
            }
            assertEquals("application", xml.name)
            assertFalse(xml.getAttributeBooleanValue(android, "fullBackupContent", true))
            assertEquals(R.xml.data_extraction_rules, xml.getAttributeResourceValue(android, "dataExtractionRules", 0))
        }
        val domains = setOf("root", "file", "database", "sharedpref", "external",
            "device_root", "device_file", "device_database", "device_sharedpref")
        val modes = mutableMapOf<String, MutableSet<String>>()
        context.resources.getXml(R.xml.data_extraction_rules).use { xml ->
            var mode = ""
            while (xml.next() != XmlPullParser.END_DOCUMENT) {
                if (xml.eventType != XmlPullParser.START_TAG) continue
                when (xml.depth) {
                    1 -> assertEquals("data-extraction-rules", xml.name)
                    2 -> {
                        mode = xml.name
                        assertNull(modes.put(mode, mutableSetOf()))
                    }
                    else -> {
                        assertEquals(3, xml.depth)
                        assertEquals("exclude", xml.name)
                        assertEquals(".", xml.getAttributeValue(null, "path"))
                        assertTrue(modes.getValue(mode).add(checkNotNull(xml.getAttributeValue(null, "domain"))))
                    }
                }
            }
        }
        // No registered cross-platform destination or platform-specific parameters.
        assertEquals(setOf("cloud-backup", "device-transfer"), modes.keys)
        modes.values.forEach { assertEquals(domains, it) }
    }

    @Test
    fun thePagePolicyRunsOnlyListedInlineScriptsRefusesEvalAndKeepsWebCryptoAndIndexedDb() {
        assertInstalledBackupPolicy()
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("policy")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val policy = probe(scenario, "policy")
            assertTrue("The inline script whose hash the policy lists must run: $policy", policy.optBoolean("hashedInline", false))
            assertFalse("An inline script the policy does not list must not run: $policy", policy.optBoolean("unhashedInline", true))
            assertEquals("eval must be refused: $policy", "EvalError", policy.optString("eval"))
            assertEquals("new Function must be refused: $policy", "EvalError", policy.optString("newFunction"))
            assertEquals("WebCrypto must work: $policy", SHA256_OF_ABC, policy.optString("digest"))
            assertEquals("IndexedDB must store and return a value: $policy", "stored", policy.optString("indexedDb"))
        }
    }

    @Test
    fun requestsOutsideTheBundleAreAnsweredLocallyOrRefused() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("boundary")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val boundary = probe(scenario, "boundary")

            val missing = boundary.getJSONObject("missing")
            assertEquals("A path the bundle lacks answers 404: $boundary", 404, missing.optInt("status", -1))
            assertTrue("A path the bundle lacks shows the bundled not-found page: $boundary",
                missing.optString("body").contains("<title>$NOT_FOUND_TITLE</title>"))

            val foreign = boundary.getJSONObject("foreign")
            assertFalse("A request to another host must get no answer: $boundary", foreign.has("status"))
            assertTrue("A request to another host must fail: $boundary", foreign.has("error"))

            assertEquals("A POST to the app's own address answers 405: $boundary",
                405, boundary.getJSONObject("post").optInt("status", -1))

            assertNotEquals("A frame must not load, not even a bundled page: $boundary",
                SECOND_TITLE, boundary.getJSONObject("frame").optString("title"))

            val worker = boundary.optString("serviceWorker")
            assertTrue("A service worker must not register: $boundary", worker == "unavailable" || worker.startsWith("rejected:"))

            assertEquals("The page is still the start page", START_TITLE, evaluate(scenario, "document.title"))

            scenario.onActivity { checkNotNull(it.webViewForTesting).loadUrl("$ORIGIN/notes/") }
            awaitPage(scenario, "fixture notes")
            assertEquals("$ORIGIN/notes/", url(scenario))
            val notesWorker = probe(scenario, "notesWorker")
            assertEquals(200, notesWorker.getInt("status"))
            assertEquals("default-src 'none'; script-src 'self'", notesWorker.getString("csp"))
            assertTrue(notesWorker.isNull("chunkCsp"))
            val workerResult = notesWorker.getJSONObject("message")
            assertEquals("worker chunk ran", workerResult.getString("chunk"))
            assertTrue(workerResult.getBoolean("fetchRefused"))
            assertTrue("The Notes worker cannot reach a page connect origin", workerResult.getBoolean("blockedByCsp"))
        }
    }

    @Test
    fun aScriptCannotNavigateToAnotherAddressButCanOpenABundledPage() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("navigation")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            val start = url(scenario)
            evaluate(scenario, "window.fixtureMarker = 'kept'; location.href = 'https://foreign.invalid/away'; 'asked'")
            // One more request through the app gives the refused navigation time to be decided.
            assertEquals(200, probe(scenario, "ping").optInt("status", -1))
            assertEquals("The page that asked is still loaded", "kept", evaluate(scenario, "window.fixtureMarker"))
            assertEquals(START_TITLE, evaluate(scenario, "document.title"))
            assertEquals(start, url(scenario))

            evaluate(scenario, "location.href = '/calendar/'; 'asked'")
            awaitPage(scenario, SECOND_TITLE)
            assertEquals("$ORIGIN/calendar/", url(scenario))
        }
    }

    @Test
    fun notesHandoffExpiresAndTheExactWebViewKeepsCustodyUntilCleanSettlement() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("notes-handoff")
        val sibling = addHostedAccount("notes-handoff-sibling")
        val row = identity(account)
        val clock = java.util.concurrent.atomic.AtomicLong(1_000)
        WebSettingsActions.notesClockForTesting = clock::get

        var failedRendererToken: String? = null
        launch(account).use { scenario ->
            loadSettings(scenario)
            fun begin(owner: String): JSONObject {
                val id = postSettings(scenario, "beginNotesHandoff", """{"owner":"$owner"}""")
                onView(withText(R.string.web_notes_confirm_title)).inRoot(isDialog()).check(matches(isDisplayed()))
                onView(withText(R.string.web_notes_switch_editor)).inRoot(isDialog()).perform(click())
                return awaitSettingsReply(scenario, id)
            }
            fun owner() = settingsCommand(scenario, "readPresentation").getJSONObject("result").getString("notesEditor")
            fun nativeToken() = begin("native").getJSONObject("result").getString("attemptId")
            fun settle(token: String, result: String = "clean") =
                settingsCommand(scenario, "settleWebNotesHandoff", """{"attemptId":"$token","result":"$result"}""")

            assertEquals("native", owner())
            assertTrue(begin("web").getBoolean("ok"))
            assertEquals("web", owner())
            scenario.onActivity { assertTrue(WebCalendar.get().open(it, row)) }
            assertEquals("$ORIGIN/settings/android/", url(scenario))
            assertEquals("webNotes", settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getString("error"))

            val blocked = nativeToken()
            clock.addAndGet(59_999)
            assertEquals("blocked", settle(blocked, "blocked").getString("error"))
            assertEquals("stale", settle(blocked).getString("error"))
            assertEquals("web", owner())

            val expires = nativeToken()
            clock.addAndGet(60_000)
            assertEquals("stale", settle(expires).getString("error"))
            assertEquals("web", owner())

            val rotates = nativeToken()
            scenario.recreate()
            awaitPage(scenario, SETTINGS_TITLE)
            awaitSettings(scenario)
            assertEquals("stale", settle(rotates).getString("error"))
            assertEquals("web", owner())

            val navigates = nativeToken()
            scenario.onActivity { checkNotNull(it.webViewForTesting).loadUrl("$ORIGIN/calendar/") }
            awaitPage(scenario, SECOND_TITLE)
            loadSettings(scenario)
            assertEquals("stale", settle(navigates).getString("error"))
            assertEquals("web", owner())

            failedRendererToken = nativeToken()
            scenario.onActivity { activity ->
                val view = checkNotNull(activity.webViewForTesting)
                @Suppress("DEPRECATION")
                val detail = object : RenderProcessGoneDetail() {
                    override fun didCrash() = true
                    override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
                }
                assertTrue(view.webViewClient.onRenderProcessGone(view, detail))
            }
        }
        finishRecovery(awaitRecovery(row, WebHome.RecoveryReason.RENDERER_CRASHED))
        val syncRuns = CopyOnWriteArrayList<Triple<Account, String, Boolean>>()
        val previousRunner = NotesSyncCoordinator.runnerOverride
        NotesSyncCoordinator.runnerOverride = { _, exact, generation, request ->
            syncRuns += Triple(exact, generation, request.manual)
        }
        try {
            launch(account).use { scenario ->
                loadSettings(scenario)
                val lost = """{"attemptId":"${checkNotNull(failedRendererToken)}","result":"clean"}"""
                assertEquals("stale", settingsCommand(scenario, "settleWebNotesHandoff", lost).getString("error"))
                assertEquals("web", settingsCommand(scenario, "readPresentation").getJSONObject("result").getString("notesEditor"))
                val confirmation = postSettings(scenario, "beginNotesHandoff", """{"owner":"native"}""")
                onView(withText(R.string.web_notes_confirm_android)).inRoot(isDialog()).check(matches(isDisplayed()))
                onView(withText(R.string.web_notes_switch_editor)).inRoot(isDialog()).perform(click())
                val token = awaitSettingsReply(scenario, confirmation).getJSONObject("result").getString("attemptId")
                val clean = """{"attemptId":"$token","result":"clean"}"""
                assertTrue(settingsCommand(scenario, "settleWebNotesHandoff", clean).getBoolean("ok"))
                assertEquals("stale", settingsCommand(scenario, "settleWebNotesHandoff", clean).getString("error"))
                assertTrue(NotesSyncCoordinator.drainForTesting(10_000))
                assertEquals(listOf(Triple(account, row.creationId, true)), syncRuns)
                assertEquals("native", settingsCommand(scenario, "readPresentation").getJSONObject("result").getString("notesEditor"))
                assertEquals(AccountSettings.Companion.NotesEditor.NATIVE,
                    AccountSettings.notesEditor(manager, sibling, identity(sibling).creationId))
            }
        } finally {
            NotesSyncCoordinator.cancel(row)
            NotesSyncCoordinator.runnerOverride = previousRunner
        }
    }

    @Test
    fun notesHandoffRetainsNativePendingTextAndWarnsBeforeDeletingTheOwningProfile() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("notes-present")
        val row = identity(account)
        val store = PendingNotesStore.forIdentity(context, row.type, row.name, row.creationId)
        val note = "fixture-native-pending"
        try {
            // With Notes on, a run can still send the change, so it goes first.
            assertTrue(AccountSettings.writeNotesEnabled(manager, account, true))
            assertTrue(store.saveLocal(note, "fixture-notebook", "r1", byteArrayOf(1), isCreate = false)
                is PendingNotesStore.SaveOutcome.Saved)
            launch(account).use { page ->
                loadSettings(page)
                fun switchToWeb(): JSONObject {
                    val id = postSettings(page, "beginNotesHandoff", """{"owner":"web"}""")
                    onView(withText(R.string.web_notes_confirm_web)).inRoot(isDialog()).check(matches(isDisplayed()))
                    onView(withText(R.string.web_notes_switch_editor)).inRoot(isDialog()).perform(click())
                    return awaitSettingsReply(page, id)
                }
                assertEquals("blocked", switchToWeb().getString("error"))
                assertEquals(1, store.unsynced().count)
                store.discard(note)
                assertFalse(store.unsynced().anything)
                assertTrue(switchToWeb().getBoolean("ok"))
                fun review() = settingsCommand(page, "reviewWebAppData", """{"offset":0}""")
                assertEquals("unavailable", review().getString("error"))
                evaluate(page, "location.hash = 'android-home'; true")
                val first = review().getJSONObject("result")
                assertTrue(first.getBoolean("notes"))
                assertFalse(first.getBoolean("kept"))
                assertFalse(first.toString().contains(account.name))
                fun deletion(data: JSONObject) = JSONObject().put("offer", data.getString("offer")).toString()
                val current = review().getJSONObject("result")
                assertEquals("stale", settingsCommand(page, "confirmWebDataDeletion", deletion(first)).getString("error"))
                val cancel = postSettings(page, "confirmWebDataDeletion", deletion(current))
                onView(withText(context.getString(R.string.web_settings_account_scope, row.name) + "\n" +
                    context.getString(R.string.web_notes_delete_warning)))
                    .inRoot(isDialog()).check(matches(isDisplayed()))
                onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                assertEquals("cancelled", awaitSettingsReply(page, cancel).getString("error"))
                assertEquals(WebCalendarProfileState.ACTIVE, onMain { WebCalendar.get().enabledProfile(row)?.state })
                postSettings(page, "confirmWebDataDeletion", deletion(current))
                onView(withText(R.string.web_calendar_delete_data)).inRoot(isDialog()).perform(click())
                assertEquals(AccountSettings.Companion.NotesEditor.WEB,
                    AccountSettings.notesEditor(manager, account, row.creationId))
                assertTrue(onMain { WebCalendar.get().records()!!.any {
                    it.owner == row && it.state == WebCalendarProfileState.DELETE
                } })
            }
        } finally {
            if (AccountSettings.notesEditor(manager, account, row.creationId) == AccountSettings.Companion.NotesEditor.NATIVE)
                store.discard(note)
        }
    }

    @Test
    fun webHomeShowsWebNotesUnlessNativeNotesAreOnOrUnsynced() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        fun homeNotesOwner(account: Account): String = launchWebHome(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            loadSettings(scenario)
            settingsCommand(scenario, "readPresentation").getJSONObject("result").getString("notesEditor")
        }
        fun homeAccount(prefix: String) = addHostedAccount(prefix).also { account ->
            assertTrue(onMain { WebHome.setChoice(context, identity(account), enabled = true) })
        }
        withHomeFixture {
            val unused = homeAccount("home-notes-unused")
            val row = identity(unused)
            assertEquals("web", homeNotesOwner(unused))
            assertFalse(AccountSettings.notesEnabled(manager, unused))
            // An account that still used the Android editor moves over as well.
            assertTrue(AccountSettings.writeNotesEditor(manager, unused, row.creationId,
                checkNotNull(WebCalendar.get().ownProfile(row)).name, AccountSettings.Companion.NotesEditor.NATIVE,
                enableNative = true))
            assertEquals("web", homeNotesOwner(unused))

            // Held text is never sent by itself. It stays in its store, and the page links to it.
            val held = homeAccount("home-notes-held")
            val heldRow = identity(held)
            val heldStore = PendingNotesStore.forIdentity(context, heldRow.type, heldRow.name, heldRow.creationId)
            assertTrue(heldStore.saveLocal("fixture-home-held", "fixture-notebook", "r1", byteArrayOf(1), isCreate = false)
                is PendingNotesStore.SaveOutcome.Saved)
            assertEquals(PendingNotesStore.HoldOutcome.HELD,
                heldStore.hold("fixture-home-held", HeldReason.READ_ONLY, now = 1L))
            assertEquals("web", homeNotesOwner(held))
            assertEquals(1, heldStore.unsynced().count)
            heldStore.discard("fixture-home-held")

            // With Notes off here, no run sends the change. It stays in its store as well.
            val off = homeAccount("home-notes-off")
            val offRow = identity(off)
            val offStore = PendingNotesStore.forIdentity(context, offRow.type, offRow.name, offRow.creationId)
            assertTrue(offStore.saveLocal("fixture-home-off", "fixture-notebook", "r1", byteArrayOf(1), isCreate = false)
                is PendingNotesStore.SaveOutcome.Saved)
            assertEquals("web", homeNotesOwner(off))
            assertEquals(1, offStore.unsynced().count)
            offStore.discard("fixture-home-off")

            val pending = homeAccount("home-notes-pending")
            val pendingRow = identity(pending)
            val store = PendingNotesStore.forIdentity(context, pendingRow.type, pendingRow.name, pendingRow.creationId)
            val note = "fixture-home-pending"
            val previousRunner = NotesSyncCoordinator.runnerOverride
            NotesSyncCoordinator.runnerOverride = { _, _, _, _ -> }
            try {
                assertTrue(AccountSettings.writeNotesEnabled(manager, pending, true))
                assertTrue(store.saveLocal(note, "fixture-notebook", "r1", byteArrayOf(1), isCreate = false)
                    is PendingNotesStore.SaveOutcome.Saved)
                assertEquals("native", homeNotesOwner(pending))
                assertEquals(1, store.unsynced().count)
                // Text the plan refused would otherwise keep Notes closed until the plan changes.
                val waiting = (store.read(note) as PendingNotesStore.Read.Present).entry
                assertTrue(NotesSyncCoordinator.drainForTesting(10_000))
                assertTrue(store.recordFailure(note, waiting.version,
                    io.silentsuite.sync.notes.edit.NotePushPolicy.FailureKind.PLAN_LIMIT.name, now = 1L))
                assertEquals("web", homeNotesOwner(pending))
                assertEquals(1, store.unsynced().count)
            } finally {
                NotesSyncCoordinator.runnerOverride = previousRunner
                store.discard(note)
            }
            assertEquals("web", homeNotesOwner(pending))

            // Deleting the web data leaves its Notes owner behind until a later start. Turning home on again works now.
            val deleted = checkNotNull(WebCalendar.get().ownProfile(pendingRow)).name
            onMain {
                val calendar = WebCalendar.get()
                assertNotNull(calendar.settleChoice(checkNotNull(calendar.beginChoice(pendingRow)), delete = true))
                assertTrue(AccountSettings.notesOwnsWebProfile(manager, pending, pendingRow.creationId, deleted))
                assertTrue(WebHome.setChoice(context, pendingRow, enabled = true))
                assertNotEquals(deleted, calendar.ownProfile(pendingRow)?.name)
            }
            assertEquals("web", homeNotesOwner(pending))
        }
    }

    internal fun newReminderOwner(): ReminderDelivery.Owner? {
        if (refusedByAWebViewWithoutSettingsChannel()) return null
        val account = addHostedAccount("reminder")
        val row = identity(account)
        val profile = checkNotNull(WebCalendar.get().ownProfile(row))
        val owner = ReminderDelivery.Owner(row, profile.name)
        assertTrue(onMain { WebHome.setChoice(context, row, true) })
        val policy = SystemSyncPolicy(context)
        val type = SystemSyncPolicy.Type.CALENDAR
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.ACCOUNT_CREATED))
        try {
            assertEquals(SystemSyncPolicy.Result.APPLIED, policy.saveSetupModes(account, row.creationId,
                SystemSyncPolicy.Type.entries.associateWith { SystemSyncPolicy.Mode.WEB_ONLY }))
        } finally {
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        }
        await("calendar pause settled") {
            policy.reconcile(account, row.creationId, type).takeIf { it == SystemSyncPolicy.Result.APPLIED }
        }
        return owner
    }

    internal fun checkReminderAndAccountNavigation(owner: ReminderDelivery.Owner, id: String) = withHomeFixture {
        val other = addHostedAccount("reminder-sibling")
        val sibling = identity(other)
        assertTrue(onMain { WebHome.setChoice(context, sibling, true) })
        fun reminder() = onMain {
            context.startActivity(Intent(context, ReminderOpenActivity::class.java)
                .setData(Uri.parse("reminder://open/$id/CALENDAR"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        fun resumed(row: ExactAccountIdentity) = await("web home for the requested account") {
            onMain {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<WebAppActivity>().singleOrNull()?.takeIf { it.matchesBoundRow(row) }
            }
        }
        fun switchFrom(home: WebAppActivity) = onMain { home.startActivity(HomeActivity.newIntent(home, sibling)) }
        val opened = mutableSetOf<WebAppActivity>()
        try {
            reminder()
            val first = resumed(owner.row).also { opened.add(it) }
            val taskId = onMain { first.taskId }
            val tasks = checkNotNull(context.getSystemService(android.app.ActivityManager::class.java))
            await("reminder opens a visible task") {
                tasks.appTasks.map { it.taskInfo }.firstOrNull {
                    it.taskId == taskId && it.baseIntent.flags and Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS == 0
                }
            }
            switchFrom(first)
            assertEquals(taskId, resumed(sibling).also { opened.add(it) }.taskId)
            reminder()
            val returned = resumed(owner.row).also { opened.add(it) }
            assertEquals(taskId, returned.taskId)
            switchFrom(returned)
            val second = resumed(sibling).also { opened.add(it) }
            assertEquals(taskId, second.taskId)
            await("the sibling sign-in form") {
                onMain { second.webViewForTesting?.takeIf { it.title == START_TITLE } }
            }
            onMain { second.onBackPressedDispatcher.onBackPressed() }
            val options = awaitRecovery(sibling, WebHome.RecoveryReason.SIGN_IN)
            onMain { assertTrue(options.findViewById<View>(R.id.web_recovery_retry).performClick()) }
            assertTrue("Sign in must preserve the sibling form in a shared task", resumed(sibling) === second)
        } finally {
            onMain { opened.filterNot { it.isDestroyed }.forEach { it.finish() } }
            instrumentation.waitForIdleSync()
        }
    }

    internal fun replaceReminderAccount(row: ExactAccountIdentity) {
        removeAccountAndWait(Account(row.name, row.type))
        addAccount(row.name, "new-reminder-row", HOSTED_SERVER, optIn = false)
    }

    @Test
    fun reminderBridgeBindsTheLeaseAndWipesTheEncryptedScheduleOnLogout() {
        val owner = newReminderOwner() ?: return
        val account = Account(owner.row.name, owner.row.type)
        val type = SystemSyncPolicy.Type.CALENDAR
        withHomeFixture {
            launchWebHome(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                fun read() = settingsCommand(scenario, "readReminders", """{"takeRoute":false}""").getJSONObject("result")
                // A calendar kept only here rings without being asked for, until the person turns it off.
                assertTrue(read().getBoolean("enabled"))
                assertTrue(settingsCommand(scenario, "setReminders", """{"enabled":false}""").getBoolean("ok"))
                assertFalse(read().getBoolean("enabled"))
                assertTrue(settingsCommand(scenario, "setReminders", """{"enabled":true}""").getBoolean("ok"))
                val id = checkNotNull(owner.installation(context))
                try {
                    val revision = read().getString("calendar")
                    assertTrue(revision.isNotBlank())
                    val channel = checkNotNull(context.getSystemService(android.app.NotificationManager::class.java))
                        .getNotificationChannel(ReminderDelivery.CHANNEL)
                    checkNotNull(channel)
                    val secret = android.app.Notification.VISIBILITY_SECRET
                    assertEquals(secret, ReminderDelivery.channel(context).lockscreenVisibility)
                    val entry = ReminderEntry("item", "slot", 0, "Private fixture")
                    val notification = ReminderDelivery.notification(context, id, type, entry)
                    assertEquals(secret, notification.visibility)
                    assertNull(notification.publicVersion)
                    val spec = ReminderStorage.keySpec("fixture")
                    assertFalse(spec.isUserAuthenticationRequired)
                    assertFalse(spec.isUnlockedDeviceRequired)
                    val storage = ReminderStorage(context, id, type.name)
                    val file = java.io.File(context.noBackupFilesDir, "reminders-v1-$id-CALENDAR")
                    val begin = """{"type":"calendar","revision":"$revision","item":"","count":1,"limited":false}"""
                    // Both requests enter on one main-thread turn, before either can reply.
                    val replies = CountDownLatch(2)
                    val status = AtomicReference<JSONObject?>()
                    val batch = AtomicReference<JSONObject?>()
                    scenario.onActivity { activity ->
                        val bridge = ReminderBridge(activity, owner.profile)
                        fun send(operation: String, args: String, target: AtomicReference<JSONObject?>) {
                            val message = settingsMessage(UUID.randomUUID().toString(), operation, args)
                            bridge.run(owner.row, checkNotNull(WebSettingsProtocol.decode(message)?.second), { true }) { value, _ ->
                                target.set(value)
                                replies.countDown()
                            }
                        }
                        send("readReminders", """{"takeRoute":false}""", status)
                        send("beginReminders", begin, batch)
                    }
                    assertTrue(replies.await(10, TimeUnit.SECONDS))
                    assertTrue(checkNotNull(status.get()).getBoolean("enabled"))
                    assertTrue(checkNotNull(batch.get()).has("lease"))
                    fun lease() = settingsCommand(scenario, "beginReminders", begin).getJSONObject("result").getString("lease")
                    val old = lease()
                    val current = lease()
                    val key = "a".repeat(64)
                    val at = System.currentTimeMillis() + 120000
                    fun stage(token: String) = settingsCommand(scenario, "stageReminder",
                        """{"lease":"$token","index":0,"item":"$key","slot":"$key","title":"Private fixture","at":$at,"wall":"","offset":0}""")
                    assertFalse(stage(old).getBoolean("ok"))
                    assertTrue(stage(current).getBoolean("ok"))
                    val commit = """{"lease":"$current"}"""
                    assertTrue(settingsCommand(scenario, "commitReminders", commit).getBoolean("ok"))
                    assertFalse(settingsCommand(scenario, "commitReminders", commit).getBoolean("ok"))
                    assertEquals("Private fixture", storage.read()?.entries?.single()?.title)
                    assertFalse(file.readBytes().toString(Charsets.UTF_8).contains("Private fixture"))
                    val pending = lease()
                    assertTrue(settingsCommand(scenario, "revokeReminders").getBoolean("ok"))
                    assertFalse(stage(pending).getBoolean("ok"))
                    assertNull(owner.installation(context))
                    assertFalse(file.exists())
                    assertFalse(java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
                        .containsAlias("reminders-v1-$id"))
                } finally {
                    ReminderDelivery.disable(context, owner)
                }
            }
        }
    }

    @Test
    fun settingsChannelWaitsForLocalCommitAndRejectsAnOpenSchema() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-schema")
        val sibling = addHostedAccount("channel-sibling")
        for (row in listOf(account, sibling)) assertEquals(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy(context)
            .setMode(row, identity(row).creationId, SystemSyncPolicy.Type.CALENDAR, SystemSyncPolicy.Mode.BOTH))
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertEquals("unavailable", settingsCommand(scenario, "readPresentation").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "readDeviceSettings").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "syncAll").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "openSyncOverview").getString("error"))
            // Next's login router changes the URL without replacing the verified login document.
            evaluate(scenario, "history.replaceState(null, '', '/calendar/'); true")
            await("the same-document Calendar route can read presentation") {
                settingsCommand(scenario, "readPresentation").takeIf { it.optBoolean("ok") }
            }
            awaitPage(scenario, START_TITLE)
            assertEquals("unavailable", settingsCommand(scenario, "readDeviceSettings").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "readSystemSync",
                """{"type":"calendar","offset":0,"revision":0}""").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "syncSystemType", """{"type":"calendar"}""").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "syncAll", """{"account":"sibling"}""").getString("error"))
            assertTrue(settingsCommand(scenario, "syncAll").getBoolean("ok"))
            // Older pages cannot reopen the standalone dashboard, even from a verified document.
            assertEquals("unavailable", settingsCommand(scenario, "openSyncOverview").getString("error"))
            val finished = AtomicReference<(() -> Unit)?>()
            val holding = AtomicBoolean(true)
            scenario.onActivity { activity ->
                val view = checkNotNull(activity.webViewForTesting)
                val fixture = SettingsClientFixture(view.webViewClient)
                val settingsUrl = "$ORIGIN/settings/android/"
                // Exercise the ready-to-draw fallback even when the early commit callback is missed.
                fixture.onCommit = { webView, url ->
                    if (url != settingsUrl) fixture.delegate.onPageCommitVisible(webView, url)
                }
                fixture.onFinish = { webView, url ->
                    if (holding.get() && url == settingsUrl)
                        finished.set { fixture.delegate.onPageFinished(webView, url) }
                    else fixture.delegate.onPageFinished(webView, url)
                }
                view.webViewClient = fixture
                view.loadUrl(settingsUrl)
            }
            awaitPage(scenario, SETTINGS_TITLE)
            val release = await("the real main-frame finish held by the test") { finished.get() }
            assertEquals("unavailable", settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getString("error"))
            assertFalse(AccountSettings.notesEnabled(manager, account))
            scenario.onActivity {
                holding.set(false)
                release()
            }
            awaitSettings(scenario)
            val id = UUID.randomUUID().toString()
            fun accepts(operation: String, args: String) =
                WebSettingsProtocol.decode(settingsMessage(id, operation, args))?.second != null
            assertTrue(accepts("readTransfers", """{"offset":0}"""))
            assertFalse(accepts("readTransfers", """{"offset":-1}"""))
            assertTrue(accepts("importCollection", """{"type":"contacts","uid":"book_1","offset":0,"id":"","file":true}"""))
            assertFalse(accepts("importCollection", """{"type":"calendar"}"""))
            assertFalse(accepts("importCollection", """{"type":"tasks","uid":"../file"}"""))
            assertFalse(accepts("exportData", """{"type":"notes","uid":"notebook"}"""))
            assertFalse(accepts("exportData", """{"type":"zip","uid":"book_1"}"""))
            assertFalse(accepts("exportData", """{"type":"zip","uri":"other"}"""))
            assertTrue(accepts("exportData", """{"type":"zip"}"""))
            val synced = SyncStatusStore.Status(lastSuccessAt = 1L, lastTerminalResult = SyncStatusStore.TerminalResult.SUCCESS)
            assertTrue(WebTransfers.complete(synced))
            assertFalse(WebTransfers.complete(synced.copy(activeAttemptId = "sync")))
            assertFalse(WebTransfers.complete(synced.copy(latestGenerationIncomplete = true)))
            assertFalse(WebTransfers.complete(synced.copy(structuralStorageFailure = true)))
            assertFalse(WebTransfers.complete(synced.copy(lastTerminalResult = SyncStatusStore.TerminalResult.FAILURE)))
            val duplicate = settingsMessage(id, "setNotesEnabled", """{"enabled":true,"enabled":false}""")
            assertNull(WebSettingsProtocol.decode(duplicate))
            assertEquals("unavailable", settingsCommand(scenario, "refreshAfterInvitation").getString("error"))
            assertNull(WebSettingsProtocol.decode(settingsMessage(id, "refreshAfterInvitation", """{"account":"other"}"""))?.second)
            assertNull(WebSettingsProtocol.decode(settingsMessage(id, "readDeviceSettings", "{}") + " ".repeat(4096)))
            assertNull(WebSettingsProtocol.decode(settingsMessage(id, "setNotesEnabled", """{"enabled":TRUE}""")))
            assertEquals("invalid", settingsCommand(scenario, "setNotesEnabled", """{"enabled":"true"}""").getString("error"))
            assertEquals("invalid", settingsCommand(scenario, "setNotesEnabled", """{"enabled":true,"account":"sibling"}""").getString("error"))
            assertEquals("invalid", settingsCommand(scenario, "openArbitraryIntent").getString("error"))
            val page = """{"type":"calendar","offset":0,"revision":0}"""
            assertEquals("invalid", settingsCommand(scenario, "readSystemSync",
                """{"type":"notes","offset":0,"revision":0}""").getString("error"))
            assertEquals("invalid", settingsCommand(scenario, "readSystemSync",
                """{"type":"calendar","offset":-1,"revision":0}""").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "readSystemSync", page).getString("error"))
            assertSystemSyncModeReadback(scenario, account, sibling)
            assertTrue(settingsCommand(scenario, "readBirthdaysState").getJSONObject("result").isNull("enabled"))
            // Faster calendar updates exist on self-hosted servers only.
            val wake = settingsCommand(scenario, "readCalendarWake").getJSONObject("result")
            assertFalse(wake.getBoolean("visible"))
            assertEquals(1, wake.length())
            assertTrue(settingsCommand(scenario, "readAccountSettings").getJSONObject("result").getBoolean("hosted"))
            assertEquals("failed", settingsCommand(scenario, "setBirthdaysEnabled", """{"enabled":true}""").getString("error"))
            assertFalse(AccountSettings.notesEnabled(manager, account))
            assertTrue(settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getBoolean("ok"))
            assertTrue(settingsCommand(scenario, "readAccountSettings").getJSONObject("result").getBoolean("notesEnabled"))
            assertTrue(AccountSettings.notesEnabled(manager, account))
            assertFalse(AccountSettings.notesEnabled(manager, sibling))
            evaluate(scenario, "history.pushState(null, '', '/calendar/'); true")
            await("the WebView reports the new same-document route") {
                url(scenario)?.takeIf { it == "$ORIGIN/calendar/" }
            }
            val presentation = settingsCommand(scenario, "readPresentation").getJSONObject("result")
            assertFalse(presentation.getBoolean("calendar"))
            assertFalse("contacts use the phone's app by default", presentation.getBoolean("contacts"))
            assertTrue("tasks stay here without a task app", presentation.getBoolean("tasks"))
            assertEquals("unavailable", settingsCommand(scenario, "syncSystemType", """{"type":"contacts"}""").getString("error"))
            assertEquals("unavailable", settingsCommand(scenario, "openSystemApp", """{"type":"tasks"}""").getString("error"))
            withHomeFixture(load = {
                AccountInfo().apply {
                    caldav = homeService(CollectionInfo.Type.CALENDAR).apply {
                        val sample = requireNotNull(infos).single()
                        infos = List(5) {
                            sample.copy(uid = "hidden-$it", displayName = "Calendar $it",
                                color = if (it == 0) 0x8001ABEF.toInt() else null,
                                itemCount = if (it == 0) 0 else null)
                        }
                    }
                    carddav = homeService(CollectionInfo.Type.ADDRESS_BOOK)
                }
            }) {
                val snapshot = await("the Calendar snapshot") {
                    settingsCommand(scenario, "readSystemSync", page).getJSONObject("result")
                        .takeIf { it.optInt("total") == 5 }
                }
                val navigation = settingsCommand(scenario, "readNavigation").getJSONObject("result")
                val calendar = navigation.getJSONObject("calendar")
                assertEquals("androidOnly", calendar.getString("mode"))
                assertEquals(snapshot.getString("label"), calendar.getString("label"))
                assertEquals(2, calendar.length())
                val tasks = navigation.getJSONObject("tasks")
                assertEquals("without a task app the menu shows SilentSuite's own state", "webOnly", tasks.getString("mode"))
                assertFalse(tasks.has("label"))
                assertEquals("calendar", snapshot.getString("type"))
                assertTrue(snapshot.getLong("lastSuccessAt") > 0)
                val collections = snapshot.getJSONArray("collections")
                // The page opens a collection's details by the id its own session already lists.
                assertEquals("hidden-0", collections.getJSONObject(0).getString("uid"))
                assertEquals(4, collections.length())
                assertEquals("#01ABEF", collections.getJSONObject(0).getString("color"))
                assertEquals(0, collections.getJSONObject(0).getInt("itemCount"))
                assertFalse(collections.getJSONObject(1).has("color"))
                assertFalse(collections.getJSONObject(1).has("itemCount"))
                val next = JSONObject(page).put("offset", 4).put("revision", snapshot.getLong("revision"))
                val more = settingsCommand(scenario, "readSystemSync", next.toString()).getJSONObject("result")
                if (more.getInt("revision") == snapshot.getInt("revision")) {
                    assertEquals("Calendar 4", more.getJSONArray("collections").getJSONObject(0).getString("name"))
                } else assertEquals(0, more.getInt("offset"))
            }
            assertEquals("unavailable", settingsCommand(scenario, "setNotesEnabled", """{"enabled":false}""").getString("error"))
            assertTrue(AccountSettings.notesEnabled(manager, account))
        }
    }

    @Test
    fun settingsChannelRefusesBirthdaysChangesWhileContactsIsPausedOrEnabling() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-birthdays")
        val row = identity(account)
        val fake = FakeEtebaseServer(HOSTED_SERVER)
        val username = "channel-birthdays"
        val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val server = com.etebase.client.Account.signup(
            client, User(username, "$username@example.invalid"), "stand-in-server-only")
        val colMgr = server.collectionManager
        val active = """{"type":"silentsuite.birthdays","v":1,"state":"active"}"""
        val retired = """{"type":"silentsuite.birthdays","v":1,"state":"retired"}"""
        val calendar = colMgr.create(Constants.ETEBASE_TYPE_CALENDAR, ItemMetadata().apply { name = "Birthdays" }, active)
        colMgr.upload(calendar)
        fake.setMembers(calendar.uid, listOf(username to 1L))

        val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
        val previousInterceptor = HttpClient.testInterceptor
        try {
            SystemSyncPolicy.permissionGrantedForTesting = { false }
            HttpClient.testInterceptor = fake
            AccountSettings(context, account).apply {
                username(username)
                etebaseSession = server.save(null)
            }
            val policy = SystemSyncPolicy(context)
            val contacts = SystemSyncPolicy.Type.CONTACTS
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                fun assertState(enabled: Boolean, blockedBy: String?) {
                    val state = settingsCommand(scenario, "readBirthdaysState").getJSONObject("result")
                    assertEquals(enabled, state.getBoolean("enabled"))
                    if (blockedBy == null) assertTrue(state.isNull("blockedBy"))
                    else assertEquals(blockedBy, state.getString("blockedBy"))
                }
                fun assertRefusal(enabled: Boolean, code: String, marker: String) {
                    val requestCount = fake.requests.size
                    val uploads = fake.uploadDeps.size
                    val reply = settingsCommand(scenario, "setBirthdaysEnabled", """{"enabled":$enabled}""")
                    assertEquals(code, reply.getString("error"))
                    assertEquals(setOf("version", "id", "ok", "error"), reply.keys().asSequence().toSet())
                    assertEquals("a refusal skips both the write and its verification read", requestCount, fake.requests.size)
                    assertEquals(marker, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
                    assertEquals(uploads, fake.uploadDeps.size)
                }

                assertState(enabled = true, blockedBy = null)
                policy.setMode(account, row.creationId, contacts, SystemSyncPolicy.Mode.WEB_ONLY)
                await("Contacts pause settles") {
                    true.takeIf { policy.reconcile(account, row.creationId, contacts) == SystemSyncPolicy.Result.APPLIED }
                }
                assertRefusal(false, "contactsSyncPaused", active)
                assertState(enabled = true, blockedBy = "contactsSyncPaused")

                colMgr.upload(colMgr.fetch(calendar.uid).also { it.setContent(retired) })
                assertEquals(SystemSyncPolicy.Result.WAITING,
                    policy.setMode(account, row.creationId, contacts, SystemSyncPolicy.Mode.BOTH))
                assertState(enabled = false, blockedBy = "contactsSyncEnabling")
                assertRefusal(true, "contactsSyncEnabling", retired)
            }
        } finally {
            HttpClient.testInterceptor = previousInterceptor
            SystemSyncPolicy.permissionGrantedForTesting = previousPermission
        }
    }

    private fun assertSystemSyncModeReadback(scenario: ActivityScenario<WebAppActivity>, account: Account, sibling: Account) {
        fun calendar() = settingsCommand(scenario, "readAccountSettings").getJSONObject("result")
            .getJSONObject("integrations").getJSONObject("calendar")
        fun set(mode: String, confirm: Boolean = true): JSONObject {
            val id = postSettings(scenario, "setSystemSync", """{"type":"calendar","mode":"$mode"}""")
            onView(withId(if (confirm) android.R.id.button1 else android.R.id.button2))
                .inRoot(isDialog()).perform(click())
            return awaitSettingsReply(scenario, id)
        }

        assertEquals("both", calendar().getString("mode"))
        assertEquals("cancelled", set("webOnly", confirm = false).getString("error"))
        assertEquals("both", calendar().getString("mode"))
        // Any stored mode checks the adapter, which the fixture keeps unsyncable. Without one, the held run may start.
        assertTrue(AccountSettings.writeVerified(manager, account, SystemSyncPolicy.KEY, null))
        assertEquals("androidOnly", calendar().getString("mode"))
        val policy = SystemSyncPolicy(context)
        val entered = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val heldRun = FutureTask<Unit> {
            check(policy.begin(account, CalendarContract.AUTHORITY, Bundle()))
            try {
                entered.countDown()
                check(finish.await(45, TimeUnit.SECONDS))
            } finally {
                SystemSyncPolicy.end()
            }
        }
        val thread = Thread(heldRun, "settings-channel-held-calendar")
        thread.start()
        try {
            assertTrue(entered.await(10, TimeUnit.SECONDS))
            // The first WAITING persisted the pause. The client can re-read the new mode.
            assertTrue(set("webOnly").getBoolean("ok"))
            val paused = calendar()
            assertEquals("webOnly", paused.getString("mode"))
            assertEquals("waiting", paused.getString("availability"))
            assertFalse(paused.getBoolean("automatic"))
            // This WAITING precedes any write of the re-enable choice.
            assertEquals("failed", set("androidOnly").getString("error"))
            assertEquals("webOnly", calendar().getString("mode"))
            val generation = identity(account).creationId
            val startingInterval = requireNotNull(policy.read(account, generation)).interval
            val seconds = if (startingInterval == 900L) 1800L else 900L
            val intervalReply = settingsCommand(scenario, "setSyncInterval", """{"seconds":$seconds}""")
            assertTrue(intervalReply.getBoolean("ok"))
            assertEquals(seconds, requireNotNull(policy.read(account, generation)).interval)
            assertEquals(seconds, settingsCommand(scenario, "readAccountSettings").getJSONObject("result").getLong("syncInterval"))
        } finally {
            finish.countDown()
            heldRun.get(10, TimeUnit.SECONDS)
            thread.join(10_000)
        }
        assertTrue(set("androidOnly").getBoolean("ok"))
        assertEquals("androidOnly", calendar().getString("mode"))
        val other = requireNotNull(policy.read(sibling, identity(sibling).creationId))
        assertEquals(SystemSyncPolicy.Mode.BOTH, other.types.getValue(SystemSyncPolicy.Type.CALENDAR).mode)
    }

    @Test
    fun settingsChannelRefusesUnverifiedMainDocumentsRedirectsAndLocalErrors() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-main")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            loadSettings(scenario)
            val settingsUrl = "$ORIGIN/settings/android/"
            val unverifiedUrl = "$settingsUrl?unverified-fixture"
            scenario.onActivity { activity ->
                val view = checkNotNull(activity.webViewForTesting)
                view.webViewClient = SettingsClientFixture(view.webViewClient).apply {
                    unverifiedDocument = unverifiedUrl
                }
                view.loadUrl(unverifiedUrl)
            }
            await("a same-origin document that did not come from APK interception") {
                true.takeIf { evaluateOrNull(scenario, "document.title") == "unverified document" }
            }
            assertEquals("unavailable",
                settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getString("error"))
            loadSettings(scenario)

            val certificate = HeldCertificate.Builder().commonName("127.0.0.1")
                .addSubjectAlternativeName("127.0.0.1").build()
            val tls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
            MockWebServer().use { server ->
                server.useHttps(tls.sslSocketFactory(), false)
                server.start(InetAddress.getByName("127.0.0.1"), 0)
                server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", settingsUrl))
                val loopback = "https://127.0.0.1:${server.port}/redirect"
                val refused = AtomicReference<Boolean?>()
                scenario.onActivity { activity ->
                    val view = checkNotNull(activity.webViewForTesting)
                    view.webViewClient = SettingsClientFixture(view.webViewClient).apply {
                        redirectFrom = loopback
                        redirectTo = settingsUrl
                        redirectCertificate = certificate.certificate.encoded
                        redirectRefused = { refused.set(it) }
                    }
                    view.loadUrl(loopback)
                }
                assertTrue("the real main-frame redirect was refused", await("the loopback redirect decision") { refused.get() })
                assertEquals(1, server.requestCount)
            }

            scenario.onActivity { checkNotNull(it.webViewForTesting).loadUrl("$ORIGIN/never-bundled/") }
            awaitPage(scenario, NOT_FOUND_TITLE)
            assertSettingsWriteRefused(scenario)
            assertFalse(AccountSettings.notesEnabled(manager, account))
            loadSettings(scenario)
            assertTrue(settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getBoolean("ok"))
        }
    }

    @Test
    fun settingsChannelRefusesTheDebugAliasSubframesAndWorkersWithAppRequestsHandledLocally() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-frames")
        val seen = CopyOnWriteArrayList<Pair<String, Boolean>>()
        WebAppActivity.requestObserverForTesting = { uri, network ->
            if (uri.host == "app.silentsuite.io") seen.add(uri.path.orEmpty() to network)
        }
        val alias = WebAppActivity.newIntent(context, account, identity(account).creationId)
            .setClassName(context, "io.silentsuite.sync.ui.webapp.DebugWebAppActivity")
        ActivityScenario.launch<WebAppActivity>(alias).use { scenario ->
            awaitPage(scenario, START_TITLE)
            navigateToSettings(scenario)
            assertEquals("undefined", evaluate(scenario, "typeof window.silentSuiteAndroidSettings"))
        }
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            loadSettings(scenario)
            scenario.onActivity { activity ->
                val view = checkNotNull(activity.webViewForTesting)
                view.webViewClient = SettingsClientFixture(view.webViewClient).apply { allowFixtureFrame = true }
            }
            val raw = settingsMessage(UUID.randomUUID().toString(), "setNotesEnabled", """{"enabled":true}""")
            evaluate(scenario, """
                (() => {
                    window.addEventListener('message', e => { window.fixtureFrameStatus = e.data })
                    const frame = document.createElement('iframe')
                    frame.id = 'channel-test-frame'
                    frame.onload = () => frame.contentWindow.postMessage(${JSONObject.quote(raw)}, location.origin)
                    frame.src = '/settings/channel-test-frame.html'
                    document.body.appendChild(frame)
                    const workerUrl = URL.createObjectURL(new Blob(
                        ['postMessage(typeof self.silentSuiteAndroidSettings)'], {type: 'text/javascript'}))
                    const worker = new Worker(workerUrl)
                    worker.onmessage = e => { window.fixtureWorkerStatus = e.data; worker.terminate(); URL.revokeObjectURL(workerUrl) }
                    fetch('/not-in-the-bundle').then(r => { window.fixtureMissingStatus = r.status })
                    return true
                })()
            """.trimIndent())
            val frameStatus = await("same-origin subframe attempts its own channel call") {
                evaluateOrNull(scenario, "window.fixtureFrameStatus") as? String
            }
            assertTrue(frameStatus in setOf("posted from frame", "no frame port"))
            assertEquals("undefined", await("worker has no port") {
                evaluateOrNull(scenario, "window.fixtureWorkerStatus") as? String
            })
            assertEquals(404, await("unknown app-origin resource returned locally") {
                evaluateOrNull(scenario, "window.fixtureMissingStatus") as? Int
            })
            assertFalse(settingsCommand(scenario, "readAccountSettings").getJSONObject("result").getBoolean("notesEnabled"))
            assertNull(evaluate(scenario, "document.getElementById('channel-test-frame').contentWindow.fixtureFrameReply"))
        }
        assertTrue(seen.any { it.first == "/settings/android/" })
        assertTrue(seen.any { it.first == "/settings/channel-test-frame.html" })
        assertTrue(seen.any { it.first == "/not-in-the-bundle" })
        assertFalse("normal app-origin page, resource and frame loads must be handled locally", seen.any { it.second })
    }

    @Test
    fun settingsChannelConfirmsTheExactProxyEndpointBeforeSaving() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-proxy")
        val prefs = AppPreferences(context)
        val previous = Triple(prefs.overrideProxy, prefs.proxyHost, prefs.proxyPort)
        val args = """{"enabled":true,"endpoint":{"host":"proxy-settings.invalid","port":4429}}"""
        try {
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                assertEquals("invalid", settingsCommand(scenario, "setNativeProxy",
                    """{"enabled":true,"endpoint":{"host":"https://proxy-settings.invalid","port":4429}}""").getString("error"))
                val cancelled = postSettings(scenario, "setNativeProxy", args)
                val message = context.getString(R.string.web_settings_device_scope) + "\n\n" +
                    context.getString(R.string.web_settings_proxy_endpoint, "proxy-settings.invalid", 4429)
                onView(withText(message)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertTrue(view.isShown)
                }
                onView(withId(android.R.id.button2)).inRoot(isDialog()).perform(click())
                assertEquals("cancelled", awaitSettingsReply(scenario, cancelled).getString("error"))
                assertEquals(previous, Triple(prefs.overrideProxy, prefs.proxyHost, prefs.proxyPort))

                val accepted = postSettings(scenario, "setNativeProxy", args)
                onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
                assertTrue(awaitSettingsReply(scenario, accepted).getBoolean("ok"))
                assertEquals(Triple(true, "proxy-settings.invalid", 4429), Triple(prefs.overrideProxy, prefs.proxyHost, prefs.proxyPort))
                val snapshot = settingsCommand(scenario, "readDeviceSettings").getJSONObject("result")
                assertTrue(snapshot.getBoolean("proxyConfigured"))
                assertFalse(snapshot.has("proxyHost"))
                assertFalse(snapshot.has("proxyPort"))
            }
        } finally {
            onMain {
                check(prefs.sharedPreferences.edit().putBoolean(AppPreferences.KEY_OVERRIDE_PROXY, previous.first)
                    .putString(AppPreferences.KEY_PROXY_HOST, previous.second)
                    .putInt(AppPreferences.KEY_PROXY_PORT, previous.third).commit())
            }
        }
    }

    @Test
    fun settingsChannelDoesNotReplyFromDestroyedThemeViewAndRefreshesOnResume() {
        // Android 12 and later send a second change with the first one, for the new system colours.
        val assetsPaths = 1 shl 31
        for (screen in listOf(WebAppActivity::class.java, WebSignInActivity::class.java))
            assertTrue(screen.simpleName, context.packageManager
                .getActivityInfo(android.content.ComponentName(context, screen), 0).configChanges and assetsPaths != 0)
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-theme")
        val prefs = AppPreferences(context)
        val previous = prefs.themeMode
        val previousDelegate = AppCompatDelegate.getDefaultNightMode()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val finished = CountDownLatch(1)
        val replies = CopyOnWriteArrayList<String>()
        try {
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                val oldView = AtomicReference<WebView>()
                val opposite = AtomicReference<String>()
                scenario.onActivity {
                    oldView.set(checkNotNull(it.webViewForTesting))
                    val night = it.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
                    opposite.set(if (night == Configuration.UI_MODE_NIGHT_YES) "light" else "dark")
                }
                assertTrue(settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getBoolean("ok"))
                WebSettingsChannel.replyObserverForTesting = { replies.add(it) }
                WebSettingsActions.beforeAccountReadForTesting = {
                    entered.countDown()
                    try { release.await(30, TimeUnit.SECONDS) } finally { finished.countDown() }
                }
                val heldId = postSettings(scenario, "readAccountSettings")
                assertTrue(entered.await(15, TimeUnit.SECONDS))
                evaluate(scenario, "window.unsavedForm = 'kept'; true")
                assertTrue(settingsCommand(scenario, "setTheme", """{"mode":"${opposite.get()}"}""").getBoolean("ok"))
                val dark = opposite.get() == "dark"
                await("the open page follows the new theme without a reload") {
                    true.takeIf { evaluateOrNull(scenario,
                        "window.unsavedForm === 'kept' && matchMedia('(prefers-color-scheme: dark)').matches === $dark") == true }
                }
                scenario.onActivity { activity ->
                    assertSame(oldView.get(), activity.webViewForTesting)
                    val large = Configuration(activity.resources.configuration).apply { fontScale = 1.5f }
                    @Suppress("DEPRECATION")
                    activity.resources.updateConfiguration(large, activity.resources.displayMetrics)
                    activity.onConfigurationChanged(large)
                    assertEquals(150, oldView.get().settings.textZoom)
                }
                assertEquals("kept", evaluate(scenario, "window.unsavedForm"))
                scenario.recreate()
                await("recreation destroys the previous WebView") {
                    var replaced = false
                    scenario.onActivity { replaced = it.webViewForTesting?.let { view -> view !== oldView.get() } == true }
                    true.takeIf { replaced }
                }
                WebSettingsActions.beforeAccountReadForTesting = null
                release.countDown()
                assertTrue(finished.await(15, TimeUnit.SECONDS))
                awaitPage(scenario, SETTINGS_TITLE)
                val snapshot = awaitSettings(scenario)
                assertEquals(opposite.get(), snapshot.getString("theme"))
                assertTrue(settingsCommand(scenario, "readAccountSettings").getJSONObject("result").getBoolean("notesEnabled"))
                assertFalse("the old document receives no reply", heldId in replies)
                evaluate(scenario, "window.addEventListener('focus', e => { if (!e.isTrusted) window.fixtureRefresh = true }); true")
                scenario.moveToState(Lifecycle.State.STARTED)
                scenario.moveToState(Lifecycle.State.RESUMED)
                await("resume asks the web Settings client for a fresh read") {
                    true.takeIf { evaluateOrNull(scenario, "window.fixtureRefresh") == true }
                }
                checkAppLanguage(scenario)
            }
        } finally {
            WebSettingsActions.beforeAccountReadForTesting = null
            release.countDown()
            onMain { prefs.themeMode = previous; AppCompatDelegate.setDefaultNightMode(previousDelegate) }
        }
    }

    private fun checkAppLanguage(scenario: ActivityScenario<WebAppActivity>) {
        val original = onMain { AppCompatDelegate.getApplicationLocales() }
        val language = if (onMain { WebBundleResponses.languageMarker(context) }.contains(":de")) "en" else "de"
        val args = """{"language":"$language"}"""
        try {
            assertEquals("unavailable", settingsCommand(scenario, "setAppLanguage", args).getString("error"))
            evaluate(scenario, "history.replaceState(null, '', '/settings/android/#appearance'); true")
            await("the appearance topic") { url(scenario)?.takeIf { it.endsWith("#appearance") } }
            assertEquals("invalid", settingsCommand(scenario, "setAppLanguage", """{"language":"fr"}""").getString("error"))
            assertEquals(original, onMain { AppCompatDelegate.getApplicationLocales() })

            evaluate(scenario, "window.unsavedForm = 'kept'; addEventListener('androidlanguagechange', () => { window.languageTold = true }); true")
            assertTrue(settingsCommand(scenario, "setAppLanguage", args).getBoolean("ok"))
            await("the same open page in the chosen language") {
                true.takeIf { evaluateOrNull(scenario, "window.unsavedForm === 'kept' && window.languageTold === true && " +
                    "Array.from(document.childNodes).some(n => n.nodeType === 8 && n.data === 'android-web-language:$language')") == true }
            }
            awaitPage(scenario, SETTINGS_TITLE)
            assertEquals(language, onMain { AppCompatDelegate.getApplicationLocales().toLanguageTags() })
            assertEquals(language, awaitSettings(scenario).getString("appLanguage"))
            assertEquals("$ORIGIN/settings/android/#appearance", url(scenario))

            postSettings(scenario, "setAppLanguage", """{"language":"system"}""")
            await("Android follows the system again") {
                true.takeIf { onMain { AppCompatDelegate.getApplicationLocales().toLanguageTags().isEmpty() } }
            }
        } finally {
            onMain { AppCompatDelegate.setApplicationLocales(original) }
        }
    }

    @Test
    fun settingsChannelRemovalUsesTheExactNativeProfileChoice() {
        if (refusedByAWebViewWithoutSettingsChannel()) return
        val account = addHostedAccount("channel-removal")
        val sibling = addHostedAccount("channel-removal-sibling")
        val activeBefore = ActiveAccountManager.getActiveIdentity(context)
        try {
            launch(account).use { scenario ->
                awaitPage(scenario, START_TITLE)
                loadSettings(scenario)
                awaitSettings(scenario)
                val preview = settingsCommand(scenario, "readSignOutCount").getJSONObject("result")
                assertEquals(1, preview.length())
                assertTrue(preview.has("count") && (preview.isNull("count") || preview.getLong("count") >= 0))
                assertNull(onMain { DeviceSignOut.review(identity(account)) })
                assertNull(DeviceSignOut.readMarker(context))
                assertTrue(account in manager.getAccountsByType(App.accountType))
                // Fail after writing the marker but before clearing Notes or removing the account.
                val previous = CurrentAccountSignOutViewModel.seamsFactory
                CurrentAccountSignOutViewModel.seamsFactory = { app, exact, id ->
                    val real = AndroidCurrentAccountSignOut(app, exact, id)
                    object : CurrentAccountSignOutCoordinator.Seams by real {
                        override fun cancelSync(identity: Pair<String, String>) = error("stop before removal")
                    }
                }
                try {
                    val row = identity(account)
                    scenario.onActivity { activity ->
                        val profile = checkNotNull(WebCalendar.get().enabledProfile(row))
                        assertTrue(DeviceSignOut.open(activity, DeviceSignOut.Review(row, profile.name, 0L, null)))
                    }
                    val failed = awaitSignOutReview(account)
                    onView(withText(R.string.navigation_drawer_logout)).inRoot(isDialog()).perform(click())
                    await("failure after the sign-out marker") { true.takeIf { onMain { failed.showingRemovalFailure } } }
                    assertEquals(row, DeviceSignOut.readMarker(context)?.row)
                    onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                    await("web settings to resume after cancellation") {
                        true.takeIf { scenario.state == Lifecycle.State.RESUMED }
                    }
                    assertNull(DeviceSignOut.readMarker(context))
                    assertNull(onMain { DeviceSignOut.review(row) })
                    assertTrue(account in manager.getAccountsByType(App.accountType))
                    awaitSettings(scenario)
                } finally {
                    CurrentAccountSignOutViewModel.seamsFactory = previous
                }
                postSettings(scenario, "reviewRemoveAccount")
                val review = awaitSignOutReview(account)
                try {
                    assertEquals(identity(account), review.row)
                    // The one device sign-out question of this exact row; Cancel keeps everything.
                    onView(withText(R.string.account_delete_confirmation_title)).inRoot(isDialog()).check { view, missing ->
                        if (missing != null) throw missing
                        assertTrue(view.isShown)
                    }
                    assertTrue(onMain { WebCalendar.get().enabledProfile(identity(sibling)) != null })
                    onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
                    assertTrue(onMain { WebCalendar.get().enabledProfile(identity(account)) != null })
                    assertTrue(account in manager.getAccountsByType(App.accountType))
                } finally {
                    onMain { review.finish() }
                }
            }
        } finally {
            if (activeBefore != null) onMain { ActiveAccountManager.setActiveAccount(context, activeBefore) }
        }

        // A web sign-out can also start over a native overview. Exercise the successful
        // routing step with a real local removal and a sibling that chose web home.
        withHomeFixture {
            val row = identity(account)
            val next = identity(sibling)
            assertTrue(onMain { WebHome.setChoice(context, next, enabled = true) })
            context.startActivity(AccountActivity.newIntent(context, account, row.creationId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            val overview = awaitNativeDashboard(account)
            assertTrue(onMain { WebCalendar.get().open(overview, row) })
            val page = await("the page above the overview") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<WebAppActivity>().singleOrNull { it.matchesBoundRow(row) }
                }
            }
            // A removal refused in Android's own account settings leads to the same question.
            onMain {
                val offer = checkNotNull(WebCalendar.get().enabledProfile(row)).offer()
                page.startActivity(Intent(context, WebCalendarChoiceActivity::class.java)
                    .setData(Uri.parse("silentsuite-internal://web-calendar-choice/${offer.profileName}/" +
                        "${offer.generation}/${offer.keptCount}/2"))
                    .putExtra("accountType", row.type).putExtra("account", row.name)
                    .putExtra("creationId", row.creationId))
            }
            awaitSignOutReview(account)
            onView(withText(android.R.string.cancel)).inRoot(isDialog()).perform(click())
            await("the page after the cancelled sign-out") {
                onMain {
                    true.takeIf { page in ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED) }
                }
            }
            assertTrue(account in manager.getAccountsByType(App.accountType))
            onMain {
                val profile = checkNotNull(WebCalendar.get().enabledProfile(row))
                assertTrue(DeviceSignOut.open(page, DeviceSignOut.Review(row, profile.name, 0L, null)))
            }
            val question = awaitSignOutReview(account)
            onMain { DeviceSignOut.dropReview(row) }
            removeAccountAndWait(account)
            assertTrue(ActiveAccountManager.setActiveAccount(context, next))
            onMain { question.finishSignOut(CurrentAccountSignOutState.Complete(next)) }
            val home = await("the sibling's web home after removal") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<WebAppActivity>().singleOrNull { it.isHome && it.matchesBoundRow(next) }
                }
            }
            try {
                await("the removed account to leave Back history") {
                    onMain { true.takeIf { overview.isDestroyed && page.isDestroyed } }
                }
                assertEquals(next, ActiveAccountManager.getActiveIdentity(context))
            } finally {
                onMain { home.finish() }
            }
        }
    }

    @Test
    fun eachAccountHasItsOwnStorageAndOpeningOneKeepsTheOthers() {
        if (refusedByAWebViewWithoutProfiles()) return
        val first = addHostedAccount("storage-first")
        val second = addHostedAccount("storage-second")
        launch(first).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, null)
            store(scenario, "first")
        }
        launch(second).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, null)
            store(scenario, "second")
        }
        launch(first).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, "first")
        }
        launch(second).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, "second")
        }
    }

    @Test
    fun removingTheAccountOfAnOpenScreenClosesIt() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("removed")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            removeAccountAndWait(account)
            await("the screen to close after its account was removed") {
                if (scenario.state == Lifecycle.State.DESTROYED) true else null
            }
        }
    }

    @Test
    fun anAccountAddedAgainUnderItsOldNameStartsWithEmptyStorage() {
        if (refusedByAWebViewWithoutProfiles()) return
        val original = addHostedAccount("again", creationId = "first-row")
        launch(original).use { scenario ->
            awaitPage(scenario, START_TITLE)
            store(scenario, "original")
        }
        removeAccountAndWait(original)
        val offer = onMain {
            val calendar = WebCalendar.get()
            calendar.reconcileRows()
            calendar.records()!!.single { it.owner?.name == original.name }.offer()
        }
        val replacement = addAccount(original.name, "second-row", HOSTED_SERVER, optIn = false)
        val row = identity(replacement)
        assertEquals(original, replacement)
        // The private review can warn and record a deletion without creating a renderer.
        try {
            WebCalendar.webViewProviderOverride = false
            ActivityScenario.launch<HomeActivity>(HomeActivity.newKeptDataIntent(context, row, offer)).use {
                onView(withId(android.R.id.message)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertTrue((view as TextView).text.contains(context.getString(R.string.web_notes_delete_warning)))
                }
                onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertFalse(view.isShown)
                }
                onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
            }
            onMain {
                val deleted = WebCalendar.get().records()!!.single { offer.matches(it) }
                assertEquals(WebCalendarProfileState.DELETE, deleted.state)
            }
        } finally {
            WebCalendar.webViewProviderOverride = null
        }
        assertTrue(onMain { WebCalendar.get().enable(row) })
        launch(replacement).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, null)
        }
    }

    @Test
    fun launchesWithoutOneUsableHostedAccountShowTheMessageAndKeepRegisteredAccountsData() {
        if (refusedByAWebViewWithoutProfiles()) return
        val kept = addHostedAccount("kept")
        launch(kept).use { scenario ->
            awaitPage(scenario, START_TITLE)
            store(scenario, "kept")
        }

        val selfHosted = addAccount(uniqueName("self-hosted"), "self-hosted-row", "https://etebase.example.invalid/")
        launch(selfHosted).use { scenario -> assertShowsOnlyTheMessage(scenario, NEEDS_ACCOUNT) }

        val withoutCreationId = addAccount(uniqueName("no-creation-id"), null, HOSTED_SERVER)
        assertNull(manager.getUserData(withoutCreationId, AccountSettings.KEY_CREATION_ID))
        launch(withoutCreationId).use { scenario -> assertEquals(Lifecycle.State.DESTROYED, scenario.state) }

        launch(Account(uniqueName("never-added"), App.accountType)).use { scenario ->
            assertEquals(Lifecycle.State.DESTROYED, scenario.state)
        }

        // No refused launch touched stored web data: the registered account kept its own.
        launch(kept).use { scenario ->
            awaitPage(scenario, START_TITLE)
            assertStored(scenario, "kept")
        }
    }

    @Test
    fun recreationKeepsTheCurrentPageForTheSameAccount() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("recreation")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            evaluate(scenario, "location.href = '/calendar/'; 'asked'")
            awaitPage(scenario, SECOND_TITLE)

            for ((path, title) in listOf("calendar" to SECOND_TITLE, "tasks" to "fixture tasks", "contacts" to "fixture contacts")) {
                if (path != "calendar") {
                    evaluate(scenario, "location.href = '/$path/'; 'asked'")
                    awaitPage(scenario, title)
                }
                scenario.recreate()
                awaitPage(scenario, title)
                assertEquals("$ORIGIN/$path/", url(scenario))
            }
            var canGoBack = false
            scenario.onActivity { activity -> canGoBack = activity.webViewForTesting?.canGoBack() == true }
            assertTrue("The restored history still has the start page behind the current one", canGoBack)
        }
    }

    @Test
    fun settingsOptInAndDashboardEntryAreExactAccountScoped() {
        val account = addHostedAccount("settings", optIn = false)
        val sibling = addHostedAccount("settings-sibling", optIn = false)
        val profileSupport = onMain { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }
        assertCalendarEntry(account, visible = false)
        settings(account).use { scenario ->
            scenario.onActivity { activity ->
                val preference = calendarSwitch(activity)
                assertFalse(preference.isChecked)
                assertEquals(profileSupport, preference.isEnabled)
                if (profileSupport) {
                    preference.performClick()
                    assertTrue(preference.isChecked)
                } else {
                    assertEquals(NEEDS_NEWER_WEBVIEW, preference.summary.toString())
                }
            }
        }
        assertCalendarEntry(account, visible = profileSupport)
        assertCalendarEntry(sibling, visible = false)
        assertNull(manager.getUserData(sibling, AccountSettings.KEY_WEB_CALENDAR_ENABLED))
        if (profileSupport) {
            launch(account).use { awaitPage(it, START_TITLE) }
            launch(sibling).use { assertEquals(Lifecycle.State.DESTROYED, it.state) }
        }
    }

    @Test
    fun aBuildWithoutTheBundleDisablesTheSwitchAndDoesNotOpenAWebView() {
        val appAssets = WebAppActivity.assetsOverride
        WebAppActivity.assetsOverride = context.createPackageContext("android", 0).assets
        try {
            val row = addHostedAccount("no-bundle", optIn = false)
            settings(row).use { settings ->
                settings.onActivity {
                    val preference = calendarSwitch(it)
                    assertFalse(preference.isChecked)
                    assertFalse(preference.isEnabled)
                    assertEquals(it.getString(R.string.web_calendar_missing_bundle), preference.summary)
                }
            }
            launch(row).use { assertShowsOnlyTheMessage(it, context.getString(R.string.web_calendar_missing_bundle)) }
            assertNull(manager.getUserData(row, AccountSettings.KEY_WEB_CALENDAR_ENABLED))
        } finally {
            WebAppActivity.assetsOverride = appAssets
        }
    }

    @Test
    fun buildGateHidesEntryAndRejectsDirectAndRestoredLaunches() {
        val fresh = addHostedAccount("gate-fresh", optIn = false)
        val withProfile = onMain { WebCalendar.supportsProfiles() }
        val seeded = if (withProfile) addHostedAccount("gate-seeded") else null
        val accounts = listOfNotNull(fresh, seeded)

        WebHomeGateOverride.forceOff = true
        for (account in accounts) {
            val row = identity(account)
            settings(account).use { page ->
                page.onActivity { assertFalse(calendarSwitch(it).isVisible) }
            }
            assertCalendarEntry(account, visible = false)
            onMain {
                val calendar = WebCalendar.get()
                assertEquals(WebCalendar.Availability.BUILD_DISABLED, calendar.availability(row))
                assertFalse(calendar.enable(row))
                assertNull(calendar.enabledProfile(row))
            }
            launch(account).use { assertShowsOnlyTheMessage(it, context.getString(R.string.web_calendar_missing_bundle)) }
        }
        assertNull(manager.getUserData(fresh, AccountSettings.KEY_WEB_CALENDAR_ENABLED))

        if (seeded != null) {
            WebHomeGateOverride.forceOff = false
            launch(seeded).use { page ->
                awaitPage(page, START_TITLE)
                WebHomeGateOverride.forceOff = true
                page.recreate()
                assertShowsOnlyTheMessage(page, context.getString(R.string.web_calendar_missing_bundle))
            }
            onMain {
                assertEquals(WebCalendarProfileState.ACTIVE, WebCalendar.get().ownProfile(identity(seeded))?.state)
            }
        }
    }

    @Test
    fun buildGateStillAllowsConfirmedSignOutOfAnAccountWithLiveWebData() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("gate-sign-out")
        val row = identity(account)
        val profile = onMain {
            checkNotNull(WebCalendar.get().enabledProfile(row)).also {
                ProfileStore.getInstance().getOrCreateProfile(it.name)
            }
        }
        WebHomeGateOverride.forceOff = true

        withDashboard(account) { dashboard ->
            fun startSignOut() = dashboard.onActivity {
                val menu = it.findViewById<NavigationView>(R.id.nav_view).menu
                assertTrue(it.onNavigationItemSelected(menu.findItem(R.id.nav_logout)))
            }
            fun assertOpenUnavailable() {
                onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertEquals(View.GONE, checkNotNull(view).visibility)
                }
            }

            startSignOut()
            assertOpenUnavailable()
            onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
            assertEquals(row, identity(account))
            onMain {
                assertEquals(WebCalendarProfileState.ACTIVE, WebCalendar.get().ownProfile(row)?.state)
                assertFalse(WebCalendar.get().allowsRemoval(row))
            }

            startSignOut()
            assertOpenUnavailable()
            onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
            onMain {
                assertEquals(WebCalendarProfileState.DELETE,
                    WebCalendar.get().records()!!.single { it.name == profile.name }.state)
            }
            assertEquals(row, identity(account))
            onView(withText(R.string.navigation_drawer_logout)).inRoot(isDialog()).perform(click())
            await("the exact account to be removed") {
                Unit.takeIf { account !in manager.getAccountsByType(account.type) }
            }
        }
    }

    @Test
    fun cancelKeepsTheLiveViewAndDeleteRequiresANewGeneration() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("disable")
        val unrelated = addHostedAccount("disable-sibling", optIn = false)
        val row = identity(account)
        val original = onMain { checkNotNull(WebCalendar.get().enabledProfile(row)) }
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            store(page, "before-disable")
            // A second ActivityScenario launch clears the task. Open Settings from the live view instead.
            page.onActivity { it.startActivity(settingsIntent(account)) }
            val preferences = await("Settings to resume above the live web calendar") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<AppSettingsActivity>().singleOrNull()
                }
            }
            try {
                onMain { calendarSwitch(preferences).performClick() }
                removeAccountAndWait(unrelated)
                onMain {
                    WebCalendar.get().reconcileRows()
                    assertEquals(WebCalendarProfileState.ASKING_ACTIVE, WebCalendar.get().enabledProfile(row)?.state)
                }
                page.onActivity { assertTrue(it.webViewForTesting != null) }
                assertCalendarChoiceActions()
                onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
                onMain { assertEquals(original, WebCalendar.get().enabledProfile(row)) }
                onMain { calendarSwitch(preferences).performClick() }
                onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
                await("the deleted profile's view to close") {
                    true.takeIf { page.state == Lifecycle.State.DESTROYED }
                }
                onMain {
                    val calendar = WebCalendar.get()
                    assertNull(calendar.enabledProfile(row))
                    assertEquals(WebCalendarProfileState.DELETE,
                        calendar.records()!!.single { it.name == original.name }.state)
                    assertTrue(original.name in ProfileStore.getInstance().allProfileNames)
                }
                onMain { calendarSwitch(preferences).performClick() }
            } finally {
                onMain { preferences.finish() }
            }
        }
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            assertStored(page, null)
        }
        onMain { assertNotEquals(original.name, WebCalendar.get().enabledProfile(row)?.name) }
    }

    @Test
    fun readdedRowInThisProcessOffersKeptDataAndRejectsAStaleDelete() {
        if (refusedByAWebViewWithoutProfiles()) return
        val old = addHostedAccount("recover")
        val originalRow = identity(old)
        val staleLaunch = WebAppActivity.newIntent(context, old, originalRow.creationId)
        launch(old).use { page ->
            awaitPage(page, START_TITLE)
            store(page, "kept-data")
        }
        removeAccountAndWait(old)
        val different = addHostedAccount("different-address", optIn = false)
        settings(different).use { preferences ->
            preferences.onActivity {
                assertTrue(calendarSwitch(it).isEnabled)
                assertTrue(keptPreferences(it).isEmpty())
            }
        }
        val offer = onMain {
            WebCalendar.get().reconcileRows()
            WebCalendar.get().records()!!.single { it.owner == originalRow }.offer()
        }
        fun noticeFor(target: ExactAccountIdentity): Intent {
            val uri = Uri.Builder().scheme("silentsuite-internal").authority("web-calendar-choice")
                .appendPath(offer.profileName).appendPath(offer.generation.toString())
                .appendPath(offer.keptCount.toString()).appendPath("1").build()
            return Intent(context, WebCalendarChoiceActivity::class.java).setData(uri)
                .putExtra("accountType", target.type).putExtra("account", target.name)
                .putExtra("creationId", target.creationId)
        }
        fun checkDeleteOnlyNotice(target: ExactAccountIdentity) {
            ActivityScenario.launch<WebCalendarChoiceActivity>(noticeFor(target)).use {
                onView(withId(android.R.id.message)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertTrue((view as TextView).text.contains(originalRow.name))
                }
                onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).check { view, missing ->
                    if (missing != null) throw missing
                    assertEquals(View.GONE, checkNotNull(view).visibility)
                }
                onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).check(matches(isDisplayed()))
                onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
            }
            assertTrue(onMain {
                WebCalendar.get().records()!!.any { offer.matches(it) && it.state == WebCalendarProfileState.KEPT }
            })
        }
        checkDeleteOnlyNotice(originalRow)
        val selfHosted = addAccount(old.name, "self-hosted-row", "https://etebase.example.invalid/", optIn = false)
        settings(selfHosted).use { preferences ->
            preferences.onActivity {
                assertFalse(calendarSwitch(it).isEnabled)
                assertTrue(keptPreferences(it).isEmpty())
            }
        }
        checkDeleteOnlyNotice(identity(selfHosted))
        removeAccountAndWait(selfHosted)
        val replacement = addAccount(old.name, "replacement-row", HOSTED_SERVER, optIn = false)
        ActivityScenario.launch<WebAppActivity>(staleLaunch).use {
            assertEquals(Lifecycle.State.DESTROYED, it.state)
        }
        val row = identity(replacement)
        val review = HomeActivity.newKeptDataIntent(context, row, offer)
        withHomeFixture {
            val sibling = identity(different)
            assertTrue(ActiveAccountManager.setActiveAccount(context, sibling))
            for (invalid in listOf(
                HomeActivity.newKeptDataIntent(context, sibling, offer),
                HomeActivity.newKeptDataIntent(context, originalRow, offer),
                HomeActivity.newKeptDataIntent(context, row, offer.copy(keptCount = offer.keptCount + 1)),
                HomeActivity.newKeptDataIntent(context, row, offer.copy(generation = offer.generation + 1)),
            )) {
                ActivityScenario.launch<HomeActivity>(invalid).use { assertEquals(Lifecycle.State.DESTROYED, it.state) }
            }
            ActivityScenario.launch<WebCalendarChoiceActivity>(noticeFor(row)).use {
                await("the notification to open the private kept-data review") {
                    onMain {
                        ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                            .filterIsInstance<HomeActivity>().singleOrNull()
                    }
                }
                assertCalendarChoiceActions(kept = true)
                onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
            }
            ActivityScenario.launch<HomeActivity>(Intent(review)).use {
                assertCalendarChoiceActions(kept = true)
                onView(withId(R.id.web_calendar_choice_keep)).inRoot(isDialog()).perform(click())
            }
            ActivityScenario.launch<HomeActivity>(Intent(review)).use {
                onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).perform(click())
                onView(withId(android.R.id.button2)).inRoot(isDialog()).perform(click())
            }
            ActivityScenario.launch<HomeActivity>(Intent(review)).use {
                try {
                    check(AccountSettings.writeVerified(manager, replacement, AccountSettings.KEY_CREATION_ID, "another-row"))
                    onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
                } finally {
                    check(AccountSettings.writeVerified(manager, replacement, AccountSettings.KEY_CREATION_ID, row.creationId))
                }
            }
            assertEquals(sibling, ActiveAccountManager.getActiveIdentity(context))
            assertTrue(onMain { WebCalendar.get().canReviewKept(row, offer) })
            assertNull(manager.getUserData(replacement, AccountSettings.KEY_WEB_CALENDAR_ENABLED))
        }
        settings(replacement).use { preferences ->
            preferences.onActivity {
                assertFalse(calendarSwitch(it).isEnabled)
                keptPreferences(it).single().performClick()
            }
            await("the private kept-data review") {
                onMain {
                    ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                        .filterIsInstance<HomeActivity>().singleOrNull()
                }
            }
            assertCalendarChoiceActions(kept = true)
            onView(withId(R.id.web_calendar_choice_open)).inRoot(isDialog()).perform(click())
            onView(withId(android.R.id.button1)).inRoot(isDialog()).perform(click())
            onMain {
                val calendar = WebCalendar.get()
                assertEquals(offer.profileName, calendar.enabledProfile(identity(replacement))?.name)
                assertFalse(calendar.canReviewKept(row, offer))
                assertFalse(calendar.deleteKept(offer))
            }
            UiDevice.getInstance(instrumentation).pressBack()
        }
        launch(replacement).use { page ->
            awaitPage(page, START_TITLE)
            assertStored(page, "kept-data")
        }
    }

    @Test
    fun dashboardSignOutAsksAboutTheOpenCalendarBeforePendingNotesOrSyncCancellation() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("sign-out")
        val row = identity(account)
        val profile = onMain { checkNotNull(WebCalendar.get().enabledProfile(row)) }
        val notes = PendingNotesStore.forIdentity(context, row.type, row.name, row.creationId)
        assertTrue(notes.saveLocal("fixture-note", "b1", "r1", byteArrayOf(1, 2, 3, 4),
            isCreate = false, notebookCopy = ByteArray(4)) is PendingNotesStore.SaveOutcome.Saved)
        val pending = notes.unsynced()
        assertEquals(1, pending.count)

        val active = ActiveAccountManager.getActiveIdentity(context)
        val bootstrap = App.postLoginBootstrapSucceeded
        val factory = CurrentAccountSignOutViewModel.seamsFactory
        val notifications = context.getSharedPreferences("notification_permissions", Context.MODE_PRIVATE)
        val requested = "post_notifications_requested"
        val permissionMarker = notifications.all[requested] as? Boolean
        val cancellations = CopyOnWriteArrayList<Pair<String, String>>()
        CurrentAccountSignOutViewModel.seamsFactory = { appContext, exact, generation ->
            val android = AndroidCurrentAccountSignOut(appContext, exact, generation)
            object : CurrentAccountSignOutCoordinator.Seams by android {
                override fun cancelSync(identity: Pair<String, String>) {
                    cancellations += identity
                    android.cancelSync(identity)
                }
            }
        }
        try {
            App.postLoginBootstrapSucceeded = true
            NotificationUtils.markPermissionRequested(context)
            launch(account).use { page ->
                awaitPage(page, START_TITLE)
                page.onActivity { it.startActivity(AccountActivity.newIntent(context, account, row.creationId)) }
                val dashboard = await("the dashboard to resume above the live web calendar") {
                    onMain {
                        ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                            .filterIsInstance<AccountActivity>().singleOrNull()
                    }
                }
                try {
                    onMain {
                        val menu = dashboard.findViewById<NavigationView>(R.id.nav_view).menu
                        assertTrue(dashboard.onNavigationItemSelected(menu.findItem(R.id.nav_logout)))
                        assertEquals(WebCalendarProfileState.ASKING_ACTIVE, WebCalendar.get().enabledProfile(row)?.state)
                    }
                    page.onActivity { assertTrue(it.webViewForTesting != null) }
                    assertEquals(row, identity(account))
                    assertEquals(pending, notes.unsynced())
                    assertTrue(cancellations.isEmpty())

                    assertCalendarChoiceActions()
                    onView(withId(R.id.web_calendar_choice_delete)).inRoot(isDialog()).perform(click())
                    await("the calendar view to close") { true.takeIf { page.state == Lifecycle.State.DESTROYED } }
                    onMain {
                        assertEquals(WebCalendarProfileState.DELETE,
                            WebCalendar.get().records()!!.single { it.name == profile.name }.state)
                    }
                    awaitNotesDialog(dashboard, UnsyncedNotesSignOutPolicy.Step.COUNT)
                    onView(withText(R.string.notes_sign_out_without_syncing)).inRoot(isDialog()).perform(click())
                    assertEquals(row, identity(account))
                    assertEquals(pending, notes.unsynced())
                    assertTrue(cancellations.isEmpty())
                    awaitNotesDialog(dashboard, UnsyncedNotesSignOutPolicy.Step.DISCARD)
                    onView(withText(R.string.notes_discard_and_sign_out)).inRoot(isDialog()).perform(click())
                    await("sign-out to remove the account") {
                        true.takeIf { account !in manager.getAccountsByType(account.type) }
                    }
                    assertEquals(listOf(row.type to row.name), cancellations.toList())
                    await("sign-out to discard the pending Note") {
                        true.takeIf { !PendingNotesStore.forIdentity(context, row.type, row.name, row.creationId)
                            .unsynced().anything }
                    }
                } finally {
                    onMain { dashboard.finish() }
                }
            }
        } finally {
            CurrentAccountSignOutViewModel.seamsFactory = factory
            App.postLoginBootstrapSucceeded = bootstrap
            notifications.edit().apply {
                if (permissionMarker == null) remove(requested) else putBoolean(requested, permissionMarker)
            }.commit()
            if (active != null) ActiveAccountManager.setActiveAccount(context, active)
            else ActiveAccountManager.clearIfActive(context, row.name, row.creationId)
            if (account in manager.getAccountsByType(account.type)) notes.discardStore(pending)
        }
    }

    @Test
    fun systemAndSetupRemovalBothVetoBeforeDeletingTheProfileOrAccount() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("guard")
        val row = identity(account)
        val original = onMain { checkNotNull(WebCalendar.get().enabledProfile(row)) }
        val hold = PendingNotesStore.RemovalHold()
        try {
            assertFalse(GuardedRecoveryRemoval.allowsOnDevice(context, account, hold))
        } finally {
            hold.release()
        }
        val accepted = manager.removeAccount(account, null, null, null).getResult(20, TimeUnit.SECONDS)
        assertFalse(accepted.getBoolean(AccountManager.KEY_BOOLEAN_RESULT))
        assertTrue(account in manager.getAccountsByType(account.type))
        onMain { assertEquals(original, WebCalendar.get().enabledProfile(row)) }
        launch(account).use { awaitPage(it, START_TITLE) }
    }

    @Test
    fun setupRemovalAlreadyAdmittedKeepsTheProfileEnabledBeforeRemoval() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("guard-first", optIn = false)
        val row = identity(account)
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.RECOVERY_REQUIRED))
        val registry = AccountCreationRegistry.open(context)
        assertTrue(registry.prepare(AccountCreationRegistry.Record(row.name, row.creationId,
            AccountCreationRegistry.Phase.RECOVERY_REQUIRED, System.currentTimeMillis(), row.type)))
        val hook = GuardedRecoveryRemoval.afterGuardForTest
        val enabled = AtomicReference<Result<String>>()
        val cookie = "admitted-removal=kept"
        GuardedRecoveryRemoval.afterGuardForTest = {
            enabled.set(runCatching {
                val written = CountDownLatch(1)
                val accepted = AtomicReference<Boolean>()
                val profile = onMain {
                    val calendar = WebCalendar.get()
                    check(calendar.current(row))
                    check(calendar.enabledProfile(row) == null)
                    check(calendar.enable(row))
                    checkNotNull(calendar.enabledProfile(row)).also {
                        ProfileStore.getInstance().getOrCreateProfile(it.name).cookieManager.setCookie(
                            ORIGIN, "$cookie; Path=/; Secure",
                        ) { result ->
                            accepted.set(result)
                            written.countDown()
                        }
                    }
                }
                check(written.await(10, TimeUnit.SECONDS) && accepted.get())
                profile.name
            })
        }
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(
                PostLoginSetupActivity.newIntent(context, account, row.creationId),
            ).use { setup ->
                setup.onActivity {
                    val remove = it.findViewById<View>(R.id.setup_remove_incomplete)
                    assertTrue(remove.isShown)
                    assertTrue(remove.performClick())
                }
                val name = await("setup to admit removal and enable the profile before removing the row") {
                    enabled.get()
                }.getOrThrow()
                await("setup to complete the admitted removal") {
                    true.takeIf { account !in manager.getAccountsByType(account.type) &&
                        registry.get(row.type, row.name) == null }
                }
                onMain {
                    val calendar = WebCalendar.get()
                    calendar.reconcileRows()
                    assertNull(calendar.enabledProfile(row))
                    val kept = calendar.ownProfile(row)
                    assertEquals(name, kept?.name)
                    assertEquals(WebCalendarProfileState.KEPT, kept?.state)
                    val stored = ProfileStore.getInstance().getProfile(name)?.cookieManager?.getCookie(ORIGIN)
                    assertEquals(cookie, stored)
                }
            }
        } finally {
            GuardedRecoveryRemoval.afterGuardForTest = hook
            registry.clearOwned(row.type, row.name, row.creationId)
        }
    }

    @Test
    fun realSystemBackClosesTheFixtureDialogBeforeLeavingTheCalendar() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("back")
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            val original = url(page)
            val button = JSONObject(evaluate(page, """
                const editor = document.createElement('dialog');
                editor.id = 'fixture-editor';
                document.body.appendChild(editor);
                const open = document.createElement('button');
                open.textContent = 'Open fixture editor';
                document.body.prepend(open);
                open.addEventListener('click', () => {
                    history.pushState({editor: true}, '', '#fixture-editor');
                    window.addEventListener('popstate', () => editor.close(), {once: true});
                    editor.showModal();
                });
                const bounds = open.getBoundingClientRect();
                JSON.stringify({x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2,
                    viewportWidth: window.innerWidth});
            """.trimIndent()) as String)
            val point = IntArray(2)
            page.onActivity { activity ->
                val view = checkNotNull(activity.webViewForTesting)
                view.getLocationOnScreen(point)
                val scale = view.width / button.getDouble("viewportWidth")
                point[0] += (button.getDouble("x") * scale).toInt()
                point[1] += (button.getDouble("y") * scale).toInt()
            }
            val device = UiDevice.getInstance(instrumentation)
            device.click(point[0], point[1])
            await("a real tap to open the fixture editor") {
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor').open") == true }
            }
            page.onActivity { assertTrue("the editor added a history entry", it.webViewForTesting?.canGoBack() == true) }
            device.pressBack()
            await("system Back to close the fixture editor") {
                assertNotEquals("system Back closed the entire activity", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor').open") == false }
            }
            assertEquals(original, url(page))
            assertEquals(START_TITLE, evaluate(page, "document.title"))
        }
    }

    @Test
    fun realSystemBackClosesNestedDialogsThenTraversesTasksAndContacts() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("tabs-back")
        val device = UiDevice.getInstance(instrumentation)
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            // Login replaces its history entry when it opens Calendar.
            evaluate(page, "location.replace('/calendar/'); 'asked'")
            awaitPage(page, SECOND_TITLE)
            for ((path, title) in listOf("tasks" to "fixture tasks", "contacts" to "fixture contacts")) {
                // Chromium can skip entries made by pages that navigate without a user gesture.
                evaluate(page, """
                    const link = document.createElement('a');
                    link.id = 'fixture-tab';
                    link.href = '/$path/';
                    link.textContent = '$title';
                    document.body.prepend(link);
                    'ready';
                """.trimIndent())
                tapFixtureElement(page, device, "fixture-tab")
                awaitPage(page, title)
                assertEquals("$ORIGIN/$path/", url(page))
            }
            evaluate(page, """
                const editor = document.createElement('dialog');
                const confirm = document.createElement('dialog');
                editor.id = 'fixture-editor';
                confirm.id = 'fixture-confirm';
                document.body.append(editor, confirm);
                function addOpenButton(parent, id, dialog, depth) {
                    const button = document.createElement('button');
                    button.id = id;
                    button.textContent = id;
                    parent.prepend(button);
                    button.addEventListener('click', () => {
                        history.pushState({depth}, '');
                        dialog.showModal();
                    });
                }
                addOpenButton(document.body, 'open-editor', editor, 1);
                addOpenButton(editor, 'open-confirm', confirm, 2);
                confirm.textContent = 'Confirm';
                window.addEventListener('popstate', (event) => {
                    const depth = event.state?.depth ?? 0;
                    if (depth < 2) confirm.close();
                    if (depth < 1) editor.close();
                });
                'ready';
            """.trimIndent())
            tapFixtureElement(page, device, "open-editor")
            await("the fixture editor to open") {
                true.takeIf {
                    evaluateOrNull(page, "document.getElementById('fixture-editor')?.open && history.state?.depth === 1") == true
                }
            }
            tapFixtureElement(page, device, "open-confirm")
            await("the fixture confirmation to open") {
                true.takeIf {
                    evaluateOrNull(page, "document.getElementById('fixture-confirm')?.open && history.state?.depth === 2") == true
                }
            }
            device.pressBack()
            await("Back to close only the confirmation") {
                assertNotEquals("Back from the confirmation closed the activity", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor')?.open === true && document.getElementById('fixture-confirm')?.open === false") == true }
            }
            device.pressBack()
            await("Back to close the editor") {
                assertNotEquals("Back from the editor closed the activity", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor')?.open === false") == true }
            }
            assertEquals("$ORIGIN/contacts/", url(page))
            device.pressBack()
            awaitPage(page, "fixture tasks")
            assertEquals("$ORIGIN/tasks/", url(page))
            device.pressBack()
            awaitPage(page, SECOND_TITLE)
            assertEquals("$ORIGIN/calendar/", url(page))
            device.pressBack()
            await("Back from Calendar to close the activity") {
                true.takeIf { page.state == Lifecycle.State.DESTROYED }
            }
        }
    }

    @Test
    fun realSystemBackTwiceKeepsTheEditorAndDraftWhileSaving() {
        if (refusedByAWebViewWithoutProfiles()) return
        val account = addHostedAccount("busy-back")
        val device = UiDevice.getInstance(instrumentation)
        launch(account).use { page ->
            awaitPage(page, START_TITLE)
            evaluate(page, "location.replace('/tasks/'); 'asked'")
            awaitPage(page, "fixture tasks")
            await("the React fixture and production Back hook to load") {
                true.takeIf { evaluateOrNull(page, "typeof window.overlayBackFixture?.mount === 'function'") == true }
            }
            evaluate(page, "window.overlayBackFixture.mount(); 'mounted'")
            await("the editor button to render") {
                true.takeIf { evaluateOrNull(page, "!!document.getElementById('fixture-open')") == true }
            }
            tapFixtureElement(page, device, "fixture-open")
            val overlay = await("the editor to register its history entry") {
                evaluateOrNull(page, "history.state?.silentsuiteAndroidOverlays?.[0]") as? String
            }
            evaluate(page, """
                window.originalEditor = document.getElementById('fixture-editor');
                document.getElementById('fixture-draft').value = 'Pending draft';
                window.fixtureBacks = 0;
                window.addEventListener('popstate', (event) => {
                    if (!event.state?.silentsuiteAndroidOverlays?.length) window.fixtureBacks++;
                });
                'ready';
            """.trimIndent())
            // Prepare the held save in the fixture; Back itself still travels through Android.
            evaluate(page, "document.getElementById('fixture-save').click(); true")
            await("the save to start") {
                true.takeIf { evaluateOrNull(page, "window.originalEditor.getAttribute('aria-busy')") == "true" }
            }
            for (press in 1..2) {
                device.pressBack()
                await("Back $press to return to the editor entry") {
                    assertNotEquals("Back $press closed the activity during save", Lifecycle.State.DESTROYED, page.state)
                    true.takeIf {
                        evaluateOrNull(page, """
                            window.fixtureBacks === $press &&
                                history.state?.silentsuiteAndroidOverlays?.[0] === '$overlay'
                        """.trimIndent()) == true
                    }
                }
                assertEquals(true, evaluate(page, "document.getElementById('fixture-editor') === window.originalEditor"))
                assertEquals("Pending draft", evaluate(page, "document.getElementById('fixture-draft').value"))
                assertEquals("true", evaluate(page, "window.originalEditor.getAttribute('aria-busy')"))
                assertEquals("$ORIGIN/tasks/", url(page))
                assertEquals(Lifecycle.State.RESUMED, page.state)
            }
            evaluate(page, "window.overlayBackFixture.finishSave(); 'finished'")
            await("the save to finish") {
                true.takeIf { evaluateOrNull(page, "window.originalEditor.getAttribute('aria-busy')") == "false" }
            }
            device.pressBack()
            await("Back to dismiss the editor after the save") {
                assertNotEquals("Back closed the activity before dismissing the editor", Lifecycle.State.DESTROYED, page.state)
                true.takeIf { evaluateOrNull(page, "document.getElementById('fixture-editor') === null") == true }
            }
            assertEquals("$ORIGIN/tasks/", url(page))
            device.pressBack()
            await("Back from Tasks to close the activity") {
                true.takeIf { page.state == Lifecycle.State.DESTROYED }
            }
        }
    }

    private fun tapFixtureElement(page: ActivityScenario<WebAppActivity>, device: UiDevice, id: String) {
        val bounds = JSONObject(evaluate(page, """
            (() => {
                const rect = document.getElementById('$id').getBoundingClientRect();
                return JSON.stringify({x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
                    viewportWidth: window.innerWidth});
            })();
        """.trimIndent()) as String)
        val point = IntArray(2)
        page.onActivity { activity ->
            val view = checkNotNull(activity.webViewForTesting)
            view.getLocationOnScreen(point)
            val scale = view.width / bounds.getDouble("viewportWidth")
            point[0] += (bounds.getDouble("x") * scale).toInt()
            point[1] += (bounds.getDouble("y") * scale).toInt()
        }
        assertTrue(device.click(point[0], point[1]))
    }

    private fun assertCalendarChoiceActions(kept: Boolean = false) {
        val actions = listOf(
            R.id.web_calendar_choice_open to if (kept) R.string.web_calendar_open_kept else R.string.web_calendar_open_to_sync,
            R.id.web_calendar_choice_keep to if (kept) R.string.web_calendar_keep else android.R.string.cancel,
            R.id.web_calendar_choice_delete to if (kept) R.string.web_calendar_delete_kept else R.string.web_calendar_delete_data,
        )
        var previousBottom = 0
        for ((id, label) in actions) {
            onView(withId(id)).inRoot(isDialog()).check { view, missing ->
                if (missing != null) throw missing
                val button = view as TextView
                assertTrue(button.isShown)
                val text = button.transformationMethod?.getTransformation(button.text, button) ?: button.text
                assertEquals(button.context.getString(label), text.toString())
                val layout = checkNotNull(button.layout)
                assertEquals("The full $text label must fit", text.length, layout.getLineEnd(layout.lineCount - 1))
                for (line in 0 until layout.lineCount) {
                    assertEquals("$text must not be ellipsized", 0, layout.getEllipsisCount(line))
                }
                assertTrue("$text must be below the preceding action", button.top >= previousBottom)
                previousBottom = button.bottom
                val color = if (id == R.id.web_calendar_choice_delete) R.color.semantic_error else R.color.semantic_action_text
                assertEquals(ContextCompat.getColor(button.context, color), button.currentTextColor)
            }
        }
    }

    // --- WebViews without storage profiles ---

    /**
     * On a WebView without storage profiles, checks that the screen refuses a
     * usable account with its message and creates no web view, and returns true.
     */
    private fun refusedByAWebViewWithoutProfiles(): Boolean {
        if (onMain { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }) return false
        val account = addHostedAccount("old-webview")
        launch(account).use { scenario -> assertShowsOnlyTheMessage(scenario, NEEDS_NEWER_WEBVIEW) }
        return true
    }

    private fun refusedByAWebViewWithoutSettingsChannel(): Boolean {
        if (refusedByAWebViewWithoutProfiles()) return true
        if (onMain { WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) }) return false
        val account = addHostedAccount("no-settings-listener")
        launch(account).use { scenario ->
            awaitPage(scenario, START_TITLE)
            navigateToSettings(scenario)
            assertEquals("undefined", evaluate(scenario, "typeof window.silentSuiteAndroidSettings"))
        }
        return true
    }

    // --- accounts ---

    private fun uniqueName(prefix: String) = "webapp-$prefix-${System.nanoTime()}@example.invalid"

    private fun addHostedAccount(prefix: String, creationId: String = "$prefix-row", optIn: Boolean = true): Account =
        addAccount(uniqueName(prefix), creationId, HOSTED_SERVER, optIn)

    private fun addAccount(name: String, creationId: String?, server: String, optIn: Boolean = true): Account {
        val account = Account(name, App.accountType)
        check(manager.addAccountExplicitly(account, null, null)) { "could not add $name" }
        added[account] = creationId
        // Fixture rows are not synced: no adapter may schedule work for them.
        ContentResolver.getSyncAdapterTypes()
            .filter { it.accountType == account.type }
            .forEach { adapter ->
                ContentResolver.setSyncAutomatically(account, adapter.authority, false)
                ContentResolver.setIsSyncable(account, adapter.authority, 0)
                ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
            }
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString()))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_URI, server))
        if (creationId != null) check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        if (optIn && server == HOSTED_SERVER && creationId != null) onMain {
            val calendar = WebCalendar.get()
            val row = ExactAccountIdentity(account.type, account.name, creationId)
            if (calendar.availability(row) == WebCalendar.Availability.AVAILABLE) {
                check(calendar.enable(row)) { "could not enable fixture web calendar" }
                checkNotNull(calendar.enabledProfile(row))
            }
        }
        return account
    }

    private fun identity(account: Account) = ExactAccountIdentity(account.type, account.name,
        checkNotNull(manager.getUserData(account, AccountSettings.KEY_CREATION_ID)))

    private fun settings(account: Account): ActivityScenario<AppSettingsActivity> =
        ActivityScenario.launch(settingsIntent(account))

    private fun settingsIntent(account: Account) =
        AppSettingsActivity.newIntent(context, account, identity(account).creationId, SettingsCategory.EXPERIMENTAL)

    private fun category(activity: AppSettingsActivity): AppSettingsActivity.CategoryFragment {
        activity.supportFragmentManager.executePendingTransactions()
        return activity.supportFragmentManager.findFragmentById(android.R.id.content) as AppSettingsActivity.CategoryFragment
    }

    private fun calendarSwitch(activity: AppSettingsActivity) =
        checkNotNull(category(activity).findPreference<SwitchPreferenceCompat>("web_calendar_enabled"))

    private fun keptPreferences(activity: AppSettingsActivity): List<androidx.preference.Preference> {
        val experimental = category(activity).preferenceScreen
        return (0 until experimental.preferenceCount).map(experimental::getPreference)
            .filter { it.title == activity.getString(R.string.web_calendar_data_title) }
    }

    private fun assertCalendarEntry(account: Account, visible: Boolean) {
        withDashboard(account) { dashboard ->
            dashboard.onActivity { activity ->
                val menu = activity.findViewById<NavigationView>(R.id.nav_view).menu
                assertEquals(visible, menu.findItem(R.id.nav_web_calendar).isVisible)
            }
        }
    }

    private fun withDashboard(account: Account, block: (ActivityScenario<AccountActivity>) -> Unit) {
        val active = ActiveAccountManager.getActiveIdentity(context)
        val bootstrap = App.postLoginBootstrapSucceeded
        val row = identity(account)
        val route = AccountActivity.newIntent(context, account, row.creationId)
        val notifications = context.getSharedPreferences("notification_permissions", Context.MODE_PRIVATE)
        val requested = "post_notifications_requested"
        val permissionMarker = notifications.all[requested] as? Boolean
        try {
            App.postLoginBootstrapSucceeded = true
            NotificationUtils.markPermissionRequested(context)
            ActivityScenario.launch<AccountActivity>(route).use(block)
        } finally {
            App.postLoginBootstrapSucceeded = bootstrap
            notifications.edit().apply {
                if (permissionMarker == null) remove(requested) else putBoolean(requested, permissionMarker)
            }.commit()
            if (active != null) ActiveAccountManager.setActiveAccount(context, active)
            else ActiveAccountManager.clearIfActive(context, row.name, row.creationId)
        }
    }

    private fun removeAccountAndWait(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        check(account in added && manager.getUserData(account, AccountSettings.KEY_CREATION_ID) == added[account])
        val completed = CountDownLatch(1)
        AndroidCompat.removeAccount(manager, account) { completed.countDown() }
        assertTrue("Timed out removing ${account.name}", completed.await(10, TimeUnit.SECONDS))
        await("account ${account.name} to be gone", 5_000) {
            if (account !in manager.getAccountsByType(account.type)) true else null
        }
    }

    private fun markFixtureProfilesForDeletion() {
        onMain {
            val calendar = WebCalendar.get()
            calendar.reconcileRows()
            for (profile in calendar.records().orEmpty()) {
                val owner = profile.owner ?: continue
                if (Account(owner.name, owner.type) !in added) continue
                when (profile.state) {
                    WebCalendarProfileState.KEPT -> check(calendar.deleteKept(profile.offer()))
                    WebCalendarProfileState.ACTIVE -> {
                        val choice = checkNotNull(calendar.beginChoice(owner))
                        checkNotNull(calendar.settleChoice(choice, delete = true))
                    }
                    else -> Unit
                }
            }
        }
    }

    // --- the screen ---

    private fun launch(account: Account): ActivityScenario<WebAppActivity> {
        val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID)
        val intent = WebAppActivity.newIntent(context, account, creationId)
        return ActivityScenario.launch<WebAppActivity>(intent)
    }

    private fun assertShowsOnlyTheMessage(scenario: ActivityScenario<WebAppActivity>, message: String) {
        val texts = ArrayList<String>()
        var webViews = 0
        var held: WebView? = null
        scenario.onActivity { activity ->
            held = activity.webViewForTesting
            walk(activity.window.decorView) { view ->
                if (view is TextView) texts += view.text.toString()
                if (view is WebView) webViews++
            }
        }
        assertTrue("Expected the message \"$message\" on screen, found $texts", message in texts)
        assertNull("The screen must hold no web view", held)
        assertEquals("The screen must show no web view", 0, webViews)
    }

    private fun walk(view: View, visit: (View) -> Unit) {
        visit(view)
        if (view is ViewGroup) for (index in 0 until view.childCount) walk(view.getChildAt(index), visit)
    }

    private fun url(scenario: ActivityScenario<WebAppActivity>): String? {
        var url: String? = null
        scenario.onActivity { activity -> url = activity.webViewForTesting?.url }
        return url
    }

    // --- the page ---

    /** As the app's authenticated pages do once their own session is back. */
    private fun reportRestoredSession(scenario: ActivityScenario<WebAppActivity>) {
        if (url(scenario)?.contains("/settings/") != true) loadSettings(scenario)
        assertTrue(settingsCommand(scenario, "readPresentation", """{"restored":true}""").getBoolean("ok"))
    }

    private fun navigateToSettings(scenario: ActivityScenario<WebAppActivity>) {
        scenario.onActivity { checkNotNull(it.webViewForTesting).loadUrl("$ORIGIN/settings/android/") }
        awaitPage(scenario, SETTINGS_TITLE)
    }

    private fun loadSettings(scenario: ActivityScenario<WebAppActivity>) {
        navigateToSettings(scenario)
        awaitSettings(scenario)
    }

    private fun awaitSettings(scenario: ActivityScenario<WebAppActivity>): JSONObject =
        await("a committed APK Settings document can read the device snapshot") {
            val reply = settingsCommand(scenario, "readDeviceSettings")
            if (reply.optBoolean("ok")) reply.getJSONObject("result") else null
        }

    private fun settingsMessage(id: String, operation: String, args: String) =
        """{"version":1,"id":"$id","operation":"$operation","args":$args}"""

    private fun postSettings(scenario: ActivityScenario<WebAppActivity>, operation: String, args: String = "{}"): String {
        val id = UUID.randomUUID().toString()
        val raw = settingsMessage(id, operation, args)
        assertEquals(true, evaluate(scenario, """
            (() => {
                const port = window.silentSuiteAndroidSettings
                if (!port) return false
                window.fixtureSettingsReplies ||= {}
                port.onmessage = event => {
                    window.fixtureSettingsReplies[JSON.parse(event.data).id] = event.data
                }
                port.postMessage(${JSONObject.quote(raw)})
                return true
            })()
        """.trimIndent()))
        return id
    }

    private fun awaitSettingsReply(scenario: ActivityScenario<WebAppActivity>, id: String): JSONObject =
        JSONObject(await("the Settings channel reply") {
            evaluateOrNull(scenario, "window.fixtureSettingsReplies?.[${JSONObject.quote(id)}]") as? String
        })

    private fun settingsCommand(scenario: ActivityScenario<WebAppActivity>, operation: String, args: String = "{}"): JSONObject =
        awaitSettingsReply(scenario, postSettings(scenario, operation, args))

    private fun assertSettingsWriteRefused(scenario: ActivityScenario<WebAppActivity>) {
        if (evaluate(scenario, "typeof window.silentSuiteAndroidSettings") != "undefined")
            assertEquals("unavailable", settingsCommand(scenario, "setNotesEnabled", """{"enabled":true}""").getString("error"))
    }

    /** Allows only test fixture traffic, then delegates the actual admission and navigation callbacks. */
    private class SettingsClientFixture(val delegate: WebViewClient) : WebViewClient() {
        var onCommit: ((WebView, String) -> Unit)? = null
        var onFinish: ((WebView, String) -> Unit)? = null
        @Volatile var unverifiedDocument: String? = null
        var allowFixtureFrame = false
        var redirectFrom: String? = null
        var redirectTo: String? = null
        var redirectCertificate: ByteArray? = null
        var redirectRefused: ((Boolean) -> Unit)? = null

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url.toString()
            if (request.isForMainFrame && url == unverifiedDocument)
                return WebResourceResponse("text/html", "utf-8",
                    "<!doctype html><title>unverified document</title>".byteInputStream())
            if (request.isForMainFrame && url == redirectFrom) return null
            return delegate.shouldInterceptRequest(view, request)
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (!request.isForMainFrame && allowFixtureFrame && url == "$ORIGIN/settings/channel-test-frame.html") return false
            if (request.isForMainFrame && request.isRedirect && url == redirectTo) {
                redirectRefused?.invoke(delegate.shouldOverrideUrlLoading(view, request))
                // Keep the fixture offline even when the production assertion above fails.
                return true
            }
            return delegate.shouldOverrideUrlLoading(view, request)
        }

        @SuppressLint("WebViewClientOnReceivedSslError")
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            val encoded = SslCertificate.saveState(error.certificate)?.getByteArray("x509-certificate")
            val expected = redirectCertificate
            if (expected != null && encoded != null && encoded.contentEquals(expected) && error.url == redirectFrom)
                handler.proceed()
            else handler.cancel()
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) =
            delegate.onPageStarted(view, url, favicon)

        override fun onPageCommitVisible(view: WebView, url: String) {
            onCommit?.invoke(view, url) ?: delegate.onPageCommitVisible(view, url)
        }

        override fun onPageFinished(view: WebView, url: String) {
            onFinish?.invoke(view, url) ?: delegate.onPageFinished(view, url)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) =
            delegate.onReceivedError(view, request, error)

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) =
            delegate.onReceivedHttpError(view, request, errorResponse)

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail) =
            delegate.onRenderProcessGone(view, detail)
    }

    /** Waits until the fixture page with this title has loaded and its script file has run. */
    private fun awaitPage(scenario: ActivityScenario<WebAppActivity>, title: String) {
        val script = "document.readyState === 'complete' && window.fixture ? document.title : null"
        var last: Any? = null
        try {
            await("the page titled \"$title\"") {
                last = evaluateOrNull(scenario, script)
                if (last == title) true else null
            }
        } catch (e: AssertionError) {
            throw AssertionError("${e.message}; last title: $last, address: ${url(scenario)}", e)
        }
    }

    /** Starts a probe of the fixture's script file and returns what it found. */
    private fun probe(scenario: ActivityScenario<WebAppActivity>, name: String): JSONObject {
        evaluate(scenario, "window.fixture.run('$name')")
        val result = JSONObject(await("the $name probe") { evaluateOrNull(scenario, "window.fixture.result('$name')") as? String })
        assertFalse("The $name probe failed: $result", result.has("error"))
        return result.getJSONObject("value")
    }

    private fun store(scenario: ActivityScenario<WebAppActivity>, value: String) {
        val stored = JSONObject(evaluate(scenario, "window.fixture.store('$value')") as String)
        assertEquals("localStorage keeps what was written: $stored", value, stored.optString("local"))
        assertEquals("The cookie that was set is readable: $stored", value, stored.optString("cookie"))
    }

    /** Asserts what localStorage and the cookie hold; null means neither holds anything. */
    private fun assertStored(scenario: ActivityScenario<WebAppActivity>, value: String?) {
        val stored = JSONObject(evaluate(scenario, "window.fixture.stored()") as String)
        val local = if (stored.isNull("local")) null else stored.getString("local")
        val cookie = if (stored.isNull("cookie")) null else stored.getString("cookie")
        assertEquals("localStorage: $stored", value, local)
        assertEquals("cookie: $stored", value, cookie)
    }

    /** Runs a script in the page and returns its decoded value; fails when the page does not answer. */
    private fun evaluate(scenario: ActivityScenario<WebAppActivity>, script: String): Any? {
        val answer = evaluateRaw(scenario, script, 15_000)
        assertTrue("The page did not answer: $script", answer != null)
        return decode(answer!!)
    }

    /** Like [evaluate], but null when the page does not answer, as can happen while a page is replaced. */
    private fun evaluateOrNull(scenario: ActivityScenario<WebAppActivity>, script: String): Any? =
        evaluateRaw(scenario, script, 5_000)?.let { decode(it) }

    private fun decode(json: String): Any? {
        val value = JSONTokener(json).nextValue()
        return if (value == JSONObject.NULL) null else value
    }

    private fun evaluateRaw(scenario: ActivityScenario<WebAppActivity>, script: String, timeoutMillis: Long): String? {
        val answered = CountDownLatch(1)
        val answer = AtomicReference<String?>()
        var present = false
        scenario.onActivity { activity ->
            val view = activity.webViewForTesting ?: return@onActivity
            present = true
            view.evaluateJavascript(script) { value ->
                answer.set(value ?: "null")
                answered.countDown()
            }
        }
        assertTrue("The screen shows no web view", present)
        return if (answered.await(timeoutMillis, TimeUnit.MILLISECONDS)) answer.get() else null
    }

    // --- waiting ---

    private fun awaitNotesDialog(dashboard: AccountActivity, step: UnsyncedNotesSignOutPolicy.Step) {
        await("the Notes $step prompt") {
            onMain {
                val fragment = dashboard.supportFragmentManager.findFragmentByTag(UnsyncedNotesDialogFragment.tag(step))
                    as? UnsyncedNotesDialogFragment
                true.takeIf { fragment?.dialog?.isShowing == true }
            }
        }
    }

    private fun <T : Any> await(description: String, timeoutMillis: Long = 30_000, attempt: () -> T?): T {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (true) {
            attempt()?.let { return it }
            if (SystemClock.uptimeMillis() >= deadline) throw AssertionError("Timed out waiting for $description")
            SystemClock.sleep(50)
        }
    }

    private fun <T> onMain(block: () -> T): T {
        val result = AtomicReference<Result<T>>()
        instrumentation.runOnMainSync { result.set(runCatching(block)) }
        return result.get().getOrThrow()
    }

    private companion object {
        const val ORIGIN = "https://app.silentsuite.io"
        const val HOSTED_SERVER = "https://server.silentsuite.io/"
        const val START_TITLE = "fixture start"
        const val SECOND_TITLE = "fixture second"
        const val SETTINGS_TITLE = "fixture settings"
        const val SETUP_MODES = """{"calendar":"webOnly","contacts":"androidOnly","tasks":"androidOnly"}"""
        const val NOT_FOUND_TITLE = "fixture not found"
        const val NEEDS_ACCOUNT = "These screens require a hosted SilentSuite account."
        const val NEEDS_NEWER_WEBVIEW = "This screen needs a newer Android System WebView."
        const val SHA256_OF_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    }
}
