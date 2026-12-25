package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.app.NotificationManager
import android.content.ContentResolver
import android.provider.CalendarContract
import androidx.test.platform.app.InstrumentationRegistry
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.utils.AndroidCompat
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.logging.Handler
import java.util.logging.LogRecord

/** The in-process server and the device accounts that the Rust comparison tests sync with. */
internal class RustSyncFixture(val session: String = newSession) {
    val fake = FakeEtebaseServer()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val accounts = mutableListOf<Account>()
    private val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
    val server: com.etebase.client.Account by lazy {
        com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }

    init {
        NewSync.only = false
        ContentResolver.setMasterSyncAutomatically(false)
        HttpClient.testInterceptor = fake
        requestSyncDispatchOverride = { _, _, _ -> }
    }

    fun newCollection(type: String, content: String = ""): Collection =
        server.collectionManager.create(type, ItemMetadata().apply { name = "Personal" }, content)
            .also { server.collectionManager.upload(it) }

    fun items(collection: Collection): ItemManager =
        server.collectionManager.getItemManager(server.collectionManager.fetch(collection.uid))

    fun add(collection: Collection, vararg contents: String): List<Item> {
        val itemMgr = items(collection)
        val created = contents.map { content ->
            itemMgr.create(ItemMetadata().apply { name = "item"; mtime = 1_900_000_000_000L }, content)
        }
        for (chunk in created.chunked(30)) itemMgr.batch(chunk.toTypedArray())
        return created
    }

    fun newAccount(): Account {
        val account = Account("rust-sync-${System.nanoTime()}@example.invalid", App.accountType)
        accounts += account
        check(manager.addAccountExplicitly(account, null, null))
        for (authority in TaskProvider.TASK_PROVIDERS.map { it.authority } + listOf(CalendarContract.AUTHORITY, App.addressBooksAuthority))
            ContentResolver.setIsSyncable(account, authority, 0)
        AccountSettings.setUserData(manager, account, URI(fake.baseUrl), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, GENERATION))
        AccountSettings(context, account).etebaseSession = session
        return account
    }

    /** Takes over an account that a test in an earlier app process made, to remove it in [close]. */
    fun adopt(account: Account) {
        accounts += account
    }

    fun refreshCollections(account: Account, settings: AccountSettings) =
        HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, account, settings, it.okHttpClient, forceRefresh = true, creationId = GENERATION)
        }

    /**
     * Which of four timed first downloads use Rust. Every download makes the next ones slower or faster, so compare
     * the times only over both orders: `-e rustFirst true` gives the other one.
     */
    val timedOrder: List<Boolean> =
        (InstrumentationRegistry.getArguments().getString("rustFirst") == "true").let { listOf(it, !it, !it, it) }

    /** Runs [sync] through Rust or the app's own loops and proves which of the two it was. */
    fun run(rust: Boolean, sync: () -> SyncManager.ProviderOutcome): SyncManager.ProviderOutcome {
        val runs = RustSync.runs
        remoteSyncOverride = if (rust) RustSync::run else null
        val outcome = try {
            sync()
        } finally {
            remoteSyncOverride = null
        }
        assertEquals("Rust ran exactly its own side's sync", if (rust) runs + 1 else runs, RustSync.runs)
        return outcome
    }

    /**
     * Runs [sync] and does [action] on its thread when it logs [message] for the [nth] time. The app's own code
     * logs these lines for both syncs, so this is the same place in each of them.
     */
    fun <T> atLog(message: String, nth: Int, action: () -> Unit, sync: () -> T): T {
        val step = LogStep(message, nth, action)
        Logger.log.addHandler(step)
        try {
            return sync().also { assertTrue("the sync logs \"$message\" $nth times", step.left <= 0) }
        } finally {
            Logger.log.removeHandler(step)
        }
    }

    class LogStep(private val message: String, nth: Int, private val action: () -> Unit) : Handler() {
        @Volatile var left = nth
            private set

        override fun publish(record: LogRecord) {
            if (record.message == message && --left == 0) action()
        }

        override fun flush() = Unit
        override fun close() = Unit
    }

    /** Removes the accounts. [clear] first deletes what a test stored for each one. */
    fun close(clear: (Account) -> Unit) {
        NewSync.only = true
        remoteSyncOverride = null
        fake.releaseAll()
        fake.clearAnswers()
        val problems = mutableListOf<Throwable>()
        for (account in accounts) {
            runCatching { clear(account) }.exceptionOrNull()?.let(problems::add)
            runCatching { remove(account) }.exceptionOrNull()?.let(problems::add)
            runCatching {
                EtebaseLocalCache.clearUserCache(context, account.name)
                CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("${account.name}\u0000") }
                    .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }
            }.exceptionOrNull()?.let(problems::add)
        }
        // The syncs that fail on purpose each leave a notification, and Android 10 allows an app only 25.
        context.getSystemService(NotificationManager::class.java).cancelAll()
        HttpClient.testInterceptor = null
        requestSyncDispatchOverride = null
        ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        problems.firstOrNull()?.let { throw it }
    }

    private fun remove(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        val removed = CountDownLatch(1)
        var confirmed = false
        AndroidCompat.removeAccount(manager, account) {
            confirmed = it
            removed.countDown()
        }
        assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
        assertTrue("account removal was not confirmed", confirmed)
    }

    private companion object {
        const val GENERATION = "rust-sync"

        val newSession: String by lazy {
            val fake = FakeEtebaseServer()
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            com.etebase.client.Account.signup(client, User("rust-sync-${System.nanoTime()}", "rust-sync@example.invalid"),
                "stand-in-server-only").save(null)
        }
    }
}
