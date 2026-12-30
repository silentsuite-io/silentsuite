package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.Context
import android.content.ContentResolver
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.ContactsContract
import at.bitfire.ical4android.AndroidCalendar
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.FetchOptions
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.FreePlan
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalTaskList
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.syncadapter.SessionTokenCapture
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.webapp.WebTransfers
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Short-lived review. Provider IDs, source accounts and names never go in saved state. */
internal class GuideImport(
    private val context: Context,
    private val account: Account,
    private val generation: String,
    private val domain: Type,
) {
    companion object {
        fun deviceReady(snapshot: SystemSyncPolicy.Snapshot, type: SystemSyncPolicy.Type): Boolean {
            val state = snapshot.types.getValue(type)
            return snapshot.readable && state.mode.allowsAndroid && state.manual && !state.waiting
        }

        fun privateMembership(complete: Boolean, members: List<String?>) =
            complete && !members.singleOrNull().isNullOrBlank()
    }

    data class Source(val account: Account, val id: Long?, val label: String, val checked: Boolean)
    data class Target(val uid: String, val label: String, val providerId: String, val needsEmptyListing: Boolean) {
        fun readyForImport(current: () -> Boolean, firstPage: () -> Pair<Boolean, Int>): Boolean {
            if (!current()) return false
            if (!needsEmptyListing) return true
            // A new collection may have no item token. Service success can predate discovery,
            // so prove emptiness on each review, including the one after a duplicate prompt.
            val (done, count) = firstPage()
            return done && count == 0 && current()
        }
    }
    data class Review(val targets: List<Target>, val sources: List<Source>, val phoneOnly: Int,
                      val hosted: Boolean, val free: FreePlan?, val file: Boolean, val revision: Long)

    private val calendar = domain == Type.CALENDAR
    private val type = when (domain) {
        Type.CALENDAR -> Constants.ETEBASE_TYPE_CALENDAR
        Type.CONTACTS -> Constants.ETEBASE_TYPE_ADDRESS_BOOK
        Type.TASKS -> Constants.ETEBASE_TYPE_TASKS
    }
    private val policy = SystemSyncPolicy(context)
    private val store = SyncStatusStore(context)
    private val owner = store.identity(account, generation)
    private val plan = HostedPlan.forId(generation)
    private val resolver = context.contentResolver
    private val uri = if (calendar) CalendarContract.CONTENT_URI else ContactsContract.RawContacts.CONTENT_URI

    private fun ready(): Boolean {
        if (!ImportGuide.current(context, account, generation)) return false
        val snapshot = policy.read(account, generation) ?: return false
        return deviceReady(snapshot, domain) &&
            WebTransfers.complete(store.status(owner, SyncStatusStore.Service.valueOf(domain.name)))
    }

    private fun provider() = if (domain == Type.TASKS) null else checkNotNull(resolver.acquireContentProviderClient(uri))

    private fun bookId(book: LocalAddressBook): String {
        check(AccountManager.get(context).getUserData(book.account, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY)
            == owner.storageKey)
        return checkNotNull(book.importGeneration(context))
    }

    private fun targetId(client: ContentProviderClient?, uid: String): String? {
        if (domain == Type.TASKS) {
            val name = TaskProviderHandling.getWantedTaskSyncProvider(context) ?: return null
            return TaskProvider.acquire(context, name)?.use { provider ->
                val list = LocalTaskList.findByName(account, provider, LocalTaskList.Factory, uid) ?: return null
                val cache = EtebaseLocalCache.getInstance(context, account.name)
                val token = synchronized(cache) { cache.collectionLoadStoken(uid) }
                // A reinstalled or switched task app may not have applied the shared cursor.
                if (!token.isNullOrBlank() && list.completedListing().needsReplay(token)) return null
                "${name.authority}:${list.id}"
            }
        }
        checkNotNull(client)
        return if (calendar) {
            val result = DeviceImporter.destinationCalendar(account, client, uid)
            if (result is DeviceImporter.Destination.Ready) result.collection.id.toString() else null
        } else {
            val result = DeviceImporter.destinationAddressBook(context, account, client, uid)
            if (result is DeviceImporter.Destination.Ready) bookId(result.collection) else null
        }
    }

    fun sources(): List<Source> {
        check(domain != Type.TASKS)
        if (!calendar) return DeviceImporter.contactSources(resolver).map {
            Source(it, null, "${it.name} · ${it.type}", false)
        }
        val owned = mutableSetOf<Long>()
        resolver.query(Calendars.CONTENT_URI, arrayOf(Calendars._ID, Calendars.CALENDAR_ACCESS_LEVEL),
            null, null, null)?.use {
            while (it.moveToNext()) if (it.getInt(1) == Calendars.CAL_ACCESS_OWNER) owned.add(it.getLong(0))
        }
        return CalendarAccount.loadAll(resolver, setOf(App.accountType, App.addressBookAccountType))
            .flatMap { it.getCalendars() }.map {
                Source(it.account, it.id, "${it.displayName ?: it.name.orEmpty()} · ${it.account.name}", it.id in owned)
            }
    }

    fun review(selected: Target? = null, file: Boolean = false): Review {
        require(file || domain != Type.TASKS)
        check(ready())
        val settings = AccountSettings(context, account)
        val url = checkNotNull(settings.uri?.toString()?.toHttpUrlOrNull())
        val hosted = HostedPlan.hosted(url.toString())
        check(hosted || url.host != "server.silentsuite.io")
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        val revision = cache.collectionWrites()
        HttpClient.Builder(context, settings).build().use { client ->
            val capture = SessionTokenCapture()
            val http = client.okHttpClient
            // Capture before an interceptor can answer the authenticated request locally.
            val manager = EtebaseLocalCache.getEtebase(context,
                http.newBuilder().apply { interceptors().add(0, capture) }.build(), settings).collectionManager
            val remote = selected?.let { manager.fetch(it.uid) }
            if (remote != null) {
                check(remote.uid == selected?.uid && remote.verify() && !remote.isDeleted &&
                    remote.collectionType == type && remote.accessLevel == CollectionAccessLevel.Admin &&
                    (!calendar || BirthdayCollections.allowsCollectionActions(remote)))
            } else if (hosted) manager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
            val free = if (hosted) plan.confirmedImportPlan(http, capture) else null
            check(ready())
            val items = synchronized(cache) {
                cache.collectionList(manager, type = type).filter {
                    (selected == null || selected.uid == it.col.uid) &&
                        ImportGuide.selectable(it.col.accessLevel == CollectionAccessLevel.Admin,
                            !calendar || BirthdayCollections.allowsCollectionActions(it.col), it.col.uid, free)
                }
            }
            // The authenticated Admin is a member. One member therefore proves private
            // ownership even if the login was an email alias of the canonical username.
            val personal = items.filter { item ->
                check(ImportGuide.current(context, account, generation))
                val members = manager.getMemberManager(item.col).list(FetchOptions().limit(2))
                privateMembership(members.isDone, members.data.map { it.username })
            }
            val provider = provider()
            val targets = try {
                personal.mapNotNull { item ->
                    val uid = item.col.uid
                    val id = targetId(provider, uid) ?: return@mapNotNull null
                    val needsEmptyListing = synchronized(cache) { cache.collectionLoadStoken(uid).isNullOrBlank() }
                    val target = Target(uid, item.meta.name.orEmpty(), id, needsEmptyListing)
                    if (selected != null && target != selected) return@mapNotNull null
                    fun current() = ready() && revision == cache.collectionWrites() &&
                        (!hosted || plan.free.value == free && !plan.limited.value) &&
                        targetId(provider, uid) == id
                    target.takeIf {
                        target.readyForImport(::current) {
                            val page = manager.getItemManager(item.col).list(FetchOptions().limit(1))
                            page.isDone to page.data.size
                        }
                    }
                }
            } finally { provider?.release() }
            val options = if (file || targets.isEmpty()) emptyList() else sources()
            val phoneOnly = if (file || calendar) 0 else DeviceImporter.phoneOnlyContactCount(resolver)
            check(ready() && revision == cache.collectionWrites())
            return Review(targets, options, phoneOnly, hosted, free, file, revision)
        }
    }

    suspend fun copy(review: Review, target: Target, chosen: List<Source>, choose: suspend () -> DuplicateChoice,
                     progress: (Int, Int) -> Unit, firstWrite: () -> Unit,
                     file: Uri?, routeCurrent: () -> Boolean): ImportResult {
        require(target in review.targets && review.file == (file != null))
        if (file != null) {
            require(file.scheme == ContentResolver.SCHEME_CONTENT && chosen.isEmpty())
        } else {
            require(chosen.isNotEmpty() && chosen.all { it in review.sources })
            require(chosen.size == 1 || calendar && review.free != null)
        }
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        val revision = cache.collectionWrites()
        if (file != null) check(revision == review.revision)
        val provider = provider()
        val written = ImportResult()
        val job = coroutineContext
        var confirmed = false
        var admitted = false
        fun localCurrent(): Boolean {
            job.ensureActive()
            return routeCurrent() && ready() && cache.collectionWrites() == revision &&
                (file == null || synchronized(cache) { cache.collectionLoadStoken(target.uid).isNullOrBlank() } == target.needsEmptyListing) &&
                (!review.hosted || plan.free.value == review.free && !plan.limited.value) &&
                targetId(provider, target.uid) == target.providerId
        }
        fun current(): Boolean {
            // importBatch reaches this after parsing, duplicate inspection and any native confirmation.
            if (!confirmed) {
                if (!localCurrent()) return false
                val fresh = this@GuideImport.review(target, review.file)
                check(fresh.hosted == review.hosted && fresh.free == review.free &&
                    fresh.targets.singleOrNull() == target && chosen.all { it in fresh.sources })
                confirmed = true
            }
            return localCurrent()
        }
        fun admitRow(): Boolean {
            if (!current()) return false
            job.ensureActive()
            if (!admitted) {
                firstWrite()
                admitted = true
                return current()
            }
            return true
        }
        try {
            check(ready())
            if (file != null) {
                check(localCurrent())
                val identity = CollectionLifecycleIdentity.existing(account, generation, target.uid, type)
                val input = checkNotNull(resolver.openInputStream(file))
                input.use { it.guideReader(domain) { job.ensureActive() } }.use { reader ->
                    importFileEntries(context, identity, null, reader, written, choose, progress, ::admitRow,
                        GuideFileAccess(target, ::localCurrent, ::current))
                }
                written.e?.let { throw it }
            } else if (calendar) {
                checkNotNull(provider)
                val destination = DeviceImporter.destinationCalendar(account, provider, target.uid)
                check(destination is DeviceImporter.Destination.Ready && destination.collection.id.toString() == target.providerId)
                val sources = chosen.map {
                    AndroidCalendar.findByID(it.account, provider, LocalCalendar.Factory, requireNotNull(it.id))
                }
                DeviceImporter.copyCalendars(GuideEvent.installation(context), sources, destination.collection,
                    ::admitRow, choose, written, progress)
            } else {
                checkNotNull(provider)
                val destination = DeviceImporter.destinationAddressBook(context, account, provider, target.uid)
                check(destination is DeviceImporter.Destination.Ready && bookId(destination.collection) == target.providerId)
                val source = LocalAddressBook(context, chosen.single().account, provider)
                DeviceImporter.copyContacts(GuideEvent.installation(context), source, destination.collection, ::admitRow, choose, written, progress)
            }
            check(current())
            return written
        } finally {
            provider?.release()
            if (written.changed && CollectionLifecycleIdentity.existing(account, generation, target.uid, type).validate(context))
                ImportResult.syncAfterImport(context, account, written)
        }
    }
}
