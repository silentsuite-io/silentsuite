package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.Manifest
import android.content.Context
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import androidx.appcompat.view.menu.MenuBuilder
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.test.uiautomator.UiDevice
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.lifecycle.Lifecycle
import com.google.android.material.textfield.TextInputLayout
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.webapp.WebLicenses
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol
import io.silentsuite.sync.utils.AndroidCompat
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.provider.CalendarContract
import android.provider.CalendarContract.Events
import android.provider.SyncStateContract
import android.provider.ContactsContract
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.CalendarSyncManager
import io.silentsuite.sync.syncadapter.ContactsSyncManager
import io.silentsuite.sync.syncadapter.SyncManager
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class SiblingRoutesRuntimeTest {
    @get:Rule
    val routePermissionRule: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR,
        Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS,
        Manifest.permission.WRITE_CONTACTS,
    )

    private val localPageOneUrl = "https://silentsuite.invalid/runtime-page-one"
    private val localPageTwoUrl = "https://silentsuite.invalid/runtime-page-two"
    private val localPageOneHtml = "<html><head><title>runtime page one</title></head><body>one</body></html>"
    private val localPageTwoHtml = "<html><head><title>runtime page two</title></head><body>two</body></html>"

    /** Creates a fully-owned fixture row in one AccountManager transaction. */
    private fun addAccount(manager: AccountManager, namePrefix: String, creationId: String): Account {
        val account = Account("$namePrefix-${System.nanoTime()}@example.invalid", App.accountType)
        val userdata = Bundle().apply {
            putString(AccountSettings.KEY_CREATION_ID, creationId)
            putString(AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString())
        }
        check(manager.addAccountExplicitly(account, null, userdata))

        // These accounts are synthetic UI-route fixtures, not accounts whose sync lifecycle is
        // under test. API 36's SyncManager has a per-minute JobScheduler enqueue limit; allowing
        // every registered adapter to schedule work for dozens of short-lived fixture accounts
        // can crash the emulator system process before the UI test finishes. Keep fixture accounts
        // explicitly non-syncable and remove any periodic work immediately after registration.
        ContentResolver.getSyncAdapterTypes()
            .asSequence()
            .filter { it.accountType == account.type }
            .forEach { adapter ->
                ContentResolver.setSyncAutomatically(account, adapter.authority, false)
                ContentResolver.setIsSyncable(account, adapter.authority, 0)
                ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
            }

        assertEquals(creationId, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        return account
    }

    /** API-21-safe teardown: wait for the callback, then verify the row is absent. */
    private fun removeAccountAndWait(manager: AccountManager, account: Account, timeoutSeconds: Long = 10) {
        if (manager.getAccountsByType(account.type).none { it == account }) return
        val completed = CountDownLatch(1)
        var removed = false
        AndroidCompat.removeAccount(manager, account) { success -> removed = success; completed.countDown() }
        assertTrue("Timed out removing ${account.name}", completed.await(timeoutSeconds, TimeUnit.SECONDS))
        assertTrue("Account removal callback failed", removed)
        waitUntil("account ${account.name} to be absent", 5_000) {
            manager.getAccountsByType(account.type).none { it == account }
        }
    }

    // Action-completion fixtures use the real button listener, not touch-injection acceptance.
    private fun activateDialogButton(buttonId: Int) {
        onView(androidx.test.espresso.matcher.ViewMatchers.withId(buttonId)).inRoot(isDialog())
            .perform(object : androidx.test.espresso.ViewAction {
                override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                override fun getDescription() = "activate the real dialog button $buttonId"
                override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                    assertEquals(buttonId, view.id)
                    assertTrue("Dialog button must be enabled", view.isEnabled)
                    assertTrue("Dialog button must handle the click", view.performClick())
                    controller.loopMainThreadUntilIdle()
                }
            })
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            if (predicate()) return
            SystemClock.sleep(25)
        }
        assertTrue("Timed out waiting for $description", predicate())
    }

    private fun localWebViewIntent(context: Context) = android.content.Intent(context, WebViewActivity::class.java).apply {
        putExtra(WebViewActivity.EXTRA_URL, Constants.helpUri)
        putExtra(WebViewActivity.EXTRA_DEBUG_INITIAL_HTML, localPageOneHtml)
    }

    private fun installLocalWebViewClient(
        pageOneLoaded: CountDownLatch,
        pageTwoLoaded: CountDownLatch,
        pageOneRestored: CountDownLatch,
    ) {
        val pageOneDeliveries = AtomicInteger()
        WebViewActivity.debugWebViewClientOverride = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                when (url) {
                    localPageOneUrl -> if (pageOneDeliveries.incrementAndGet() == 1) {
                        pageOneLoaded.countDown()
                    } else {
                        pageOneRestored.countDown()
                    }
                    localPageTwoUrl -> pageTwoLoaded.countDown()
                }
            }
        }
    }

    private fun loadLocalPageTwo(scenario: ActivityScenario<WebViewActivity>, pageTwoLoaded: CountDownLatch) {
        scenario.onActivity { activity ->
            activity.findViewById<WebView>(R.id.webView).loadDataWithBaseURL(
                localPageTwoUrl, localPageTwoHtml, "text/html", "UTF-8", null
            )
        }
        assertTrue("Timed out loading deterministic page two", pageTwoLoaded.await(10, TimeUnit.SECONDS))
        scenario.onActivity { activity -> assertTrue(activity.findViewById<WebView>(R.id.webView).canGoBack()) }
    }
    @Test
    fun encryptionPasswordCompletionRecreatesAndReturnsToCallerForExactGeneration() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "password", "password-generation")

        val passwordCalls = AtomicInteger()
        val syncCalls = AtomicInteger()
        val successDialogShown = CountDownLatch(1)
        ChangeEncryptionPasswordActivity.passwordChangeOverride = { activity, _, _ ->
            assertEquals(account, activity.intent.getParcelableExtra(ChangeEncryptionPasswordActivity.EXTRA_ACCOUNT))
            passwordCalls.incrementAndGet()
            true
        }
        ChangeEncryptionPasswordActivity.syncRequestOverride = { _, syncedAccount ->
            assertEquals(account, syncedAccount)
            syncCalls.incrementAndGet()
            // Production invokes this only after showing the success dialog.
            successDialogShown.countDown()
        }
        try {
            ActivityScenario.launchActivityForResult<ChangeEncryptionPasswordActivity>(
                ChangeEncryptionPasswordActivity.newIntent(context, account, "password-generation")
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { activity ->
                    assertEquals(account.name, activity.findViewById<TextView>(R.id.account_name).text.toString())
                    val oldPassword = activity.findViewById<TextInputLayout>(R.id.encryption_password).editText!!
                    val newPasswordLayout = activity.findViewById<TextInputLayout>(R.id.new_encryption_password)
                    val confirmLayout = activity.findViewById<TextInputLayout>(R.id.confirm_new_encryption_password)
                    val newPassword = newPasswordLayout.editText!!
                    val confirmPassword = confirmLayout.editText!!
                    assertFalse(oldPassword.isSaveEnabled)
                    assertFalse(newPassword.isSaveEnabled)
                    assertFalse(confirmPassword.isSaveEnabled)
                    assertTrue(activity.findViewById<View>(R.id.set_password).minimumHeight >=
                        activity.resources.getDimensionPixelSize(R.dimen.touch_target_min))
                    oldPassword.setText("old")
                    // Too short and mismatched: rejected inline, no confirmation prompt.
                    newPassword.setText("new")
                    confirmPassword.setText("other")
                    activity.changePasswordClicked(activity.findViewById(R.id.set_password))
                    assertTrue(newPasswordLayout.error != null)
                    assertTrue(confirmLayout.error != null)
                    newPassword.setText("new-password")
                    confirmPassword.setText("new-password")
                    activity.changePasswordClicked(activity.findViewById(R.id.set_password))
                    assertEquals(null, newPasswordLayout.error)
                    assertEquals(null, confirmLayout.error)
                }
                waitUntil("password confirmation dialog") {
                    try {
                        onView(withText(context.getString(R.string.change_encryption_password_are_you_sure)))
                            .check(matches(isDisplayed()))
                        true
                    } catch (_: Throwable) {
                        false
                    }
                }
                onView(withText(context.getString(R.string.change_encryption_password_are_you_sure)))
                    .check(matches(isDisplayed()))
                assertEquals("password change needs confirmation", 0, passwordCalls.get())
                // The listener can show the success dialog before window focus settles, so the old
                // confirmation's absence is witnessed on its own views rather than a picked root.
                onView(androidx.test.espresso.matcher.ViewMatchers.withId(android.R.id.button1)).inRoot(isDialog())
                    .perform(object : androidx.test.espresso.ViewAction {
                        override fun getConstraints(): org.hamcrest.Matcher<View> = isDisplayed()
                        override fun getDescription() = "activate the real password confirmation button"
                        override fun perform(controller: androidx.test.espresso.UiController, view: View) {
                            val confirmation = requireNotNull(view.rootView.findViewById<TextView>(android.R.id.message))
                            assertEquals(context.getString(R.string.change_encryption_password_are_you_sure),
                                confirmation.text.toString())
                            assertEquals(android.R.id.button1, view.id)
                            assertEquals(context.getString(android.R.string.yes), (view as TextView).text.toString())
                            assertTrue("Dialog button must be enabled", view.isEnabled)
                            assertTrue("Dialog button must handle the click", view.performClick())
                            controller.loopMainThreadUntilIdle()
                            assertFalse("the confirmation must no longer exist", confirmation.isAttachedToWindow)
                            assertFalse("the confirmation button must no longer exist", view.isAttachedToWindow)
                        }
                    })
                assertTrue("Timed out waiting for password success dialog",
                    successDialogShown.await(10, TimeUnit.SECONDS))
                // The password work uses Dispatchers.IO, which Espresso does not own.  Wait for
                // the rendered dialog rather than assuming the sync callback has reached a frame.
                waitUntil("rendered password success dialog") {
                    try {
                        onView(withText(context.getString(R.string.change_encryption_password_success_title)))
                            .check(matches(isDisplayed()))
                        true
                    } catch (_: Throwable) {
                        false
                    }
                }
                onView(withText(context.getString(R.string.change_encryption_password_success_title))).check(matches(isDisplayed()))
                onView(withText(context.getString(R.string.change_encryption_password_success_body))).check(matches(isDisplayed()))
                onView(withText(context.getString(R.string.change_encryption_password_are_you_sure)))
                    .check(androidx.test.espresso.assertion.ViewAssertions.doesNotExist())
                activateDialogButton(android.R.id.button1)
                waitUntil("password caller return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
            assertEquals(1, passwordCalls.get())
            assertEquals(1, syncCalls.get())
        } finally {
            ChangeEncryptionPasswordActivity.passwordChangeOverride = null
            ChangeEncryptionPasswordActivity.syncRequestOverride = null
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun encryptionPasswordCancelReturnsToCallerAfterRecreation() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "password-cancel", "password-cancel-generation")

        try {
            ActivityScenario.launch<ChangeEncryptionPasswordActivity>(
                ChangeEncryptionPasswordActivity.newIntent(context, account, "password-cancel-generation")
            ).use { scenario ->
                scenario.recreate()
                scenario.onActivity { activity -> activity.onCancelClicked(View(activity)) }
                waitUntil("password cancel return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun webViewDispatcherBackConsumesLocalHistoryThenFinishes() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val pageOneLoaded = CountDownLatch(1)
        val pageTwoLoaded = CountDownLatch(1)
        val pageOneRestored = CountDownLatch(1)
        installLocalWebViewClient(pageOneLoaded, pageTwoLoaded, pageOneRestored)

        try {
            ActivityScenario.launchActivityForResult<WebViewActivity>(localWebViewIntent(context)).use { scenario ->
                assertTrue("Timed out loading deterministic page one", pageOneLoaded.await(10, TimeUnit.SECONDS))
                loadLocalPageTwo(scenario, pageTwoLoaded)
                scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
                assertTrue("Timed out restoring deterministic page one", pageOneRestored.await(10, TimeUnit.SECONDS))
                assertEquals(Lifecycle.State.RESUMED, scenario.state)
                scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }
                waitUntil("WebView dispatcher root Back return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            WebViewActivity.debugWebViewClientOverride = null
        }
    }

    @Test
    fun webViewToolbarUpFinishesInsteadOfTraversingLocalHistory() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val pageOneLoaded = CountDownLatch(1)
        val pageTwoLoaded = CountDownLatch(1)
        installLocalWebViewClient(pageOneLoaded, pageTwoLoaded, CountDownLatch(1))

        try {
            ActivityScenario.launchActivityForResult<WebViewActivity>(localWebViewIntent(context)).use { scenario ->
                assertTrue("Timed out loading deterministic page one", pageOneLoaded.await(10, TimeUnit.SECONDS))
                loadLocalPageTwo(scenario, pageTwoLoaded)
                scenario.onActivity { activity ->
                    assertTrue(activity.onOptionsItemSelected(MenuBuilder(activity).add(0, android.R.id.home, 0, "Up")))
                }
                waitUntil("WebView toolbar Up return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            WebViewActivity.debugWebViewClientOverride = null
        }
    }

    @Test
    fun webViewSystemBackConsumesLocalHistoryThenFinishes() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val pageOneLoaded = CountDownLatch(1)
        val pageTwoLoaded = CountDownLatch(1)
        val pageOneRestored = CountDownLatch(1)
        installLocalWebViewClient(pageOneLoaded, pageTwoLoaded, pageOneRestored)

        try {
            ActivityScenario.launchActivityForResult<WebViewActivity>(localWebViewIntent(context)).use { scenario ->
                assertTrue("Timed out loading deterministic page one", pageOneLoaded.await(10, TimeUnit.SECONDS))
                loadLocalPageTwo(scenario, pageTwoLoaded)
                UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
                assertTrue("Timed out restoring deterministic page one", pageOneRestored.await(10, TimeUnit.SECONDS))
                assertEquals(Lifecycle.State.RESUMED, scenario.state)
                UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
                waitUntil("WebView system Back root return") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(android.app.Activity.RESULT_CANCELED, scenario.result.resultCode)
            }
        } finally {
            WebViewActivity.debugWebViewClientOverride = null
        }
    }

    @Test
    fun licencePagesHoldTheFullTextsAndRefuseOutOfRangeRequests() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val viewer = WebLicenses(context)
        val credits = viewer.credits()
        val id = java.util.UUID.randomUUID().toString()
        assertTrue(WebSettingsProtocol.reply(id, credits) != null)
        val components = LicenseCatalog.visibleComponents(context.assets)
        val items = credits.getJSONArray("components")
        assertEquals(components.size, items.length())
        components.forEachIndexed { index, info ->
            val item = items.getJSONObject(index)
            assertEquals(listOfNotNull(info.title, info.version).joinToString(" "), item.getString("title"))
            assertEquals(info.copyright, item.getString("copyright"))
            assertEquals(info.website, item.getString("website"))
            assertTrue(info.website.startsWith("https://"))
            val text = StringBuilder()
            do {
                val page = viewer.page(index, text.length)
                assertTrue(WebSettingsProtocol.reply(id, page) != null)
                assertTrue(page.getString("text").isNotEmpty())
                text.append(page.getString("text"))
            } while (page.getBoolean("more"))
            val notice = if (index == 0) LicenseCatalog.read(context.assets, "NOTICE.txt").toString() + "\n\n" else ""
            val terms = LicenseCatalog.read(context.assets, info.licenseTextFile).toString()
            assertTrue(terms.isNotBlank())
            assertEquals(notice + terms, text.toString())
        }
        assertTrue(runCatching { viewer.page(components.size, 0) }.isFailure)
        assertTrue(runCatching { viewer.page(0, Int.MAX_VALUE) }.isFailure)
    }

    @Test
    fun sharedSessionRejectsNativePasswordChangeBeforeRendering() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "shared-password", "shared-generation")
        try {
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SESSION_SHARED,
                io.silentsuite.sync.ui.setup.SharedSessionRows.MARKER))
            val intent = ChangeEncryptionPasswordActivity.newIntent(context, account, "shared-generation")
            ActivityScenario.launch<android.app.Activity>(intent).use { scenario ->
                waitUntil("shared route rejected") { scenario.state == Lifecycle.State.DESTROYED }
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    @Test
    fun aStaleEncryptionPasswordRouteFailsClosedBeforeRendering() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = addAccount(manager, "stale-routes", "old-generation")
        val stale = ChangeEncryptionPasswordActivity.newIntent(context, account, "old-generation")
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement-generation"))

        try {
            ActivityScenario.launch<android.app.Activity>(stale).use { scenario ->
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
                waitUntil("stale route rejected") { scenario.state == Lifecycle.State.DESTROYED }
                assertEquals(Lifecycle.State.DESTROYED, scenario.state)
            }
        } finally {
            removeAccountAndWait(manager, account)
        }
    }

    // ---- Contacts native-store repopulation ----
    // Real Etebase cache, the in-process stand-in server and the real ContactsProvider; every sync is a
    // direct ContactsSyncManager run, with platform sync kept off for the whole fixture.

    private val nativeItemList = Regex("collection/[^/]+/item/")
    private val nativeItemUpload = Regex("POST collection/[^/]+/item/(batch|transaction)/.*")

    private fun nativeVcard(uid: String, name: String) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:$name\r\nN:$name;;;;\r\nEND:VCARD\r\n"

    private fun nativeGroupVcard(uid: String, title: String, members: List<String>) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:$title\r\nN:$title;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\n" +
            members.joinToString("") { "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:$it\r\n" } + "END:VCARD\r\n"

    private fun people(vararg uids: String) = uids.map { it to nativeVcard(it, "Person $it") }

    private val success = SyncManager.ProviderOutcome.SUCCESS

    private inner class NativeStore {
        val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager: AccountManager = AccountManager.get(context)
        val fake = FakeEtebaseServer()
        private val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        var main: Account? = null
        lateinit var generation: String
        lateinit var colMgr: com.etebase.client.CollectionManager
        lateinit var cache: EtebaseLocalCache
        lateinit var colUid: String
        private val itemUids = LinkedHashMap<String, String>()
        private val natives = mutableListOf<Account>()
        private val threads = mutableListOf<Thread>()

        fun setUp(prefix: String) {
            // Off before any account exists, so no platform sync competes with the direct runs below.
            ContentResolver.setMasterSyncAutomatically(false)
            HttpClient.testInterceptor = fake
            val client = com.etebase.client.Client.create(okhttp3.OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            val session = com.etebase.client.Account.signup(client,
                com.etebase.client.User("$prefix-${System.nanoTime()}", "$prefix@example.invalid"),
                "stand-in-server-only").save(null)
            colMgr = com.etebase.client.Account.restore(client, session, null).collectionManager
            generation = "$prefix-generation-${System.nanoTime()}"
            val account = addAccount(manager, prefix, generation)
            main = account
            listOf(App.addressBooksAuthority, android.provider.CalendarContract.AUTHORITY).forEach {
                ContentResolver.setIsSyncable(account, it, 0)
            }
            ContentResolver.cancelSync(account, null)
            AccountSettings.setUserData(manager, account, java.net.URI(fake.baseUrl), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            AccountSettings(context, account).etebaseSession = session
            cache = EtebaseLocalCache.getInstance(context, account.name)
        }

        /** Returns the first cleanup failure instead of throwing, so it never hides the test's own failure. */
        fun tearDown(): Throwable? {
            val failures = mutableListOf<Throwable>()
            fun attempt(step: () -> Unit) {
                try { step() } catch (t: Throwable) { failures.add(t) }
            }
            attempt { ContactsSyncManager.installSyncStateFaultForTest(null) }
            attempt { fake.releaseAll() }
            threads.forEach { thread ->
                attempt {
                    thread.join(60_000)
                    if (thread.isAlive) { thread.interrupt(); thread.join(10_000) }
                }
            }
            natives.forEach { native -> attempt { removeAccountAndWait(manager, native) } }
            main?.let { account ->
                attempt { removeAccountAndWait(manager, account) }
                attempt { EtebaseLocalCache.clearUserCache(context, account.name) }
            }
            attempt { HttpClient.testInterceptor = null }
            attempt { ContentResolver.setMasterSyncAutomatically(previousMasterSync) }
            return failures.firstOrNull()
        }

        /** An address book with [entries] on the server, cached the way a collection refresh caches it. */
        fun book(name: String, entries: List<Pair<String, String>>, type: String = Constants.ETEBASE_TYPE_ADDRESS_BOOK) {
            val created = colMgr.create(type, com.etebase.client.ItemMetadata().apply { this.name = name }, "")
            colMgr.upload(created)
            colUid = created.uid
            upload(entries)
            recache()
        }

        private fun items() = colMgr.getItemManager(colMgr.fetch(colUid))

        /** Adds [entries] in one upload, as another device would. */
        fun upload(entries: List<Pair<String, String>>) {
            val itemMgr = items()
            val created = entries.map { (uid, content) ->
                itemMgr.create(com.etebase.client.ItemMetadata().apply { this.name = uid; mtime = System.currentTimeMillis() }, content)
                    .also { itemUids[uid] = it.uid }
            }
            itemMgr.batch(created.toTypedArray())
        }

        fun changeRemote(uid: String, content: String) {
            val itemMgr = items()
            val item = itemMgr.fetch(itemUids.getValue(uid))
            item.setContent(content)
            itemMgr.batch(arrayOf(item))
        }

        fun serverContent(uid: String): String = items().fetch(itemUids.getValue(uid)).contentString
        fun serverDeleted(uid: String): Boolean = items().fetch(itemUids.getValue(uid)).isDeleted

        /** Deletes an entry on the server, as another device would. */
        fun deleteRemote(uid: String) {
            val itemMgr = items()
            val item = itemMgr.fetch(itemUids.getValue(uid))
            item.delete()
            itemMgr.batch(arrayOf(item))
        }

        /** Replaces the deletion of [uid] as the web cleanup does: no content, only its name and mtime 0 left. */
        fun emptyRemote(uid: String) {
            val itemMgr = items()
            val item = itemMgr.fetch(itemUids.getValue(uid))
            item.meta = com.etebase.client.ItemMetadata().apply { this.name = uid; mtime = 0L }
            item.setContent("")
            item.delete()
            itemMgr.batch(arrayOf(item))
        }

        /** Puts a deleted contact back into the native address book, as the import does: a new row without a source id. */
        fun restoreContact(native: Account, vcard: String) {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.RawContacts.CONTENT_URI))
            try {
                val contact = at.bitfire.vcard4android.Contact.fromReader(java.io.StringReader(vcard), null).single()
                io.silentsuite.sync.resource.LocalContact(LocalAddressBook(context, native, provider), contact,
                    requireNotNull(contact.uid), null).createAsDirty()
            } finally {
                provider.release()
            }
        }

        fun recache() = synchronized(cache) { cache.collectionSet(colMgr, colMgr.fetch(colUid)) }
        fun cursor(): String? = synchronized(cache) { cache.collectionLoadStoken(colUid) }

        /** A native address book for the collection, created as the parent adapter creates it, then kept from syncing. */
        fun createNative(): Account {
            val owner = requireNotNull(main)
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                val cached = synchronized(cache) { cache.collectionGet(colMgr, colUid) }
                LocalAddressBook.create(context, provider, owner, cached)
                val native = Account(LocalAddressBook.accountName(owner, cached), App.addressBookAccountType)
                natives += native
                // create() turns Contacts sync on for the new row; master sync is already off.
                ContentResolver.setSyncAutomatically(native, ContactsContract.AUTHORITY, false)
                ContentResolver.setIsSyncable(native, ContactsContract.AUTHORITY, 0)
                ContentResolver.cancelSync(native, ContactsContract.AUTHORITY)
                ContentResolver.cancelSync(owner, null)
                return native
            } finally {
                provider.release()
            }
        }

        fun removeNative(native: Account) {
            removeAccountAndWait(manager, native)
            waitUntil("provider rows of the removed address book") {
                rawRows(native, includeDeleted = true).isEmpty() && groupRows(native, "").isEmpty()
            }
        }

        fun sync(native: Account, result: SyncResult = SyncResult()): SyncManager.ProviderOutcome {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                return ContactsSyncManager(context, native, AccountSettings(context, requireNotNull(main)), Bundle(),
                    ContactsContract.AUTHORITY, provider, result, LocalAddressBook(context, native, provider),
                    fake.baseUrl.toHttpUrl()).use { it.performSync() }
            } finally {
                provider.release()
            }
        }

        /** Runs [sync] on its own thread; [join] returns its outcome, or the throwable it ended with. */
        /** One direct run, as [sync], whose address book and manager use [client] instead of a fresh real one. */
        fun syncThrough(native: Account, client: android.content.ContentProviderClient): SyncManager.ProviderOutcome =
            ContactsSyncManager(context, native, AccountSettings(context, requireNotNull(main)), Bundle(),
                ContactsContract.AUTHORITY, client, SyncResult(), LocalAddressBook(context, native, client),
                fake.baseUrl.toHttpUrl()).use { it.performSync() }

        fun syncInBackground(native: Account): Pair<Thread, AtomicReference<Any?>> {
            val outcome = AtomicReference<Any?>()
            val thread = Thread { outcome.set(try { sync(native) } catch (t: Throwable) { t }) }
            threads += thread
            thread.start()
            return thread to outcome
        }

        fun join(run: Pair<Thread, AtomicReference<Any?>>): Any? {
            run.first.join(60_000)
            assertFalse("the background sync finished", run.first.isAlive)
            return run.second.get()
        }

        fun holdItemList(): FakeEtebaseServer.Hold = fake.hold("GET", nativeItemList)

        fun holdUpload(): FakeEtebaseServer.Hold =
            fake.hold("POST", Regex(Regex.escape("collection/$colUid/item/transaction/")), answerFirst = true)

        fun itemListRequests() = fake.requests.filter {
            it.startsWith("GET ") && nativeItemList.matches(it.removePrefix("GET ").substringBefore('?'))
        }
        fun itemUploadRequests() = fake.requests.filter { nativeItemUpload.matches(it) }

        private fun ofAccount(native: Account) = arrayOf(native.name, native.type)

        fun rawRows(native: Account, includeDeleted: Boolean = false): List<Pair<Long, String>> = context.contentResolver.query(
            ContactsContract.RawContacts.CONTENT_URI,
            arrayOf(ContactsContract.RawContacts._ID, ContactsContract.RawContacts.SYNC1),
            "${ContactsContract.RawContacts.ACCOUNT_NAME}=? AND ${ContactsContract.RawContacts.ACCOUNT_TYPE}=?" +
                if (includeDeleted) "" else " AND ${ContactsContract.RawContacts.DELETED}=0",
            ofAccount(native), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) to c.getString(1).orEmpty() else null }.toList()
        }

        fun liveUids(native: Account): List<String> = rawRows(native).map { it.second }.sorted()
        fun rawId(native: Account, uid: String): Long = rawRows(native).single { it.second == uid }.first

        /** Group rows of [native] with vCard UID [uid] (all rows when blank), deleted ones included only when blank. */
        fun groupRows(native: Account, uid: String): List<Long> = context.contentResolver.query(
            ContactsContract.Groups.CONTENT_URI, arrayOf(ContactsContract.Groups._ID),
            "${ContactsContract.Groups.ACCOUNT_NAME}=? AND ${ContactsContract.Groups.ACCOUNT_TYPE}=?" +
                if (uid.isEmpty()) "" else " AND ${ContactsContract.Groups.SYNC1}=? AND ${ContactsContract.Groups.DELETED}=0",
            if (uid.isEmpty()) ofAccount(native) else ofAccount(native) + uid, null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
        }

        fun groupId(native: Account, uid: String): Long {
            val rows = groupRows(native, uid)
            assertEquals("exactly one group $uid", 1, rows.size)
            return rows.single()
        }

        fun groupTitle(groupId: Long): String? = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.TITLE), null, null, null)!!.use { c -> if (c.moveToNext()) c.getString(0) else null }

        fun members(native: Account, groupId: Long): Set<String> {
            val live = rawRows(native).toMap()
            return context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
                arrayOf(ContactsContract.Data.RAW_CONTACT_ID),
                "${ContactsContract.Data.MIMETYPE}=? AND ${ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID}=?",
                arrayOf(ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE, groupId.toString()), null)!!.use { c ->
                generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
            }.mapNotNull { live[it] }.toSet()
        }

        fun phones(rawId: Long): List<String> = context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
            arrayOf(ContactsContract.CommonDataKinds.Phone.NUMBER),
            "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=?",
            arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getString(0).orEmpty() else null }.toList()
        }

        fun dirty(rawId: Long): Boolean = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId),
            arrayOf(ContactsContract.RawContacts.DIRTY), null, null, null)!!.use { c -> c.moveToNext() && c.getInt(0) != 0 }

        /** The provider's sync-state slot of [native]; null when nothing is stored. */
        fun slot(native: Account): ByteArray? {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try { return ContactsContract.SyncState.get(provider, native) } finally { provider.release() }
        }

        /** Models an address book an earlier app version populated: no sync-state slot. */
        fun clearSlot(native: Account) {
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                provider.delete(ContactsContract.SyncState.CONTENT_URI,
                    "${SyncStateContract.Columns.ACCOUNT_NAME}=? AND ${SyncStateContract.Columns.ACCOUNT_TYPE}=?", ofAccount(native))
            } finally {
                provider.release()
            }
        }

        // Native user changes (not as a sync adapter, so the provider marks them dirty or deleted).
        fun addPhone(rawId: Long, number: String) {
            context.contentResolver.insert(ContactsContract.Data.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.Phone.NUMBER, number)
                put(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE)
            })
        }

        fun userDelete(rawId: Long) {
            context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId), null, null)
        }

        fun addToGroup(rawId: Long, groupId: Long) {
            context.contentResolver.insert(ContactsContract.Data.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID, groupId)
            })
        }

        fun retitleGroup(groupId: Long, title: String) {
            context.contentResolver.update(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
                ContentValues().apply { put(ContactsContract.Groups.TITLE, title) }, null, null)
        }

        /** A native removal of one membership row, so the provider marks the contact dirty. */
        fun removeFromGroup(rawId: Long, groupId: Long) {
            context.contentResolver.delete(ContactsContract.Data.CONTENT_URI,
                "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=? AND " +
                    "${ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID}=?",
                arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE, groupId.toString()))
        }

        fun groupDirty(groupId: Long): Boolean = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.DIRTY), null, null, null)!!.use { c -> c.moveToNext() && c.getInt(0) != 0 }

        /** Members of [groupId] by its cached membership rows: the state last agreed with the server. */
        fun cachedMembers(native: Account, groupId: Long): Set<String> {
            val live = rawRows(native).toMap()
            return context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
                arrayOf(ContactsContract.Data.RAW_CONTACT_ID),
                "${ContactsContract.Data.MIMETYPE}=? AND ${at.bitfire.vcard4android.CachedGroupMembership.GROUP_ID}=?",
                arrayOf(at.bitfire.vcard4android.CachedGroupMembership.CONTENT_ITEM_TYPE, groupId.toString()), null)!!.use { c ->
                generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
            }.mapNotNull { live[it] }.toSet()
        }

        /** The group's pending server member list, as LocalGroup stores it; null when none is pending. */
        fun pendingMembers(groupId: Long): ByteArray? = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(io.silentsuite.sync.resource.LocalGroup.COLUMN_PENDING_MEMBERS), null, null, null)!!.use { c ->
            if (c.moveToNext() && !c.isNull(0)) c.getBlob(0) else null
        }

        private fun asSyncAdapter(uri: android.net.Uri, native: Account): android.net.Uri = uri.buildUpon()
            .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_NAME, native.name)
            .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_TYPE, native.type)
            .build()

        /** One membership row only, without its cached row, written as the sync adapter writes rows. */
        fun insertMembershipAsSyncAdapter(native: Account, rawId: Long, groupId: Long) {
            context.contentResolver.insert(asSyncAdapter(ContactsContract.Data.CONTENT_URI, native), ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID, groupId)
            })
        }

        /** A pending server member list in the column and format LocalGroup.contentValues writes. */
        fun stagePendingAsSyncAdapter(native: Account, groupId: Long, memberUids: List<String>) {
            val parcel = android.os.Parcel.obtain()
            val marshalled = try {
                parcel.writeStringList(memberUids)
                parcel.marshall()
            } finally {
                parcel.recycle()
            }
            context.contentResolver.update(
                asSyncAdapter(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId), native),
                ContentValues().apply { put(io.silentsuite.sync.resource.LocalGroup.COLUMN_PENDING_MEMBERS, marshalled) },
                null, null)
        }

        /** The group row's filename and eTag columns. */
        fun groupFileNameAndETag(groupId: Long): Pair<String?, String?> = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.SOURCE_ID, ContactsContract.Groups.SYNC2), null, null, null)!!.use { c ->
            if (c.moveToNext()) c.getString(0) to c.getString(1) else null to null
        }

        /**
         * The row an upload leaves when the server and the item cache took the group but clearing the
         * provider's dirty flag failed: the filename stays, no eTag was written, the row is still dirty.
         */
        fun keepDirtyWithoutETagAsSyncAdapter(native: Account, groupId: Long) {
            context.contentResolver.update(
                asSyncAdapter(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId), native),
                ContentValues().apply {
                    putNull(ContactsContract.Groups.SYNC2)
                    put(ContactsContract.Groups.DIRTY, 1)
                },
                null, null)
        }

        /**
         * One sync whose main generation is replaced after the run captured its destination and before
         * it starts; the original generation is restored when the run ends, however it ends.
         */
        fun syncWithMainGenerationReplacedAfterCapture(native: Account): SyncManager.ProviderOutcome {
            val owner = requireNotNull(main)
            val provider = requireNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
            try {
                return ContactsSyncManager(context, native, AccountSettings(context, owner), Bundle(),
                    ContactsContract.AUTHORITY, provider, SyncResult(), LocalAddressBook(context, native, provider),
                    fake.baseUrl.toHttpUrl()).use { run ->
                    check(AccountSettings.writeVerified(manager, owner, AccountSettings.KEY_CREATION_ID, "$generation-replaced"))
                    try {
                        run.performSync()
                    } finally {
                        check(AccountSettings.writeVerified(manager, owner, AccountSettings.KEY_CREATION_ID, generation))
                    }
                }
            } finally {
                provider.release()
            }
        }

        // ---- #934 whole-contact label helpers ----
        // Label groups are identified only as groups of the native account without a filename (SOURCE_ID).
        // The helpers that list or fetch server items issue their own requests: callers take request counts
        // around a measured sync only, never across these helpers.

        fun itemUid(uid: String): String = itemUids.getValue(uid)

        /** Really removes the cached copy of [uid]'s item, as a lost cache entry would leave it. */
        fun unsetCached(uid: String) = synchronized(cache) { cache.itemUnset(items(), colUid, itemUids.getValue(uid)) }

        fun cachedEtag(uid: String): String? = synchronized(cache) {
            cache.itemGet(items(), colUid, itemUids.getValue(uid))?.item?.etag
        }

        fun serverEtag(uid: String): String = items().fetch(itemUids.getValue(uid)).etag

        fun serverItemContent(itemUid: String): String = items().fetch(itemUid).contentString

        /** Live items of the current book as "itemUid name" from a complete paged listing; duplicates kept, sorted. */
        fun liveServerItems(): List<String> {
            val itemMgr = items()
            val out = mutableListOf<String>()
            var stoken: String? = null
            var pages = 0
            do {
                val page = itemMgr.list(com.etebase.client.FetchOptions().stoken(stoken))
                page.data.filterNot { it.isDeleted }.forEach { out += "${it.uid} ${it.meta.name}" }
                stoken = page.stoken
                check(++pages < 100) { "FIXTURE #934: the server item listing did not finish" }
            } while (!page.isDone)
            return out.sorted()
        }

        fun rawString(rawId: Long, column: String): String? = context.contentResolver.query(
            ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId), arrayOf(column), null, null, null)!!
            .use { c -> if (c.moveToNext() && !c.isNull(0)) c.getString(0) else null }

        fun updateRawAsSyncAdapter(native: Account, rawId: Long, values: ContentValues) {
            val updated = context.contentResolver.update(
                asSyncAdapter(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId), native), values, null, null)
            check(updated == 1) { "FIXTURE #934: raw row update affected $updated rows" }
        }

        fun unfiledGroups(native: Account): Map<Long, String> = context.contentResolver.query(
            ContactsContract.Groups.CONTENT_URI, arrayOf(ContactsContract.Groups._ID, ContactsContract.Groups.TITLE),
            "${ContactsContract.Groups.ACCOUNT_NAME}=? AND ${ContactsContract.Groups.ACCOUNT_TYPE}=? AND " +
                "${ContactsContract.Groups.SOURCE_ID} IS NULL AND ${ContactsContract.Groups.DELETED}=0",
            ofAccount(native), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) to c.getString(1).orEmpty() else null }.toList().toMap()
        }

        fun filedGroupCount(native: Account): Int = context.contentResolver.query(
            ContactsContract.Groups.CONTENT_URI, arrayOf(ContactsContract.Groups._ID),
            "${ContactsContract.Groups.ACCOUNT_NAME}=? AND ${ContactsContract.Groups.ACCOUNT_TYPE}=? AND " +
                "${ContactsContract.Groups.SOURCE_ID} IS NOT NULL AND ${ContactsContract.Groups.DELETED}=0",
            ofAccount(native), null)!!.use { it.count }

        fun groupRowIds(rawId: Long): List<Long> = context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
            arrayOf(ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID),
            "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=?",
            arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE), null)!!.use { c ->
            generateSequence { if (c.moveToNext()) c.getLong(0) else null }.toList()
        }

        /** Titles of the label groups [rawId] belongs to, one entry per membership row, sorted. */
        fun unfiledMembershipTitles(native: Account, rawId: Long): List<String> {
            val groups = unfiledGroups(native)
            return groupRowIds(rawId).mapNotNull { groups[it] }.sorted()
        }

        fun phoneLabels(rawId: Long): List<Pair<Int?, String?>> = context.contentResolver.query(ContactsContract.Data.CONTENT_URI,
            arrayOf(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.LABEL),
            "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=?",
            arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE), null)!!.use { c ->
            generateSequence {
                if (c.moveToNext()) (if (c.isNull(0)) null else c.getInt(0)) to (if (c.isNull(1)) null else c.getString(1)) else null
            }.toList()
        }

        /**
         * Models rows an earlier app version populated: no label memberships, no label groups and no marker,
         * written as a sync adapter so nothing becomes dirty. Applies to every row of the book passed in.
         */
        fun stripCategoryProjectionAsSyncAdapter(native: Account, rawIds: List<Long>) {
            val groups = unfiledGroups(native).keys
            for (rawId in rawIds) {
                for (groupId in groupRowIds(rawId).filter { it in groups })
                    context.contentResolver.delete(asSyncAdapter(ContactsContract.Data.CONTENT_URI, native),
                        "${ContactsContract.Data.RAW_CONTACT_ID}=? AND ${ContactsContract.Data.MIMETYPE}=? AND " +
                            "${ContactsContract.CommonDataKinds.GroupMembership.GROUP_ROW_ID}=?",
                        arrayOf(rawId.toString(), ContactsContract.CommonDataKinds.GroupMembership.CONTENT_ITEM_TYPE, groupId.toString()))
                updateRawAsSyncAdapter(native, rawId, ContentValues().apply { putNull(ContactsContract.RawContacts.SYNC4) })
            }
            for (groupId in groups)
                context.contentResolver.delete(asSyncAdapter(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId), native), null, null)
        }

        /** A contact created the way a Contacts app creates one: non-sync-adapter inserts, so the row starts dirty. */
        fun createNativeContact(native: Account, name: String): Long {
            val uri = context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.RawContacts.ACCOUNT_NAME, native.name)
                put(ContactsContract.RawContacts.ACCOUNT_TYPE, native.type)
            }) ?: throw IllegalStateException("FIXTURE #934: native raw contact insert failed")
            val rawId = ContentUris.parseId(uri)
            context.contentResolver.insert(ContactsContract.Data.CONTENT_URI, ContentValues().apply {
                put(ContactsContract.Data.RAW_CONTACT_ID, rawId)
                put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
                put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, name)
            }) ?: throw IllegalStateException("FIXTURE #934: native name insert failed")
            return rawId
        }

        /** Removes a row as a sync adapter would, without leaving a local deletion to upload. */
        fun hardDelete(native: Account, uid: String) {
            context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawId(native, uid))
                .buildUpon()
                .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true")
                .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_NAME, native.name)
                .appendQueryParameter(ContactsContract.RawContacts.ACCOUNT_TYPE, native.type)
                .build(), null, null)
        }

        fun hardDeleteIfPresent(native: Account, uid: String) {
            if (liveUids(native).contains(uid)) hardDelete(native, uid)
        }
    }

    private fun withNativeStore(prefix: String, block: (NativeStore) -> Unit) {
        val store = NativeStore()
        var failed = false
        try {
            store.setUp(prefix)
            block(store)
        } catch (t: Throwable) {
            failed = true
            throw t
        } finally {
            val cleanup = store.tearDown()
            if (!failed && cleanup != null) throw cleanup
        }
    }

    // ---- #934 whole-contact labels (vCard CATEGORIES) through real syncs ----
    // Each scenario uses its own book, appended after a host method's original assertions. Desired-behavior
    // failures are collected as "BEHAVIOR #934" so later scenarios still run; FIXTURE problems and any other
    // exception propagate at once with earlier collected failures attached as suppressed.

    private class CategoryChecks(private val scenario: String) {
        val failures = mutableListOf<AssertionError>()
        fun check(ok: Boolean, what: () -> String) {
            if (!ok) failures += AssertionError("BEHAVIOR #934 $scenario: ${what()}")
        }
        fun <T> expect(expected: T, actual: T, what: String) =
            check(expected == actual) { "$what: expected <$expected> but was <$actual>" }
        /** Records a failure after which this scenario cannot meaningfully continue. */
        fun stop(what: String): Nothing {
            failures += AssertionError("BEHAVIOR #934 $scenario: $what")
            throw CategoryScenarioStopped()
        }
    }

    private class CategoryScenarioStopped : RuntimeException()

    private fun categoryFixture(ok: Boolean, what: () -> String) {
        if (!ok) throw IllegalStateException("FIXTURE #934: ${what()}")
    }

    private fun runCategoryScenarios(vararg scenarios: Pair<String, (CategoryChecks) -> Unit>) {
        val failures = mutableListOf<AssertionError>()
        for ((name, body) in scenarios) {
            val checks = CategoryChecks(name)
            try {
                body(checks)
            } catch (stopped: CategoryScenarioStopped) {
                // recorded in checks
            } catch (e: AssertionError) {
                checks.failures += AssertionError("BEHAVIOR #934 $name: ${e.message}", e)
            } catch (t: Throwable) {
                (failures + checks.failures).forEach { t.addSuppressed(it) }
                throw t
            }
            failures += checks.failures
        }
        if (failures.isNotEmpty()) {
            val all = AssertionError("BEHAVIOR #934: ${failures.size} failure(s): " +
                failures.joinToString(" | ") { it.message.orEmpty() })
            failures.forEach { all.addSuppressed(it) }
            throw all
        }
    }

    private val catAmisEte = "Amis été"

    private fun catCard(uid: String, vararg lines: String) =
        "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:$uid\r\nFN:Label $uid\r\nN:$uid;Label;;;\r\n" +
            lines.joinToString("") { "$it\r\n" } + "END:VCARD\r\n"

    private fun serverCategories(content: String): List<String> =
        at.bitfire.vcard4android.Contact.fromReader(java.io.StringReader(content), null).firstOrNull()?.categories?.sorted()
            ?: emptyList()

    private fun NativeStore.syncOk(native: Account, c: CategoryChecks, step: String) {
        val outcome = sync(native)
        if (outcome != success) c.stop("$step: sync outcome $outcome")
    }

    private fun NativeStore.certifiedLike(rawId: Long, reference: String?) =
        reference != null && rawString(rawId, ContactsContract.RawContacts.SYNC4) == reference

    /** #934 S1: download, remote replacement/removal, native field and label edits and uploads, beside a same-title group vCard. */
    private fun categoryLabelRoundTrip(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Category labels", listOf(
            "cat-a" to catCard("cat-a", "CATEGORIES:Family,Work", "item1.TEL:+1 555 0110", "item1.X-ABLabel:Emergency", "X-TESTA:keep"),
            "cat-b" to catCard("cat-b", "CATEGORIES:Team\\, West"),
            "cat-u" to catCard("cat-u", "CATEGORIES:$catAmisEte"),
            "cat-r" to catCard("cat-r", "CATEGORIES:Work", "CATEGORIES:Garden"),
            "cat-lg" to nativeGroupVcard("cat-lg", "Family", listOf("cat-a"))))
        val a = f.rawId(native, "cat-a")
        val b = f.rawId(native, "cat-b")
        val u = f.rawId(native, "cat-u")
        val r = f.rawId(native, "cat-r")
        val ref = f.rawString(a, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        c.expect(listOf(catAmisEte, "Family", "Garden", "Team, West", "Work"), f.unfiledGroups(native).values.sorted(),
            "one label group per distinct downloaded label")
        c.expect(listOf("Family", "Work"), f.unfiledMembershipTitles(native, a), "cat-a labels")
        c.expect(listOf("Team, West"), f.unfiledMembershipTitles(native, b), "cat-b labels")
        c.expect(listOf(catAmisEte), f.unfiledMembershipTitles(native, u), "cat-u labels")
        c.expect(listOf("Garden", "Work"), f.unfiledMembershipTitles(native, r), "cat-r labels from repeated properties")
        for (row in listOf(b, u, r)) c.check(f.certifiedLike(row, ref)) { "row $row certified after download" }
        c.check((ContactsContract.CommonDataKinds.Phone.TYPE_CUSTOM to "Emergency") in f.phoneLabels(a)) { "the phone label is kept" }
        val lg = f.groupId(native, "cat-lg")
        c.expect(setOf("cat-a"), f.members(native, lg), "group vCard membership")
        c.expect("Family", f.groupTitle(lg), "group vCard title")
        c.expect(1, f.filedGroupCount(native), "only the group vCard has a filename")

        f.changeRemote("cat-a", catCard("cat-a", "CATEGORIES:Work", "item1.TEL:+1 555 0110", "item1.X-ABLabel:Emergency", "X-TESTA:keep"))
        f.recache()
        f.syncOk(native, c, "remote replacement")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, a), "cat-a after the remote replacement")
        c.check(f.certifiedLike(a, ref)) { "cat-a certified after the remote replacement" }
        c.expect(setOf("cat-a"), f.members(native, lg), "group vCard membership after the remote replacement")
        c.check("Family" !in f.unfiledGroups(native).values) { "the unused Family label group is removed" }

        val groupCardBefore = f.serverContent("cat-lg")
        val itemsBefore = f.liveServerItems()
        f.addPhone(a, "5550111")
        f.addPhone(b, "5550112")
        f.addPhone(u, "5550113")
        f.syncOk(native, c, "native field edits")
        val serverA = f.serverContent("cat-a")
        c.expect(listOf("Work"), serverCategories(serverA), "cat-a uploaded labels")
        c.check(serverA.contains("5550111") && serverA.contains("X-TESTA:keep") &&
            Regex("(?im)^[^:\\r\\n]*X-ABLabel:Emergency\\r?$").containsMatchIn(serverA)) {
            "cat-a upload keeps the edit, the phone label and the unknown property"
        }
        val serverB = f.serverContent("cat-b")
        c.check(Regex("(?m)^CATEGORIES:Team\\\\, West\\r?$").containsMatchIn(serverB)) { "the literal comma stays escaped on upload" }
        c.expect(listOf("Team, West"), serverCategories(serverB), "cat-b uploaded labels")
        c.expect(listOf(catAmisEte), serverCategories(f.serverContent("cat-u")), "cat-u uploaded labels")
        c.expect(groupCardBefore, f.serverContent("cat-lg"), "the group vCard is untouched by contact edits")
        c.expect(itemsBefore, f.liveServerItems(), "edits update the original items and no label group is uploaded")
        c.expect(1, f.filedGroupCount(native), "label groups gain no filename")

        val work = f.unfiledGroups(native).entries.firstOrNull { it.value == "Work" }?.key ?: c.stop("no Work label group to edit")
        f.addToGroup(b, work)
        f.syncOk(native, c, "native label addition")
        c.expect(listOf("Team, West", "Work"), serverCategories(f.serverContent("cat-b")), "a native label addition is uploaded")
        c.check(!f.dirty(b)) { "cat-b is clean after the label addition upload" }
        f.removeFromGroup(b, work)
        f.syncOk(native, c, "native label removal")
        c.expect(listOf("Team, West"), serverCategories(f.serverContent("cat-b")), "a native label removal is uploaded")
        c.expect(listOf("Team, West"), f.unfiledMembershipTitles(native, b), "cat-b provider labels after the removal")
        c.expect(itemsBefore, f.liveServerItems(), "label edits create no server item")

        f.deleteRemote("cat-b")
        f.recache()
        f.syncOk(native, c, "remote deletion")
        c.check("cat-b" !in f.liveUids(native)) { "the remotely deleted contact is gone" }
        c.check("Team, West" !in f.unfiledGroups(native).values) { "its now unused label group is removed" }
    }

    /** #934 S4 (F4): a provider-created contact's labels survive its first upload and a later native label edit. */
    private fun nativeCreatedFirstUpload(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Native-created labels", listOf(
            "nat-a" to catCard("nat-a", "CATEGORIES:Family"),
            "nat-b" to catCard("nat-b", "CATEGORIES:Work"),
            "nat-g" to nativeGroupVcard("nat-g", "Club", listOf("nat-a"))))
        val ref = f.rawString(f.rawId(native, "nat-a"), ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        val groups = f.unfiledGroups(native)
        val family = groups.entries.firstOrNull { it.value == "Family" }?.key ?: c.stop("no downloaded Family label group")
        val work = groups.entries.firstOrNull { it.value == "Work" }?.key ?: c.stop("no downloaded Work label group")
        val club = f.groupId(native, "nat-g")
        val created = f.createNativeContact(native, "Native Created")
        f.addToGroup(created, family)
        f.addToGroup(created, club)
        categoryFixture(f.dirty(created) && f.rawString(created, ContactsContract.RawContacts.SYNC4) == null &&
            f.rawString(created, ContactsContract.RawContacts.SYNC2) == null &&
            f.rawString(created, ContactsContract.RawContacts.SOURCE_ID) == null) {
            "a provider-created row starts dirty without marker, eTag or filename"
        }
        val itemsBefore = f.liveServerItems()
        val listsBefore = f.itemListRequests().size
        f.syncOk(native, c, "first upload")
        c.expect(listsBefore, f.itemListRequests().size, "the first-upload run lists no items (no remote re-delivery)")
        val fileName = f.rawString(created, ContactsContract.RawContacts.SOURCE_ID) ?: c.stop("the created row got no filename")
        val itemsAfter = f.liveServerItems()
        val added = itemsAfter.toMutableList().also { list -> itemsBefore.forEach { list.remove(it) } }
        c.expect(1, added.size, "exactly one new server item")
        c.check(added.singleOrNull()?.startsWith("$fileName ") == true) { "the new item is the created row's: $added" }
        c.check(!f.dirty(created)) { "the created row is clean after its first upload" }
        c.check(f.certifiedLike(created, ref)) { "a successful first upload certifies the created row" }
        c.expect(listOf("Family"), serverCategories(f.serverItemContent(fileName)), "first upload labels")
        val createdUid = f.rawString(created, ContactsContract.RawContacts.SYNC1) ?: c.stop("the created row got no vCard UID")

        f.removeFromGroup(created, family)
        f.addToGroup(created, work)
        categoryFixture(f.dirty(created)) { "the native label edit marks the row dirty" }
        val listsBeforeSecond = f.itemListRequests().size
        f.syncOk(native, c, "second upload")
        c.expect(listsBeforeSecond, f.itemListRequests().size, "the second-upload run lists no items")
        val second = f.serverItemContent(fileName)
        c.expect(listOf("Work"), serverCategories(second), "the native label edit is uploaded, not replaced from the first upload")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, created), "provider labels after the second upload")
        c.check(!f.dirty(created)) { "the created row is clean after its second upload" }
        c.check(f.certifiedLike(created, ref)) { "the created row stays certified" }
        c.expect(setOf("nat-a", createdUid), f.members(native, club), "group vCard membership is unchanged by label edits")
        c.check(f.serverContent("nat-g").contains("urn:uuid:$createdUid")) { "the group vCard carries the created contact as a member" }
        c.expect(itemsAfter, f.liveServerItems(), "the second upload creates no server item")
    }

    /** #934 S2: rows populated before the fix recover their labels from the cache, offline, before a native edit uploads. */
    private fun legacyRowsRecoverFromCache(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Legacy labels", listOf(
            "leg-l" to catCard("leg-l", "CATEGORIES:Family"),
            "leg-m" to catCard("leg-m", "CATEGORIES:Work")))
        val l = f.rawId(native, "leg-l")
        val m = f.rawId(native, "leg-m")
        val ref = f.rawString(l, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(l, m))
        categoryFixture(f.unfiledGroups(native).isEmpty() && listOf(l, m).all {
            f.groupRowIds(it).isEmpty() && f.rawString(it, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(it)
        }) { "rows modelled as populated before the fix" }
        categoryFixture(f.cachedEtag("leg-l") != null && f.cachedEtag("leg-m") != null) { "cached items present" }
        f.addPhone(l, "5550130")
        val itemsBefore = f.liveServerItems()
        val lists = f.itemListRequests().size
        val uploads = f.itemUploadRequests().size
        f.syncOk(native, c, "first sync after the update")
        c.expect(lists, f.itemListRequests().size, "recovery from the cache needs no listing")
        c.check(f.itemUploadRequests().size > uploads) { "the native edit is uploaded" }
        val server = f.serverContent("leg-l")
        c.expect(listOf("Family"), serverCategories(server), "the native edit uploads the recovered labels")
        c.check(server.contains("5550130")) { "the native edit is on the server" }
        c.expect(itemsBefore, f.liveServerItems(), "the upload updates the original item")
        c.expect(listOf("Family"), f.unfiledMembershipTitles(native, l), "the edited row's provider labels")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, m), "a clean legacy row recovers its labels")
        c.check(!f.dirty(l)) { "the edited row is clean after upload" }
        c.check(!f.dirty(m)) { "recovering a clean row does not make it dirty" }
        for (row in listOf(l, m)) c.check(f.certifiedLike(row, ref)) { "row $row certified after recovery" }
        c.expect(listOf("Work"), serverCategories(f.serverContent("leg-m")), "the clean row's server labels are untouched")
    }

    /**
     * #934 S5 (F5): a row whose provider revision (B) is newer than its cached item (A), as a download's committed
     * prefix leaves it, never uploads A's labels. The prefix is deliberately modelled here as sync-adapter writes,
     * not an injected provider fault; the real splitter is exercised by ContactLabelReproduction P9.
     */
    private fun staleCacheBasisNeverUploads(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Stale basis labels", listOf(
            "stale-f" to catCard("stale-f", "CATEGORIES:Family", "TEL:5550140")))
        val row = f.rawId(native, "stale-f")
        val ref = f.rawString(row, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        f.changeRemote("stale-f", catCard("stale-f", "CATEGORIES:Work", "TEL:5550140", "NOTE:revision B"))
        val etagB = f.serverEtag("stale-f")
        val etagA = f.cachedEtag("stale-f")
        categoryFixture(etagA != null && etagA != etagB) { "cache holds revision A while the server holds B" }
        f.updateRawAsSyncAdapter(native, row, ContentValues().apply {
            put(ContactsContract.RawContacts.SYNC2, etagB)
            putNull(ContactsContract.RawContacts.SYNC4)
            put(ContactsContract.RawContacts.DIRTY, 0)
        })
        categoryFixture(f.rawString(row, ContactsContract.RawContacts.SYNC2) == etagB &&
            f.rawString(row, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(row)) { "modelled committed prefix of revision B" }
        f.recache()
        f.addPhone(row, "5550141")
        val itemsBefore = f.liveServerItems()
        val uploads = f.itemUploadRequests().size
        f.syncOk(native, c, "first sync after the edit")
        val afterFirst = serverCategories(f.serverContent("stale-f"))
        c.check("Family" !in afterFirst) { "the obsolete cached labels are never uploaded (run 1): $afterFirst" }
        c.expect(listOf("Work"), afterFirst, "the server's current labels survive run 1")
        c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded from an unsuitable basis in run 1")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, row), "the current server labels are projected")
        c.check(f.dirty(row) && f.phones(row).contains("5550141")) { "the local edit is kept pending" }
        f.syncOk(native, c, "second sync after the edit")
        val final = f.serverContent("stale-f")
        c.check("Family" !in serverCategories(final)) { "the obsolete cached labels are never uploaded (run 2)" }
        c.expect(listOf("Work"), serverCategories(final), "run 2 uploads the current labels")
        c.check(final.contains("5550141")) { "the local edit reaches the server" }
        c.check(!f.dirty(row)) { "the row is clean after run 2" }
        c.check(f.certifiedLike(row, ref)) { "the row is certified after run 2" }
        c.expect(itemsBefore, f.liveServerItems(), "the original item is updated, no copy is created")
    }

    /** #934 S3 (F2): dirty rows whose cached item is missing are held, recovered by a listing, then uploaded once. */
    private fun cacheMissHoldsThenRecovers(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Held labels", listOf(
            "held-h" to catCard("held-h", "CATEGORIES:Family", "TEL:5550150"),
            "held-c" to catCard("held-c", "CATEGORIES:Work"),
            "held-x" to catCard("held-x", "CATEGORIES:Garden")))
        val h = f.rawId(native, "held-h")
        val clean = f.rawId(native, "held-c")
        val x = f.rawId(native, "held-x")
        val ref = f.rawString(h, ContactsContract.RawContacts.SYNC4)
        c.check(ref != null) { "a downloaded contact is certified" }
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(h, clean, x))
        f.deleteRemote("held-x")
        f.recache()
        for (uid in listOf("held-h", "held-c", "held-x")) f.unsetCached(uid)
        categoryFixture(listOf("held-h", "held-c", "held-x").all { f.cachedEtag(it) == null }) { "cache entries removed" }
        categoryFixture(f.unfiledGroups(native).isEmpty() && listOf(h, clean, x).all {
            f.groupRowIds(it).isEmpty() && f.rawString(it, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(it)
        }) { "rows modelled as populated before the fix" }
        val original = f.serverContent("held-h")
        val heldItem = f.itemUid("held-h")
        val itemsBefore = f.liveServerItems()
        f.addPhone(h, "5550151")
        f.addPhone(x, "5550152")
        val uploads = f.itemUploadRequests().size
        val lists = f.itemListRequests().size
        f.syncOk(native, c, "run 1")
        c.expect(uploads, f.itemUploadRequests().size, "held rows are not uploaded in the recovery run")
        c.check(f.itemListRequests().size > lists) { "a held row makes the run list items" }
        c.expect(original, f.serverContent("held-h"), "the original item is untouched in run 1")
        c.expect(itemsBefore, f.liveServerItems(), "no copy is created in run 1")
        c.check(f.dirty(h) && f.phones(h).contains("5550151")) { "the held row keeps its edit and stays dirty" }
        c.expect(listOf("Family"), f.unfiledMembershipTitles(native, h), "the held row takes its labels from the listed item")
        c.expect(listOf("Work"), f.unfiledMembershipTitles(native, clean), "a clean cache-miss row recovers when listed")
        c.check(!f.dirty(clean) && f.certifiedLike(clean, ref)) { "the listed clean row is clean and certified" }
        c.check("held-x" in f.liveUids(native) && f.dirty(x) && f.phones(x).contains("5550152")) {
            "a held row whose item was deleted on the server keeps its local edit"
        }
        f.syncOk(native, c, "run 2")
        val final = f.serverContent("held-h")
        c.check(final.contains("5550151")) { "the held edit reaches the original item" }
        c.expect(listOf("Family"), serverCategories(final), "the held row uploads its recovered labels")
        c.expect(heldItem, f.rawString(h, ContactsContract.RawContacts.SOURCE_ID), "the held row stays bound to its original item")
        c.check(!f.dirty(h) && f.certifiedLike(h, ref)) { "the held row is clean and certified after run 2" }
        val itemsAfter = f.liveServerItems()
        val added = itemsAfter.toMutableList().also { list -> itemsBefore.forEach { list.remove(it) } }
        val releasedFile = f.rawString(x, ContactsContract.RawContacts.SOURCE_ID)
        c.check(added.size <= 1 && added.all { releasedFile != null && it.startsWith("$releasedFile ") }) {
            "at most one new item, and only for the row released after its server deletion: $added"
        }
        c.expect(1, itemsAfter.count { it.endsWith(" held-h") }, "exactly one server item carries the held contact")
        c.check(!f.dirty(x) && f.certifiedLike(x, ref)) { "the released row's edit uploads and certifies it" }
    }

    /**
     * #934 S6 (code review F2): a held edit whose listed live item cannot supply individual labels (here the
     * same item has become a group vCard on the server) was observed, not absent. It must stay held: never
     * released, never uploaded over that item, and the run is not reported as a success.
     */
    private fun observedLiveUnusableItemStaysHeld(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Type-changed labels", listOf(
            "tc-i" to catCard("tc-i", "CATEGORIES:Family", "TEL:5550160")))
        val row = f.rawId(native, "tc-i")
        val itemUid = f.itemUid("tc-i")
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(row))
        f.changeRemote("tc-i", nativeGroupVcard("tc-i", "Converted group", emptyList()))
        f.recache()
        f.unsetCached("tc-i")
        categoryFixture(f.cachedEtag("tc-i") == null && f.rawString(row, ContactsContract.RawContacts.SYNC4) == null &&
            !f.dirty(row) && f.rawString(row, ContactsContract.RawContacts.SOURCE_ID) == itemUid) {
            "an unprojected server-backed row whose cached item is missing"
        }
        val groupCard = f.serverContent("tc-i")
        categoryFixture(groupCard.contains("X-ADDRESSBOOKSERVER-KIND:group")) { "the same server item is now a group vCard" }
        val itemsBefore = f.liveServerItems()
        f.addPhone(row, "5550161")
        for (run in 1..2) {
            val uploads = f.itemUploadRequests().size
            val outcome = f.sync(native)
            c.check(outcome != success) { "run $run: a held edit whose listed item is unusable is not reported as a successful sync" }
            c.expect(uploads, f.itemUploadRequests().size, "run $run: nothing is uploaded over the observed item")
            c.expect(groupCard, f.serverContent("tc-i"), "run $run: the server's group vCard is untouched")
            c.expect(itemsBefore, f.liveServerItems(), "run $run: no server item is created")
            c.check(f.dirty(row) && f.phones(row).contains("5550161")) { "run $run: the local edit stays pending" }
            c.check(f.rawString(row, ContactsContract.RawContacts.SYNC4) == null) { "run $run: the row is neither released nor certified" }
            c.expect(itemUid, f.rawString(row, ContactsContract.RawContacts.SOURCE_ID), "run $run: the row stays bound to its item")
        }
    }

    /**
     * #934 S7 (code review F3): a child address book without the creation metadata a run captures its exact
     * destination from (as an older version left it), whose owner still resolves. A held edit whose item a
     * completed listing does not return live must not be released there: the run fails and the edit is kept.
     */
    private fun uncapturedDestinationNeverReleases(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Uncaptured labels", listOf(
            "unc-r" to catCard("unc-r", "CATEGORIES:Family", "TEL:5550170")))
        val row = f.rawId(native, "unc-r")
        f.stripCategoryProjectionAsSyncAdapter(native, listOf(row))
        f.deleteRemote("unc-r")
        f.recache()
        f.unsetCached("unc-r")
        f.manager.setUserData(native, LocalAddressBook.USER_DATA_CREATION_ID, null)
        categoryFixture(f.manager.getUserData(native, LocalAddressBook.USER_DATA_CREATION_ID) == null &&
            LocalAddressBook(f.context, native, null).mainAccountOrNull == f.main) {
            "an uncorrelated child row that still resolves its owner"
        }
        categoryFixture(f.cachedEtag("unc-r") == null && f.rawString(row, ContactsContract.RawContacts.SYNC4) == null && !f.dirty(row)) {
            "an unprojected server-backed row whose cached item is missing"
        }
        val itemsBefore = f.liveServerItems()
        f.addPhone(row, "5550171")
        for (run in 1..2) {
            val uploads = f.itemUploadRequests().size
            val outcome = f.sync(native)
            c.expect(SyncManager.ProviderOutcome.FAILURE, outcome, "run $run: a release without a captured destination fails the run")
            c.expect(uploads, f.itemUploadRequests().size, "run $run: nothing is uploaded")
            c.expect(itemsBefore, f.liveServerItems(), "run $run: no server item is created")
            c.check(f.dirty(row) && f.phones(row).contains("5550171")) { "run $run: the local edit stays pending" }
            c.check(f.rawString(row, ContactsContract.RawContacts.SYNC4) == null) { "run $run: the held row is not released" }
        }
    }

    /**
     * Runs [block] with a forwarding fault session of the real Contacts provider. The session is always closed;
     * a cleanup failure is thrown as a FIXTURE error with the block's own failure attached, never swallowed.
     */
    private fun <T> withFaultSession(f: NativeStore, block: (io.silentsuite.sync.resource.CategoryQueryFaultProvider.Session) -> T): T {
        val session = io.silentsuite.sync.resource.CategoryQueryFaultProvider.open(f.context)
        var primary: Throwable? = null
        try {
            return block(session)
        } catch (t: Throwable) {
            primary = t
            throw t
        } finally {
            val cleanup = runCatching { session.close() }.exceptionOrNull()
            if (cleanup != null) {
                primary?.let { cleanup.addSuppressed(it) }
                throw cleanup
            }
        }
    }

    /** One forwarded run with nothing armed: proves the transport before a fault is measured. */
    private fun NativeStore.unarmedTransportSync(native: Account, session: io.silentsuite.sync.resource.CategoryQueryFaultProvider.Session) {
        val before = session.forwardedQueries
        val outcome = syncThrough(native, session.client)
        categoryFixture(outcome == success && session.forwardedQueries > before) {
            "an unarmed sync through the forwarding client succeeds and forwards queries (outcome $outcome)"
        }
    }

    /** One run with [fault] armed; the fault must be reached, otherwise the scenario measured nothing. */
    private fun NativeStore.faultedSync(native: Account, session: io.silentsuite.sync.resource.CategoryQueryFaultProvider.Session,
                                        fault: io.silentsuite.sync.resource.CategoryQueryFaultProvider.Fault): SyncManager.ProviderOutcome {
        session.arm(fault)
        val outcome = try {
            syncThrough(native, session.client)
        } finally {
            session.disarm()
        }
        categoryFixture(fault.hits.get() > 0) { "the ${fault.name} query was reached and answered with no cursor" }
        return outcome
    }

    /** #934 S8 (code review F1): an unreadable label-group classification never uploads a contact without its labels. */
    private fun nullClassificationNeverUploads(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Null classification labels", listOf(
            "nc-a" to catCard("nc-a", "CATEGORIES:Family,Work", "TEL:5550180")))
        val row = f.rawId(native, "nc-a")
        if (f.unfiledMembershipTitles(native, row) != listOf("Family", "Work")) c.stop("the downloaded labels are projected before the fault")
        val serverBefore = f.serverContent("nc-a")
        val itemsBefore = f.liveServerItems()
        withFaultSession(f) { session ->
            f.unarmedTransportSync(native, session)
            f.addPhone(row, "5550181")
            val uploads = f.itemUploadRequests().size
            val outcome = f.faultedSync(native, session, io.silentsuite.sync.resource.CategoryQueryFaultProvider.categoryGroupClassification())
            c.check(outcome != success) { "an unknown label classification is not reported as a successful sync" }
            c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded while labels are unknown")
            c.expect(serverBefore, f.serverContent("nc-a"), "the server's labels are untouched")
            c.expect(itemsBefore, f.liveServerItems(), "no server item is created")
            c.expect(listOf("Family", "Work"), f.unfiledMembershipTitles(native, row), "the provider label memberships are kept")
            c.check(f.dirty(row) && f.phones(row).contains("5550181")) { "the local edit stays pending" }
        }
        f.syncOk(native, c, "recovery sync without a fault")
        val final = f.serverContent("nc-a")
        c.expect(listOf("Family", "Work"), serverCategories(final), "the kept edit uploads with its labels once they are readable")
        c.check(final.contains("5550181") && !f.dirty(row)) { "the kept edit reaches the server" }
    }

    /** #934 S9 (code review F1): an unreadable used-membership enumeration deletes no label group. */
    private fun nullMembershipEnumerationDeletesNothing(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Null enumeration labels", listOf(
            "ne-a" to catCard("ne-a", "CATEGORIES:Family"),
            "ne-b" to catCard("ne-b", "CATEGORIES:Work")))
        val a = f.rawId(native, "ne-a")
        val b = f.rawId(native, "ne-b")
        val groupsBefore = f.unfiledGroups(native)
        if (groupsBefore.values.sorted() != listOf("Family", "Work")) c.stop("the downloaded label groups exist before the fault")
        withFaultSession(f) { session ->
            f.unarmedTransportSync(native, session)
            c.expect(groupsBefore, f.unfiledGroups(native), "a readable enumeration with every label group in use deletes nothing")
            val uploads = f.itemUploadRequests().size
            val outcome = f.faultedSync(native, session, io.silentsuite.sync.resource.CategoryQueryFaultProvider.usedMembershipEnumeration())
            c.check(outcome != success) { "an unknown membership enumeration is not reported as a successful sync" }
            c.expect(groupsBefore, f.unfiledGroups(native), "no label group is deleted while memberships are unknown")
            c.expect(listOf("Family"), f.unfiledMembershipTitles(native, a), "ne-a keeps its label membership")
            c.expect(listOf("Work"), f.unfiledMembershipTitles(native, b), "ne-b keeps its label membership")
            c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded")
        }
        f.addPhone(a, "5550190")
        f.syncOk(native, c, "native edit after the fault")
        c.expect(listOf("Family"), serverCategories(f.serverContent("ne-a")), "a later edit uploads the kept labels")
    }

    /** #934 S10 (code review F1): an unreadable unprojected-row scan stops recovery and upload instead of skipping them. */
    private fun nullCandidateScanStopsRecovery(f: NativeStore, c: CategoryChecks) {
        val native = f.populated("Null scan labels", listOf(
            "ns-l" to catCard("ns-l", "CATEGORIES:Family", "TEL:5550200")))
        val row = f.rawId(native, "ns-l")
        val serverBefore = f.serverContent("ns-l")
        val itemsBefore = f.liveServerItems()
        withFaultSession(f) { session ->
            f.unarmedTransportSync(native, session)
            f.stripCategoryProjectionAsSyncAdapter(native, listOf(row))
            categoryFixture(f.cachedEtag("ns-l") != null && f.rawString(row, ContactsContract.RawContacts.SYNC4) == null &&
                f.groupRowIds(row).isEmpty() && !f.dirty(row)) { "a row modelled as populated before the fix, with its cached item" }
            f.addPhone(row, "5550201")
            val uploads = f.itemUploadRequests().size
            val outcome = f.faultedSync(native, session, io.silentsuite.sync.resource.CategoryQueryFaultProvider.unprojectedCandidateScan())
            c.check(outcome != success) { "an unknown unprojected-row scan is not reported as a successful sync" }
            c.expect(uploads, f.itemUploadRequests().size, "nothing is uploaded while unprojected rows are unknown")
            c.expect(serverBefore, f.serverContent("ns-l"), "the server's labels are untouched")
            c.expect(itemsBefore, f.liveServerItems(), "no server item is created")
            c.check(f.dirty(row) && f.phones(row).contains("5550201")) { "the local edit stays pending" }
            c.check(f.rawString(row, ContactsContract.RawContacts.SYNC4) == null) { "the row is not certified without recovery" }
        }
        f.syncOk(native, c, "recovery sync without a fault")
        val final = f.serverContent("ns-l")
        c.expect(listOf("Family"), serverCategories(final), "recovery restores the labels before the kept edit uploads")
        c.check(final.contains("5550201") && !f.dirty(row)) { "the kept edit reaches the server" }
        c.expect(listOf("Family"), f.unfiledMembershipTitles(native, row), "the provider labels are recovered")
    }

    /**
     * #934 S11 (visibility): before labels were mapped, a labelled contact without group-vCard membership was
     * ungrouped and shown through the address book's UNGROUPED_VISIBLE=1 setting. Its new label-group
     * memberships must keep it visible (the provider uses MAX(GROUP_VISIBLE) once a contact has any membership),
     * and a visibility the user later chooses for a label group must not be reset by a sync.
     */
    private fun labelledContactsStayVisible(f: NativeStore, c: CategoryChecks) {
        val resolver = f.context.contentResolver
        fun <T> settle(timeoutMillis: Long, read: () -> T?, done: (T?) -> Boolean): T? {
            val deadline = SystemClock.uptimeMillis() + timeoutMillis
            var value = read()
            while (!done(value) && SystemClock.uptimeMillis() < deadline) {
                SystemClock.sleep(25)
                value = read()
            }
            return value
        }
        fun contactId(rawId: Long): Long? = f.rawString(rawId, ContactsContract.RawContacts.CONTACT_ID)?.toLong()
        fun inVisibleGroup(contactId: Long): Int? = resolver.query(
            ContentUris.withAppendedId(ContactsContract.Contacts.CONTENT_URI, contactId),
            arrayOf(ContactsContract.Contacts.IN_VISIBLE_GROUP), null, null, null)
            ?.use { cursor -> if (cursor.moveToNext() && !cursor.isNull(0)) cursor.getInt(0) else null }
            ?: throw IllegalStateException("FIXTURE #934: null contacts cursor")
        fun groupVisible(groupId: Long): Int? = resolver.query(
            ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, groupId),
            arrayOf(ContactsContract.Groups.GROUP_VISIBLE), null, null, null)
            ?.use { cursor -> if (cursor.moveToNext() && !cursor.isNull(0)) cursor.getInt(0) else null }
            ?: throw IllegalStateException("FIXTURE #934: null groups cursor")

        val native = f.populated("Visible labels", listOf(
            "vis-u" to catCard("vis-u", "TEL:5550210"),
            "vis-l" to catCard("vis-l", "CATEGORIES:Family", "TEL:5550211")))
        val ungroupedVisible = resolver.query(ContactsContract.Settings.CONTENT_URI,
            arrayOf(ContactsContract.Settings.UNGROUPED_VISIBLE),
            "${ContactsContract.Settings.ACCOUNT_NAME}=? AND ${ContactsContract.Settings.ACCOUNT_TYPE}=?",
            arrayOf(native.name, native.type), null)
            ?.use { cursor -> if (cursor.moveToNext() && !cursor.isNull(0)) cursor.getInt(0) else null }
        categoryFixture(ungroupedVisible == 1) { "the address book has the production UNGROUPED_VISIBLE=1 setting (was $ungroupedVisible)" }
        val unlabelled = f.rawId(native, "vis-u")
        val labelled = f.rawId(native, "vis-l")
        categoryFixture(f.groupRowIds(unlabelled).isEmpty()) { "the control contact has no group membership" }
        val family = f.unfiledGroups(native).entries.firstOrNull { it.value == "Family" }?.key
            ?: c.stop("the downloaded label has no label group")
        if (family !in f.groupRowIds(labelled)) c.stop("the labelled contact is not in its label group")

        val controlId = settle(10_000, { contactId(unlabelled) }) { it != null }
        val labelledId = settle(10_000, { contactId(labelled) }) { it != null }
        categoryFixture(controlId != null && labelledId != null) { "both raw contacts were aggregated" }
        val control = settle(5_000, { inVisibleGroup(controlId!!) }) { it == 1 }
        categoryFixture(control == 1) { "the unlabelled control contact is visible as ungrouped (was $control)" }

        val visible = settle(5_000, { inVisibleGroup(labelledId!!) }) { it == 1 }
        c.expect(1, visible, "a contact whose only memberships are label groups stays visible")
        c.expect(1, groupVisible(family), "a new label group is created visible")

        // A visibility the user chooses for a label group (a non-sync-adapter update, as a Contacts app makes it)
        // is theirs: a later sync that re-delivers the contact keeps it.
        val chosen = resolver.update(ContentUris.withAppendedId(ContactsContract.Groups.CONTENT_URI, family),
            ContentValues().apply { put(ContactsContract.Groups.GROUP_VISIBLE, 0) }, null, null)
        categoryFixture(chosen == 1 && groupVisible(family) == 0) { "the user's visibility choice was stored" }
        f.changeRemote("vis-l", catCard("vis-l", "CATEGORIES:Family", "TEL:5550212"))
        f.recache()
        f.syncOk(native, c, "re-delivery after a visibility choice")
        categoryFixture(f.phones(labelled).contains("5550212")) { "the re-delivered contact was applied" }
        c.expect(0, groupVisible(family), "a sync keeps the visibility the user chose for a label group")
    }

    /** Populates [entries] into a new native address book through a real sync and returns it. */
    private fun NativeStore.populated(name: String, entries: List<Pair<String, String>>): Account {
        book(name, entries)
        val native = createNative()
        assertEquals(success, sync(native))
        return native
    }

    @Test
    fun contactsNativeStoreRepopulatesRecreatedAddressBookFromCachedCursor() = withNativeStore("native-recreated") { f ->
        val first = f.populated("Recreated contacts",
            people("a", "b", "c", "d") + ("g" to nativeGroupVcard("g", "Group G", listOf("a", "b"))))
        assertEquals(listOf("a", "b", "c", "d"), f.liveUids(first))
        assertEquals(setOf("a", "b"), f.members(first, f.groupId(first, "g")))
        f.removeNative(first)
        val recreated = f.createNative()
        f.upload(people("e"))
        f.recache()
        assertEquals(success, f.sync(recreated))
        assertEquals("every live remote contact is in the recreated native address book",
            listOf("a", "b", "c", "d", "e"), f.liveUids(recreated))
        assertEquals(setOf("a", "b"), f.members(recreated, f.groupId(recreated, "g")))
        // #934 additions, each in its own book after the original assertions above.
        runCategoryScenarios(
            "S2 legacy live-cache recovery" to { c: CategoryChecks -> legacyRowsRecoverFromCache(f, c) },
            "S5 stale cache basis" to { c: CategoryChecks -> staleCacheBasisNeverUploads(f, c) },
            "S8 null label-group classification" to { c: CategoryChecks -> nullClassificationNeverUploads(f, c) },
            "S9 null used-membership enumeration" to { c: CategoryChecks -> nullMembershipEnumerationDeletesNothing(f, c) },
            "S10 null unprojected-candidate scan" to { c: CategoryChecks -> nullCandidateScanStopsRecovery(f, c) },
        )
    }

    @Test
    fun contactsNativeStoreRestoresMissingRowsAndMembershipsOfUnmarkedAddressBook() = withNativeStore("native-unmarked") { f ->
        val native = f.populated("Unmarked contacts",
            people("a", "b", "c", "d") + ("g" to nativeGroupVcard("g", "Group G", listOf("a", "b"))))
        f.addPhone(f.rawId(native, "c"), "5550102")
        f.userDelete(f.rawId(native, "d"))
        f.hardDelete(native, "a")
        f.hardDelete(native, "b")
        f.clearSlot(native)
        assertEquals(success, f.sync(native))
        assertEquals("missing rows of an address book without a completion marker are restored",
            listOf("a", "b", "c"), f.liveUids(native))
        assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "g")))
        assertTrue(f.phones(f.rawId(native, "c")).contains("5550102"))
        assertTrue(f.serverContent("c").contains("5550102"))
        assertTrue(f.serverDeleted("d"))
        // #934 additions, each in its own book after the original assertions above.
        runCategoryScenarios(
            "S1 label round trip" to { c: CategoryChecks -> categoryLabelRoundTrip(f, c) },
            "S4 provider-created first upload" to { c: CategoryChecks -> nativeCreatedFirstUpload(f, c) },
            "S11 labelled contacts stay visible" to { c: CategoryChecks -> labelledContactsStayVisible(f, c) },
        )
    }

    @Test
    fun contactsNativeStoreReplayContinuesPastTheCachedCollectionTokenAndCertifiesOnlyADonePage() = withNativeStore("native-pages") { f ->
        f.fake.itemPageSize = 2
        // Four items, then the cache: the cached collection token is the cursor that ends the second page.
        val first = f.populated("Paged contacts", people("a", "b", "c", "d"))
        f.upload(people("e", "f", "g"))  // not cached again, so the cached collection token stays at d
        f.removeNative(first)
        val recreated = f.createNative()
        assertEquals(success, f.sync(recreated))
        assertEquals("the listing continues past the page whose cursor equals the cached collection token",
            listOf("a", "b", "c", "d", "e", "f", "g"), f.liveUids(recreated))
        val cursor = requireNotNull(f.cursor())
        f.fake.requests.clear()
        assertEquals(success, f.sync(recreated))
        val lists = f.itemListRequests()
        assertTrue("an incremental request follows a completed listing", lists.isNotEmpty())
        lists.forEach { line -> assertTrue(line, line.substringAfter('?', "").split('&').contains("stoken=$cursor")) }
        f.recache()
        f.fake.requests.clear()
        assertEquals(success, f.sync(recreated))
        assertEquals(emptyList<String>(), f.itemListRequests())

        f.fake.itemPageSize = 1
        val oversized = nativeVcard("big", "Big").replace("END:VCARD", "NOTE:" + "x".repeat(550_000) + "\r\nEND:VCARD")
        f.upload(listOf("group" to nativeGroupVcard("group", "Group", listOf("big", "later")),
            "big" to oversized) + people("later"))
        f.recache()
        assertEquals(SyncManager.ProviderOutcome.FAILURE, f.sync(recreated))
        assertTrue("later page was applied", "later" in f.liveUids(recreated))
        assertFalse("no partial contact", "big" in f.liveUids(recreated))
        assertEquals(null, f.cachedEtag("big"))
        val group = f.groupId(recreated, "group")
        assertTrue(f.pendingMembers(group) != null)
        f.changeRemote("big", nativeVcard("big", "Fixed"))
        assertEquals(success, f.sync(recreated))
        assertEquals(setOf("big", "later"), f.members(recreated, group))
        assertEquals(f.serverEtag("big"), f.cachedEtag("big"))

        val row = f.rawId(recreated, "big")
        val previous = f.cachedEtag("big")
        f.changeRemote("big", oversized)
        f.recache()
        assertEquals(SyncManager.ProviderOutcome.FAILURE, f.sync(recreated))
        f.addPhone(row, "5551234")
        f.fake.requests.clear()
        assertEquals(SyncManager.ProviderOutcome.FAILURE, f.sync(recreated))
        assertTrue(f.itemUploadRequests().isEmpty())
        assertEquals(previous, f.cachedEtag("big"))
        assertTrue(f.dirty(row))
        assertEquals(listOf("5551234"), f.phones(row))
        assertEquals(oversized, f.serverContent("big"))
    }

    @Test
    fun contactsNativeStoreStalledReplayLeavesNoMarkerAndRetriesExactly() = withNativeStore("native-stalled") { f ->
        f.fake.itemPageSize = 2
        val native = f.populated("Stalled contacts", people("a", "b", "c", "d"))
        f.hardDelete(native, "a")
        f.hardDelete(native, "b")
        f.clearSlot(native)
        f.upload(people("e"))
        f.recache()
        f.fake.stallItemList(f.colUid, FakeEtebaseServer.Stall.SAME_CURSOR)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, f.sync(native))
        assertTrue(f.slot(native)?.isNotEmpty() != true)
        f.fake.stallItemList(f.colUid, null)
        assertEquals(success, f.sync(native))
        assertEquals("the retry after a stalled listing restores every live contact exactly once",
            listOf("a", "b", "c", "d", "e"), f.liveUids(native))
    }

    @Test
    fun contactsNativeStoreCancelledReplayLeavesNoMarkerAndKeepsTheEdit() = withNativeStore("native-cancelled") { f ->
        val native = f.populated("Cancelled contacts", people("a", "b", "c", "d"))
        f.hardDelete(native, "a")
        f.clearSlot(native)
        f.upload(people("e"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        assertTrue(f.liveUids(native).contains("c"))
        f.addPhone(f.rawId(native, "c"), "5550103")
        run.first.interrupt()
        hold.release()
        val outcome = f.join(run)
        assertTrue("the interrupted run ended with a provider outcome, not a crash: $outcome",
            outcome is SyncManager.ProviderOutcome)
        assertTrue("the interrupted run did not complete: $outcome", outcome != success)
        assertTrue(f.slot(native)?.isNotEmpty() != true)
        assertEquals(success, f.sync(native))
        assertEquals("the retry after a cancelled listing restores every live contact exactly once",
            listOf("a", "b", "c", "d", "e"), f.liveUids(native))
        assertTrue(f.phones(f.rawId(native, "c")).contains("5550103"))
        assertTrue(f.serverContent("c").contains("5550103"))
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateEditOfARowDeletedOnTheServer() = withNativeStore("native-late-tombstone") { f ->
        val native = f.populated("Tombstone contacts", people("a", "b", "c", "d", "e"))
        f.clearSlot(native)
        f.deleteRemote("e")
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        f.addPhone(f.rawId(native, "e"), "5550107")
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("a native edit made during the listing outlives the server's deletion",
            f.liveUids(native).contains("e"))
        assertTrue(f.phones(f.rawId(native, "e")).contains("5550107"))
        assertTrue(f.dirty(f.rawId(native, "e")))
        // Local wins: the next run uploads the edited row again.
        assertEquals(success, f.sync(native))
        assertTrue(f.liveUids(native).contains("e"))
        assertFalse(f.serverDeleted("e"))
        assertTrue(f.serverContent("e").contains("5550107"))
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateMembershipEditOfAContactSharedWithAnotherGroup() = withNativeStore("native-shared-member") { f ->
        val native = f.populated("Shared member contacts", people("a", "b", "c", "d") +
            ("g" to nativeGroupVcard("g", "Group G", listOf("a", "c"))) +
            ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        f.clearSlot(native)
        // Another device renames G, so G's members are applied again while C's new H membership is pending.
        f.changeRemote("g", nativeGroupVcard("g", "Group G renamed", listOf("a", "c")))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val h = f.groupId(native, "h")
        assertTrue(f.members(native, f.groupId(native, "g")).contains("c"))
        assertFalse(f.members(native, h).contains("c"))
        f.addToGroup(f.rawId(native, "c"), h)
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("applying another group keeps a membership edit made during the listing",
            f.members(native, f.groupId(native, "h")).contains("c"))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
        // Next run: the cursor equals the cached collection token, so the fetch is skipped.
        assertEquals(success, f.sync(native))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "h")))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
        assertTrue(f.serverContent("h").contains("urn:uuid:c"))
        assertTrue(f.serverContent("h").contains("urn:uuid:a"))
        assertTrue(f.serverContent("g").contains("urn:uuid:c"))
        // A refreshed collection makes the fetch return the uploaded revisions.
        f.recache()
        assertEquals(success, f.sync(native))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "h")))
        assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
    }

    @Test
    fun contactsNativeStoreReplayAppliesBothServerAddedSharedMembers() {
        withNativeStore("native-both-shared") { f ->
            val native = f.populated("Both shared contacts", people("a", "b", "c", "d") +
                ("g" to nativeGroupVcard("g", "Group G", listOf("a"))) +
                ("h" to nativeGroupVcard("h", "Group H", listOf("c"))))
            // Each group gains the other group's member on the server, so either application order exposes a wipe.
            f.changeRemote("g", nativeGroupVcard("g", "Group G", listOf("a", "c")))
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("c", "a")))
            f.recache()
            f.clearSlot(native)
            fun memberships() = mapOf(
                "g" to f.members(native, f.groupId(native, "g")),
                "h" to f.members(native, f.groupId(native, "h")))
            val complete = mapOf("g" to setOf("a", "c"), "h" to setOf("a", "c"))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals("both groups keep every server member", complete, memberships())
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(complete, memberships())
            listOf("g", "h").forEach { group ->
                assertTrue(f.serverContent(group).contains("urn:uuid:a"))
                assertTrue(f.serverContent(group).contains("urn:uuid:c"))
            }
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(complete, memberships())
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateGroupEditWithIncomingServerMembers() {
        withNativeStore("native-late-group-edit") { f ->
            val native = f.populated("Late group edit contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a", "b")))
            f.recache()
            f.clearSlot(native)
            val hold = f.holdItemList()
            f.fake.requests.clear()
            val run = f.syncInBackground(native)
            hold.awaitArrival()
            f.retitleGroup(f.groupId(native, "h"), "Local title")
            hold.release()
            assertEquals(success, f.join(run))
            assertEquals("a group edited during the listing keeps the server's members",
                setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
            assertTrue(f.groupDirty(f.groupId(native, "h")))
            // Next run: the cursor equals the cached collection token, so the fetch is skipped.
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue(f.serverContent("h").contains("urn:uuid:b"))
            assertTrue(f.serverContent("h").contains("Local title"))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsALateMembershipRemovalAgainstTheServerList() {
        withNativeStore("native-late-removal") { f ->
            val native = f.populated("Late removal contacts", people("a", "b", "c", "d") +
                ("g" to nativeGroupVcard("g", "Group G", listOf("a", "c"))) +
                ("h" to nativeGroupVcard("h", "Group H", listOf("a", "c"))))
            f.changeRemote("h", nativeGroupVcard("h", "Group H renamed", listOf("a", "c")))
            f.recache()
            f.clearSlot(native)
            val hold = f.holdItemList()
            f.fake.requests.clear()
            val run = f.syncInBackground(native)
            hold.awaitArrival()
            val h = f.groupId(native, "h")
            assertTrue(f.members(native, h).contains("c"))
            f.removeFromGroup(f.rawId(native, "c"), h)
            hold.release()
            assertEquals(success, f.join(run))
            assertEquals("a membership removed during the listing stays removed",
                setOf("a"), f.members(native, f.groupId(native, "h")))
            assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertFalse(f.serverContent("h").contains("urn:uuid:c"))
            assertTrue(f.serverContent("h").contains("urn:uuid:a"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
            assertEquals(setOf("a", "c"), f.members(native, f.groupId(native, "g")))
        }
    }

    @Test
    fun contactsNativeStoreRetryNeverUploadsAnUnreconciledGroupEdit() {
        withNativeStore("native-unreconciled-retry") { f ->
            f.fake.itemPageSize = 2
            val native = f.populated("Unreconciled retry contacts",
                people("a", "b", "c", "d") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            // Listing order is the order of the last upload: a, b, c, d, then the changed H, then e and f.
            // With two entries a page, H is applied on page three before page four is held.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a", "b")))
            f.upload(people("e", "f"))
            f.recache()
            f.clearSlot(native)
            val hold = f.fake.hold("GET", nativeItemList, skip = 3)
            f.fake.requests.clear()
            val run = f.syncInBackground(native)
            hold.awaitArrival()
            assertTrue(f.liveUids(native).containsAll(listOf("a", "b", "c", "d")))
            val h = f.groupId(native, "h")
            assertEquals(setOf("a"), f.members(native, h))
            f.retitleGroup(h, "Local title")
            run.first.interrupt()
            hold.release()
            val outcome = f.join(run)
            assertTrue("the interrupted run ended with a provider outcome, not a crash: $outcome",
                outcome is SyncManager.ProviderOutcome)
            assertTrue("the interrupted run did not complete: $outcome", outcome != success)
            assertTrue(f.slot(native)?.isNotEmpty() != true)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue("the retry does not upload the group before its server members are merged",
                f.serverContent("h").contains("urn:uuid:b"))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
            assertTrue(f.groupDirty(f.groupId(native, "h")))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue(f.serverContent("h").contains("urn:uuid:b"))
            assertTrue(f.serverContent("h").contains("Local title"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertEquals("Local title", f.groupTitle(f.groupId(native, "h")))
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsALocalRemovalWhoseServerListStillHasTheMember() {
        withNativeStore("native-durable-removal") { f ->
            val native = f.populated("Durable removal contacts",
                people("a", "b", "c") + ("g" to nativeGroupVcard("g", "Group G", listOf("a", "c"))))
            val g = f.groupId(native, "g")
            f.removeFromGroup(f.rawId(native, "c"), g)
            assertEquals(setOf("a"), f.members(native, g))
            assertEquals(setOf("a", "c"), f.cachedMembers(native, g))
            f.clearSlot(native)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "g")))
            assertTrue(f.liveUids(native).contains("c"))
            assertTrue(f.groupDirty(f.groupId(native, "g")))
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertFalse(f.serverContent("g").contains("urn:uuid:c"))
            assertTrue(f.serverContent("g").contains("urn:uuid:a"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "g")))
        }
    }

    @Test
    fun contactsNativeStoreReplayNeverTurnsAPartlyAppliedServerMemberIntoALocalAddition() {
        withNativeStore("native-partly-applied") { f ->
            val native = f.populated("Partly applied contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            val h = f.groupId(native, "h")
            assertEquals(setOf("a"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            // The prefix of an interrupted reconciliation against S0 = {a, b}: b's membership row was
            // inserted, its cached row was not, and S0 is still pending.
            f.insertMembershipAsSyncAdapter(native, f.rawId(native, "b"), h)
            f.stagePendingAsSyncAdapter(native, h, listOf("a", "b"))
            assertEquals(setOf("a", "b"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            assertTrue(f.pendingMembers(h) != null)
            assertFalse(f.dirty(f.rawId(native, "b")))
            assertFalse(f.groupDirty(h))
            // Meanwhile the server list is S1 = {a}.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a")))
            f.recache()
            f.clearSlot(native)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals("a partly applied server member is not kept as a local addition",
                setOf("a"), f.members(native, f.groupId(native, "h")))
            assertTrue(f.liveUids(native).contains("b"))
            assertFalse(f.groupDirty(f.groupId(native, "h")))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertFalse(f.serverContent("h").contains("urn:uuid:b"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
            assertFalse(f.serverContent("h").contains("urn:uuid:b"))
        }
    }

    @Test
    fun contactsNativeStoreReplayWithholdsAnUploadedGroupWhoseDirtyFlagWasNotCleared() {
        withNativeStore("native-uncleared-upload") { f ->
            val native = f.populated("Uncleared upload contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            val h = f.groupId(native, "h")
            f.keepDirtyWithoutETagAsSyncAdapter(native, h)
            // Setup guards: a server-known filename, no eTag, still dirty, members {a}.
            assertTrue(f.groupFileNameAndETag(h).first != null)
            assertEquals(null, f.groupFileNameAndETag(h).second)
            assertTrue(f.groupDirty(h))
            assertEquals(setOf("a"), f.members(native, h))
            // Meanwhile another device adds b on the server.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a", "b")))
            f.recache()
            f.clearSlot(native)
            f.fake.requests.clear()  // boundary: only the replay's requests count
            assertEquals(success, f.sync(native))
            assertTrue("a replay never uploads a server-known group before its server members are merged",
                f.serverContent("h").contains("urn:uuid:b"))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
            assertTrue(f.groupDirty(f.groupId(native, "h")))
            assertTrue(f.slot(native)?.isNotEmpty() == true)
            // The next run uploads the merged list.
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertTrue(f.serverContent("h").contains("urn:uuid:a"))
            assertTrue(f.serverContent("h").contains("urn:uuid:b"))
            assertFalse(f.groupDirty(f.groupId(native, "h")))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a", "b"), f.members(native, f.groupId(native, "h")))
        }
        contactAndGroupEditsMadeDuringUploadStayQueued()
        calendarEditMadeDuringUploadStaysQueued()
        emptiedDeletionWrittenByTheWebIsRecognised()
        emptiedDeletionKeepsARestoredContact(beforeItsUpload = false)
        emptiedDeletionKeepsARestoredContact(beforeItsUpload = true)
        emptiedDeletionReplacesOneThatCannotBeDecoded()
    }

    /** The real client reads the deletions from packages/core/src/etebase/emptied-deletion.test.ts. */
    private fun emptiedDeletionWrittenByTheWebIsRecognised() {
        val vector = org.json.JSONObject(InstrumentationRegistry.getInstrumentation().context.assets
            .open("emptied-deletion.json").bufferedReader().use { it.readText() })
        val uid = vector.getString("collectionUid")
        val fake = FakeEtebaseServer()
        val http = okhttp3.OkHttpClient.Builder().addInterceptor(fake).build()
        fun upload(path: String, field: String) {
            val bytes = android.util.Base64.decode(vector.getString(field), android.util.Base64.NO_WRAP)
            val request = okhttp3.Request.Builder().url(fake.baseUrl + "api/v1/" + path)
                .post(bytes.toRequestBody()).build()
            http.newCall(request).execute().use { assertTrue("upload of the web's $field", it.isSuccessful) }
        }
        upload("collection/", "collection")
        upload("collection/$uid/item/batch/", "batch")
        val colMgr = com.etebase.client.Account.restore(
            com.etebase.client.Client.create(http, fake.baseUrl), vector.getString("saved"), null).collectionManager
        val entries = colMgr.getItemManager(colMgr.fetch(uid)).list().data
            .map { io.silentsuite.sync.CachedItem(it, it.meta, it.contentString) }
        assertEquals(2, entries.size)
        entries.forEach { assertTrue(it.item.verify() && it.item.isDeleted && it.content.isEmpty()) }
        val emptied = entries.single { it.item.uid == vector.getString("emptiedUid") }
        assertEquals("emptied-contact", emptied.meta.name)
        assertEquals(0L, emptied.meta.mtime)
        // An ordinary deletion made on the web is empty too, and stays recoverable from its history.
        val deletedOnTheWeb = entries.single { it.item.uid == vector.getString("webDeletionUid") }
        assertTrue("only the cleanup writes mtime 0", deletedOnTheWeb.meta.mtime != 0L)
    }

    /** A restored contact is a new item, so the emptied deletion of its old item never touches it. */
    private fun emptiedDeletionKeepsARestoredContact(beforeItsUpload: Boolean) = withNativeStore("native-emptied-restore") { f ->
        val native = f.populated("Restored contacts", people("a", "b"))
        f.deleteRemote("a")
        f.recache()
        assertEquals(success, f.sync(native))
        assertEquals(listOf("b"), f.liveUids(native))
        if (beforeItsUpload) {
            f.emptyRemote("a")
            f.recache()
            val hold = f.holdItemList()
            val run = f.syncInBackground(native)
            try {
                hold.awaitArrival()
                f.restoreContact(native, nativeVcard("a", "Person a"))
            } finally {
                hold.release()
            }
            assertEquals(success, f.join(run))
            assertTrue("the restored contact still waits for its upload", f.dirty(f.rawId(native, "a")))
            assertEquals(success, f.sync(native))
        } else {
            f.restoreContact(native, nativeVcard("a", "Person a"))
            assertEquals(success, f.sync(native))
            f.emptyRemote("a")
        }
        f.recache()
        assertEquals(success, f.sync(native))
        assertEquals("the emptied deletion arrived", f.serverEtag("a"), f.cachedEtag("a"))
        assertEquals("the restored contact stays, once", listOf("a", "b"), f.liveUids(native))
        val restored = f.rawId(native, "a")
        assertFalse(f.dirty(restored))
        val itemUid = requireNotNull(f.rawString(restored, ContactsContract.RawContacts.SOURCE_ID))
        assertTrue("the restored contact is another item", itemUid != f.itemUid("a"))
        assertTrue(f.serverItemContent(itemUid).contains("Person a"))
        assertTrue("the old item stays deleted", f.serverDeleted("a"))
    }

    /**
     * A server restored from a database older than its files can list a deletion that cannot be decoded.
     * Once cached, it must not fail every later sync of the address book.
     */
    private fun emptiedDeletionReplacesOneThatCannotBeDecoded() = withNativeStore("native-lost-content") { f ->
        val native = f.populated("Lost content", people("a", "b", "c"))
        val lost = listOf("a", "b")
        lost.forEach { f.deleteRemote(it) }
        f.fake.loseContent(f.colUid, f.itemUid("a"))
        f.fake.loseContent(f.colUid, f.itemUid("b"), forgetChunks = true)
        f.recache()
        assertEquals(success, f.sync(native))
        assertEquals(listOf("c"), f.liveUids(native))
        lost.forEach {
            assertTrue("the cached deletion of $it cannot be decoded",
                runCatching { f.cachedEtag(it) }.exceptionOrNull() is com.etebase.client.exceptions.EtebaseException)
        }
        lost.forEach { f.emptyRemote(it) }
        f.recache()
        assertEquals(success, f.sync(native))
        lost.forEach { assertEquals("the deletion of $it was replaced", f.serverEtag(it), f.cachedEtag(it)) }
        assertEquals(listOf("c"), f.liveUids(native))
    }

    private fun contactAndGroupEditsMadeDuringUploadStayQueued() = withNativeStore("native-upload-race") { f ->
        val native = f.populated("Contacts upload", people("a", "b", "c", "d") +
            ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        val group = f.groupId(native, "h")
        val a = f.rawId(native, "a")
        val b = f.rawId(native, "b")
        f.addPhone(a, "5550101")
        f.retitleGroup(group, "Title being sent")
        // Give the run an incremental listing that includes the batch it is about to send.
        f.changeRemote("d", nativeVcard("d", "Person d from the server"))
        f.recache()
        f.fake.requests.clear()
        val hold = f.holdUpload()
        val run = f.syncInBackground(native)
        try {
            hold.awaitArrival()
            f.addPhone(a, "5550102")
            f.retitleGroup(group, "Title changed in flight")
            f.removeFromGroup(a, group)
            f.addToGroup(b, group)
        } finally {
            hold.release()
        }
        assertEquals(success, f.join(run))
        assertTrue(f.itemListRequests().isNotEmpty())
        assertEquals(1, f.itemUploadRequests().size)
        assertTrue("the accepted contact is the payload sent before the edit", f.serverContent("a").contains("5550101"))
        assertFalse(f.serverContent("a").contains("5550102"))
        assertEquals("Title changed in flight", f.groupTitle(group))
        assertTrue(f.groupDirty(group))
        assertEquals(setOf("b"), f.members(native, group))
        assertEquals(setOf("a"), f.cachedMembers(native, group))
        assertEquals("1", f.rawString(a, ContactsContract.RawContacts.DIRTY))

        f.recache()
        val listings = f.itemListRequests().size
        assertEquals(success, f.sync(native))
        assertEquals("the upload without a listing leaves the contact revisions for the next fetch",
            listings, f.itemListRequests().size)
        assertTrue(f.serverContent("a").contains("5550102"))
        assertTrue(f.serverContent("h").contains("Title changed in flight"))
        assertTrue(f.serverContent("h").contains("urn:uuid:b"))
        assertFalse(f.serverContent("h").contains("urn:uuid:a"))
        assertEquals(setOf("b"), f.cachedMembers(native, group))
        assertFalse("a quiet group acknowledgment clears the dirty flag", f.groupDirty(group))

        // A membership-only edit dirties the raw contacts. The group row itself can acknowledge cleanly.
        f.retitleGroup(group, "Stable title")
        f.changeRemote("d", nativeVcard("d", "Person d updated again"))
        f.recache()
        val membershipHold = f.holdUpload()
        val membershipRun = f.syncInBackground(native)
        try {
            membershipHold.awaitArrival()
            f.removeFromGroup(b, group)
            f.addToGroup(a, group)
            assertTrue("adding membership dirties the raw contact", f.dirty(a))
            assertTrue("removing membership dirties the raw contact", f.dirty(b))
        } finally {
            membershipHold.release()
        }
        assertEquals(success, f.join(membershipRun))
        assertTrue("the held upload also fetches the earlier contact revisions", f.itemListRequests().size > listings)
        assertFalse(f.groupDirty(group))
        assertEquals(setOf("a"), f.members(native, group))
        assertEquals(setOf("b"), f.cachedMembers(native, group))
        assertTrue("the earlier contact revision leaves the membership addition queued", f.dirty(a))
        assertTrue("the earlier contact revision leaves the membership removal queued", f.dirty(b))
        assertEquals(success, f.sync(native))
        assertTrue(f.serverContent("h").contains("urn:uuid:a"))
        assertFalse(f.serverContent("h").contains("urn:uuid:b"))
    }

    private fun calendarEditMadeDuringUploadStaysQueued() = withNativeStore("calendar-upload-race") { f ->
        fun ics(uid: String, title: String) =
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nBEGIN:VEVENT\r\nUID:$uid\r\n" +
                "DTSTAMP:20300101T000000Z\r\nDTSTART:20300101T100000Z\r\nDTEND:20300101T110000Z\r\n" +
                "SUMMARY:$title\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        f.book("Calendar upload", listOf("event" to ics("event", "Original"), "sibling" to ics("sibling", "Sibling")),
            Constants.ETEBASE_TYPE_CALENDAR)
        val account = requireNotNull(f.main)
        val provider = requireNotNull(f.context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        try {
            val cached = synchronized(f.cache) { f.cache.collectionGet(f.colMgr, f.colUid) }
            LocalCalendar.create(account, provider, cached)
            val local = requireNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, f.colUid))
            fun sync() = CalendarSyncManager(f.context, account, AccountSettings(f.context, account), Bundle(),
                CalendarContract.AUTHORITY, SyncResult(), local, f.fake.baseUrl.toHttpUrl()).use { it.performSync() }
            assertEquals(success, sync())
            val id = requireNotNull(local.findByUid("event")?.id)
            fun edit(title: String) {
                assertEquals(1, f.context.contentResolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, id),
                    ContentValues().apply { put(Events.TITLE, title) }, null, null))
            }
            edit("Title being sent")
            f.changeRemote("sibling", ics("sibling", "Updated elsewhere"))
            f.recache()
            f.fake.requests.clear()
            val hold = f.holdUpload()
            val outcome = AtomicReference<Any?>()
            val thread = Thread { outcome.set(try { sync() } catch (t: Throwable) { t }) }
            thread.start()
            try {
                hold.awaitArrival()
                edit("Title changed in flight")
            } finally {
                hold.release()
                thread.join(60_000)
                if (thread.isAlive) thread.interrupt()
            }
            assertFalse(thread.isAlive)
            assertEquals(success, outcome.get())
            assertTrue(f.itemListRequests().isNotEmpty())
            assertEquals(1, f.itemUploadRequests().size)
            assertTrue(f.serverContent("event").contains("SUMMARY:Title being sent"))
            assertEquals("Title changed in flight", local.findById(id).event?.summary)
            assertTrue(local.hasPendingUpload(id))

            f.recache()
            assertEquals(success, sync())
            assertTrue(f.serverContent("event").contains("SUMMARY:Title changed in flight"))
            assertFalse(local.hasPendingUpload(id))
        } finally {
            provider.delete(CalendarContract.Calendars.CONTENT_URI.buildUpon()
                .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
                .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
                .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, account.type).build(),
                "${CalendarContract.Calendars.ACCOUNT_NAME}=? AND ${CalendarContract.Calendars.ACCOUNT_TYPE}=?",
                arrayOf(account.name, account.type))
            provider.release()
        }
    }

    @Test
    fun contactsNativeStoreGenerationChangeBeforePreReconciliationStopsBeforeListing() {
        withNativeStore("native-generation-prefix") { f ->
            val native = f.populated("Generation prefix contacts",
                people("a", "b", "c") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
            val h = f.groupId(native, "h")
            // The prefix of an interrupted reconciliation against S0 = {a, b}: b's membership row was
            // inserted, its cached row was not, and S0 is still pending.
            f.insertMembershipAsSyncAdapter(native, f.rawId(native, "b"), h)
            f.stagePendingAsSyncAdapter(native, h, listOf("a", "b"))
            val s0 = requireNotNull(f.pendingMembers(h))
            // Setup guards.
            assertEquals(setOf("a", "b"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            assertFalse(f.groupDirty(h))
            // Meanwhile the server list is S1 = {a}.
            f.changeRemote("h", nativeGroupVcard("h", "Group H", listOf("a")))
            f.recache()
            f.clearSlot(native)
            f.fake.requests.clear()  // boundary: only the measured run's requests count
            val outcome = f.syncWithMainGenerationReplacedAfterCapture(native)
            assertEquals("a run that cannot first finish the pending server list never lists the server",
                emptyList<String>(), f.itemListRequests())
            assertTrue("the pending server list S0 is kept for its own reconciliation",
                f.pendingMembers(h)?.contentEquals(s0) == true)
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertTrue("the stopped run did not report success: $outcome", outcome != success)
            assertTrue(f.slot(native)?.isNotEmpty() != true)
            assertEquals(setOf("a", "b"), f.members(native, h))
            assertEquals(setOf("a"), f.cachedMembers(native, h))
            // The retry with the restored generation finishes S0 first, then takes S1.
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals("a partly applied server member is not kept as a local addition",
                setOf("a"), f.members(native, f.groupId(native, "h")))
            assertFalse(f.groupDirty(f.groupId(native, "h")))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertTrue(f.slot(native)?.isNotEmpty() == true)
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(emptyList<String>(), f.itemUploadRequests())
            assertFalse(f.serverContent("h").contains("urn:uuid:b"))
            f.recache()
            f.fake.requests.clear()
            assertEquals(success, f.sync(native))
            assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
        }
    }

    @Test
    fun contactsNativeStoreReplayKeepsADirtyRowEditMadeDuringTheListing() = withNativeStore("native-dirty-row") { f ->
        val native = f.populated("Dirty row contacts", people("a", "b", "c", "d", "e", "f"))
        f.clearSlot(native)
        f.changeRemote("f", nativeVcard("f", "Person f renamed elsewhere"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        f.addPhone(f.rawId(native, "f"), "5550104")
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("a native edit made during the listing is kept",
            f.phones(f.rawId(native, "f")).contains("5550104"))
        assertTrue(f.dirty(f.rawId(native, "f")))
        assertEquals(success, f.sync(native))
        assertTrue(f.serverContent("f").contains("5550104"))
        // #934 addition, in its own book after the original assertions above.
        runCategoryScenarios(
            "S3 dirty cache-miss hold, listing and release" to { c: CategoryChecks -> cacheMissHoldsThenRecovers(f, c) },
            "S6 observed live unusable item stays held" to { c: CategoryChecks -> observedLiveUnusableItemStaysHeld(f, c) },
            "S7 uncaptured destination never releases" to { c: CategoryChecks -> uncapturedDestinationNeverReleases(f, c) },
        )
    }

    @Test
    fun contactsNativeStoreReplayKeepsAMembershipEditMadeDuringTheListing() = withNativeStore("native-membership") { f ->
        val native = f.populated("Membership contacts",
            people("a", "b", "c", "d") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        f.clearSlot(native)
        f.changeRemote("h", nativeGroupVcard("h", "Group H renamed", listOf("a")))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val group = f.groupId(native, "h")
        assertFalse(f.members(native, group).contains("c"))
        f.addToGroup(f.rawId(native, "c"), group)
        hold.release()
        assertEquals(success, f.join(run))
        assertTrue("a membership edit made during the listing is kept",
            f.members(native, f.groupId(native, "h")).contains("c"))
        // Next run: the cursor equals the cached collection token, so the fetch is skipped.
        assertEquals(success, f.sync(native))
        assertTrue(f.members(native, f.groupId(native, "h")).contains("c"))
        assertTrue(f.serverContent("h").contains("urn:uuid:c"))
        // A refreshed collection makes the fetch return the uploaded revisions.
        f.recache()
        assertEquals(success, f.sync(native))
        assertTrue(f.members(native, f.groupId(native, "h")).contains("c"))
    }

    @Test
    fun contactsNativeStoreReadOnlyReplayKeepsServerGroupContentAndMembership() = withNativeStore("native-read-only") { f ->
        val native = f.populated("Shared contacts",
            people("a", "b", "c", "d") + ("h" to nativeGroupVcard("h", "Group H", listOf("a"))))
        f.changeRemote("h", nativeGroupVcard("h", "Group H renamed", listOf("a")))
        f.fake.setAccessLevel(f.colUid, 0L)
        f.recache()
        LocalAddressBook(f.context, native, null).readOnly = true
        f.clearSlot(native)
        val hold = f.holdItemList()
        f.fake.requests.clear()  // boundary: only the measured run's requests count
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val group = f.groupId(native, "h")
        f.retitleGroup(group, "Local title")
        f.addToGroup(f.rawId(native, "c"), group)
        hold.release()
        assertEquals(success, f.join(run))
        assertEquals("Group H renamed", f.groupTitle(f.groupId(native, "h")))
        assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
        assertEquals(emptyList<String>(), f.itemUploadRequests())
        f.fake.requests.clear()  // a fresh boundary for the second measured run
        assertEquals(success, f.sync(native))
        assertEquals("Group H renamed", f.groupTitle(f.groupId(native, "h")))
        assertEquals(setOf("a"), f.members(native, f.groupId(native, "h")))
        assertEquals(emptyList<String>(), f.itemUploadRequests())
    }

    @Test
    fun contactsNativeStoreReplayNeverCertifiesAReplacedNativeGeneration() = withNativeStore("native-replaced") { f ->
        val first = f.populated("Replaced contacts", people("a", "b", "c", "d"))
        f.clearSlot(first)
        f.upload(people("x"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(first)
        hold.awaitArrival()
        f.removeNative(first)
        val replacement = f.createNative()
        assertEquals(first, replacement)
        hold.release()
        f.join(run)  // the old run's own outcome is the inherited race, not asserted here
        f.hardDeleteIfPresent(replacement, "a")
        f.hardDeleteIfPresent(replacement, "x")
        assertEquals(success, f.sync(replacement))
        assertEquals("a same-name replacement is refilled, never certified by the old run",
            listOf("a", "b", "c", "d", "x"), f.liveUids(replacement))
    }

    @Test
    fun contactsNativeStoreReplayNeverCertifiesAReplacedMainGeneration() = withNativeStore("native-main-replaced") { f ->
        val native = f.populated("Main replaced contacts", people("a", "b", "c", "d"))
        f.clearSlot(native)
        f.upload(people("x"))
        f.recache()
        val hold = f.holdItemList()
        val run = f.syncInBackground(native)
        hold.awaitArrival()
        val owner = requireNotNull(f.main)
        check(AccountSettings.writeVerified(f.manager, owner, AccountSettings.KEY_CREATION_ID, "${f.generation}-replaced"))
        hold.release()
        f.join(run)
        check(AccountSettings.writeVerified(f.manager, owner, AccountSettings.KEY_CREATION_ID, f.generation))
        f.hardDeleteIfPresent(native, "a")
        f.hardDeleteIfPresent(native, "x")
        assertEquals(success, f.sync(native))
        assertEquals("a run that saw another main generation certifies nothing",
            listOf("a", "b", "c", "d", "x"), f.liveUids(native))
    }

    @Test
    fun contactsNativeStoreMarkerWriteFailureIsADatabaseErrorNotSuccess() = withNativeStore("native-marker-write") { f ->
        val first = f.populated("Marker write contacts", people("a", "b", "c", "d"))
        f.removeNative(first)
        val recreated = f.createNative()
        f.upload(people("e"))
        f.recache()
        ContactsSyncManager.installSyncStateFaultForTest { write -> if (write) android.os.RemoteException("marker write") else null }
        val result = SyncResult()
        assertEquals("a completion marker that could not be stored is a failure, not a success",
            SyncManager.ProviderOutcome.FAILURE, f.sync(recreated, result))
        assertTrue(result.databaseError)
        ContactsSyncManager.installSyncStateFaultForTest(null)
        assertEquals(success, f.sync(recreated))
        assertEquals(listOf("a", "b", "c", "d", "e"), f.liveUids(recreated))
        f.recache()
        f.fake.requests.clear()
        assertEquals(success, f.sync(recreated))
        assertEquals(emptyList<String>(), f.itemListRequests())
    }

    @Test
    fun contactsNativeStoreMarkerReadFailureIsADatabaseErrorBeforeAnyUploadOrListing() = withNativeStore("native-marker-read") { f ->
        val native = f.populated("Marker read contacts", people("a", "b", "c", "d", "e"))
        f.clearSlot(native)
        f.addPhone(f.rawId(native, "c"), "5550106")
        f.changeRemote("e", nativeVcard("e", "Person e renamed elsewhere"))
        f.recache()
        ContactsSyncManager.installSyncStateFaultForTest { write -> if (!write) android.os.RemoteException("marker read") else null }
        f.fake.requests.clear()  // boundary after every setup call and the hook
        val result = SyncResult()
        assertEquals("a completion marker that could not be read fails the run",
            SyncManager.ProviderOutcome.FAILURE, f.sync(native, result))
        assertTrue(result.databaseError)
        assertEquals(emptyList<String>(), f.itemUploadRequests())
        assertEquals(emptyList<String>(), f.itemListRequests())
        assertTrue(f.dirty(f.rawId(native, "c")))
        assertTrue(f.phones(f.rawId(native, "c")).contains("5550106"))
    }
}
