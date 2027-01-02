package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.os.Bundle
import android.os.SystemClock
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.GroupMembership
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.vcard4android.Contact
import com.etebase.client.Collection
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.CategoryQueryFaultProvider
import io.silentsuite.sync.resource.LocalAddress
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalGroup
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.importlocal.DuplicateChoice
import io.silentsuite.sync.ui.importlocal.GuideFileAccess
import io.silentsuite.sync.ui.importlocal.GuideImport
import io.silentsuite.sync.ui.importlocal.ImportResult
import io.silentsuite.sync.ui.importlocal.importFileEntries
import io.silentsuite.sync.ui.importlocal.importGeneration
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * [RustSyncRuntimeTest] for address books, in the device's own contacts store. Each side has a server address book of
 * its own with the same start. Labels are the CATEGORIES of a contact, groups are items of their own.
 */
@RunWith(AndroidJUnit4::class)
class RustContactSyncRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule =
        GrantPermissionRule.grant(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private lateinit var fixture: RustSyncFixture
    private val fake get() = fixture.fake
    private lateinit var provider: ContentProviderClient
    private val books = HashMap<Account, LocalAddressBook>()

    @Before fun setUp() {
        fixture = RustSyncFixture()
        provider = checkNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
    }

    @After fun tearDown() {
        try {
            fixture.close { account ->
                books.remove(account)?.let { book ->
                    book.deleteAll()
                    assertTrue(AccountManager.get(context).removeAccountExplicitly(book.androidAccount))
                }
            }
        } finally {
            provider.close()
        }
    }

    private fun twoBooksConvergeAfterConcurrentChanges() {
        val shared = fixture.newCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK)
        // The group page comes before its member. Both devices must keep all links.
        fixture.add(shared, group("G", "Member"), group("H", "Member"), group("I"), group("J"),
            card("A", "CATEGORIES:Home"), card("B"), card("C"), card("D"), card("Member"))
        val first = Side(false, shared)
        val second = Side(true, shared)
        fake.itemPageSize = 2
        first.sync()
        second.sync()
        first.edit("A") { note = "First A" }
        first.remove("B")
        first.edit("C") { note = "First C" }
        first.remove("D")
        first.renameGroup("G", "First G")
        first.removeGroup("H")
        first.renameGroup("I", "First I")
        first.removeGroup("J")
        second.edit("A") { note = "Second A" }
        second.edit("B") { note = "Second B" }
        second.remove("C")
        second.remove("D")
        second.renameGroup("G", "Second G")
        second.renameGroup("H", "Second H")
        second.removeGroup("I")
        second.removeGroup("J")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.sync().outcome)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, second.sync().outcome)
        second.rust = false
        first.rust = true
        // Complete the replay before sending groups whose membership was staged.
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, second.sync().outcome)
        val expected = listOf("A", "A (conflict copy)", "B (conflict copy)", "C", "First G", "First I",
            "Member", "Second G (conflict copy)", "Second H (conflict copy)")
        for (side in listOf(second, first, second, first)) {
            val result = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
            assertEquals(expected, result.names)
            assertEquals(expected, result.rows.map { name(it.text) }.sorted())
            assertTrue("NOTE:First A" in result.card("A"))
            assertTrue("NOTE:Second A" in result.card("A (conflict copy)"))
            assertTrue("CATEGORIES:Home" in result.card("A (conflict copy)"))
            assertTrue("NOTE:Second B" in result.card("B (conflict copy)"))
            for (group in listOf("First G", "Second G (conflict copy)", "Second H (conflict copy)")) {
                assertEquals(listOf("MEMBER:Member"), result.members(group))
                assertTrue("MEMBER:Member" in result.rows.single { name(it.text) == group }.text)
            }
            assertTrue(result.rows.none { it.pending || it.deleted })
        }
        assertTrue(second.sync().sent.isEmpty())
    }

    private fun restoredMembersSurvivePendingGroupRenames() {
        for (deleted in listOf(false, true)) {
            val sides = pair(card("Ada"), card("Grace"), group("Team", "Ada", "Grace"), group("Other", "Ada", "Grace"))
            for (side in sides.toList()) {
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.sync().outcome)
                if (deleted) side.remove("Ada") else side.edit("Ada") { note = "Phone" }
                side.renameGroup("Team", "Phone team")
                side.changeOnServer("Ada") { card("Ada", "NOTE:Remote") }
                side.changeOnServer("Team") { it.replace("FN:Team", "FN:Remote team") }
                assertEquals(SyncManager.ProviderOutcome.FAILURE, side.sync().outcome)

                // This rename has no conflict of its own. Never send a partial member list.
                side.renameGroup("Other", "Just renamed")
                fixture.add(side.remote, card("Later"))
                val restored = side.sync()
                assertTrue(restored.rows.any { "NOTE:Remote" in it.text })
                assertTrue(restored.rows.any { name(it.text) == "Later" })
                assertTrue("MEMBER:Ada" in restored.members(if ("Other" in restored.names) "Other" else "Just renamed"))
                side.sync() // Resolve the group once staged members have been merged.
                val sent = side.sync()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
                val result = side.sync()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
                assertTrue(result.sent.isEmpty())
                val expected = listOf("Ada", "Grace", "Just renamed", "Later",
                    "Phone team (conflict copy)", "Remote team")
                assertEquals(if (deleted) expected else (expected + "Ada (conflict copy)").sorted(), result.names)
                assertEquals(result.names, result.rows.map { name(it.text) }.sorted())
                if (!deleted) assertTrue("NOTE:Phone" in result.card("Ada (conflict copy)"))
                for (group in listOf("Remote team", "Phone team (conflict copy)", "Just renamed")) {
                    val members = result.members(group)
                    assertTrue(group, "MEMBER:Ada" in members && "MEMBER:Grace" in members)
                    assertEquals(group, members, result.rows.single { name(it.text) == group }.text.lines()
                        .filter { it.startsWith("MEMBER:") })
                }
            }
        }
    }

    @Test fun contactsLabelsAndGroupsTravelBothWaysTheSame() {
        restoredMembersSurvivePendingGroupRenames()
        aRestoredContactRejoinsUnchangedGroups()
        twoBooksConvergeAfterConcurrentChanges()
        fake.itemPageSize = 3
        val (kotlin, rust) = pair(card("Ada", "CATEGORIES:Home,Work", "TEL;TYPE=cell:+15550100"), card("Grace"),
            card("Removed"), card("Removed elsewhere"), group("Team", "Ada", "Grace"))
        val first = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.outcome)
        assertEquals(5, first.rows.size)
        assertEquals(listOf("Home", "Work"), first.labels)
        assertEquals(listOf("MEMBER:Ada", "MEMBER:Grace"), first.members("Team"))
        assertTrue(first.completed)

        for (side in listOf(kotlin, rust)) {
            side.renameGroup("Work", "Office")
            side.checkRetainedLabel()
            side.leave("Grace", "Team")
            side.insert("New", "Home")
            side.join("New", "Team")
            side.newGroup("Second team")
            side.join("Ada", "Second team")
            side.remove("Removed")
            side.removeOnServer("Removed elsewhere")
            fixture.add(side.remote, card("From another device"))
        }
        val sent = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf("Ada", "From another device", "Grace", "New", "Second team", "Team"), sent.names)
        assertEquals(listOf("Home", "Office"), sent.labels)
        assertTrue("CATEGORIES:Home,Office" in sent.card("Ada"))
        assertTrue("CATEGORIES:Home" in sent.card("New"))
        assertEquals(listOf("MEMBER:Ada", "MEMBER:New"), sent.members("Team"))
        assertEquals(listOf("MEMBER:Ada"), sent.members("Second team"))
        assertTrue("nothing is left to upload", sent.rows.none { it.pending })
        assertEquals("nothing is sent or applied again", sent.copy(sent = emptyList()), both(kotlin, rust))
    }

    @Test fun anUploadWithoutAnAnswerIsRepeatedWithoutADuplicate() {
        val (kotlin, rust) = pair()
        both(kotlin, rust)
        for (reached in listOf(true, false)) {
            val name = if (reached) "Reached" else "Dropped"
            for (side in listOf(kotlin, rust)) {
                side.insert(name)
                side.newGroup("$name group")
                side.join(name, "$name group")
            }
            val lost = both(kotlin, rust) { side ->
                if (reached) fake.loseAnswer("POST", side.batchPath) else fake.answer("POST", side.batchPath, null)
            }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, lost.outcome)
            assertEquals(reached, name in lost.names)

            for (side in listOf(kotlin, rust)) side.edit(name) { note = "Edited" }
            val sent = both(kotlin, rust)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
            assertEquals(1, sent.names.count { it == name })
            assertTrue("NOTE:Edited" in sent.card(name))
            assertEquals(listOf("MEMBER:$name"), sent.members("$name group"))
            assertTrue(sent.rows.none { it.pending })
        }
    }

    private fun aLaterListingOfOurUploadKeepsGroupChangesAndLabelDeletion() {
        val (kotlin, rust) = pair(card("Ada", "CATEGORIES:Home"), card("Grace"),
            group("Team"), group("Other", "Grace"), group("Old"))
        both(kotlin, rust)
        val sent = both(kotlin, rust) {
            it.edit("Ada") { note = "Sent" }
            it.renameGroup("Team", "Uploaded")
            it.renameGroup("Other", "Members")
            it.renameGroup("Old", "Remove")
        }
        assertTrue("CATEGORIES:Home" in sent.card("Ada"))
        assertEquals(listOf("MEMBER:Grace"), sent.members("Members"))
        val kept = during(kotlin, rust, { fake.hold("GET", it.listingPath, answerFirst = true) }) {
            it.renameGroup("Uploaded", "Later")
            it.leave("Grace", "Members")
            it.removeGroup("Remove")
            it.removeGroup("Home")
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept.outcome)
        assertTrue(kept.rows.single { name(it.text) == "Later" }.pending)
        assertTrue(kept.rows.single { name(it.text) == "Remove" }.deleted)
        assertTrue(kept.labels.isEmpty())
        val next = both(kotlin, rust)
        assertEquals(listOf("Ada", "Grace", "Later", "Members"), next.names)
        assertTrue(next.members("Members").isEmpty())
        assertTrue(next.card("Ada").none { it.startsWith("CATEGORIES:") })
        assertTrue(next.rows.none { it.pending })
    }

    @Test fun anEditDuringTheUploadIsKeptAndSentNext() {
        val (kotlin, rust) = pair(card("Ada"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) side.edit("Ada") { note = "Second" }
        val sent = during(kotlin, rust, { fake.hold("POST", it.batchPath) }) { it.edit("Ada") { note = "Third" } }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertTrue("NOTE:Second" in sent.card("Ada"))
        assertTrue(sent.rows.single().let { it.pending && "NOTE:Third" in it.text })
        val next = both(kotlin, rust)
        assertTrue("NOTE:Third" in next.card("Ada"))
        assertTrue(next.rows.none { it.pending })

        aLaterListingOfOurUploadKeepsGroupChangesAndLabelDeletion()

        // Even a clean echo can destroy a deletion made between the dirty check and update.
        val (first, second) = pair()
        for (side in listOf(first, second)) side.insert("New", "Home")
        val write = RustSyncFixture.LogStep("Updating local address book resource", 1) {}
        Logger.log.addHandler(write)
        try {
            val created = both(first, second)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, created.outcome)
            assertTrue("CATEGORIES:Home" in created.card("New"))
            assertEquals("no write back of the new contact during the first listing", 1, write.left)
        } finally {
            Logger.log.removeHandler(write)
        }
        for (side in listOf(first, second)) side.forgetListing()
        val cleared = during(first, second, { fake.hold("GET", it.listingPath, answerFirst = true) }) {
            it.removeGroup("Home")
        }
        assertTrue(cleared.labels.isEmpty())
        assertTrue(both(first, second).card("New").none { it.startsWith("CATEGORIES:") })
        for (side in listOf(first, second)) side.remove("New")
        assertTrue(both(first, second).names.isEmpty())
    }

    @Test fun editsDuringAListingFromTheStartAreMergedWithTheServer() {
        val (kotlin, rust) = pair(card("Edited"), card("Edited and gone"), card("Untouched"),
            group("Team", "Untouched"), group("Other", "Edited"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.removeOnServer("Edited and gone")
            side.changeOnServer("Team") { text -> text.replace("FN:Team", "FN:Team\r\nNOTE:From the server") }
            side.forgetListing()
        }
        val kept = during(kotlin, rust, { fake.hold("GET", it.listingPath, answerFirst = true) }) {
            it.edit("Edited") { note = "Meanwhile" }
            it.edit("Edited and gone") { note = "Still wanted" }
            it.join("Edited", "Team")
            it.leave("Edited", "Other")
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, kept.outcome)
        assertFalse(kept.completed)
        assertEquals(emptyList<Int>(), kept.sent)
        val next = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, next.outcome)
        assertTrue("NOTE:Meanwhile" in next.card("Edited"))
        assertFalse("Edited and gone" in next.names)
        assertTrue("NOTE:Still wanted" in next.card("Edited and gone (conflict copy)"))
        assertTrue("NOTE:From the server" in next.card("Team"))
        // Group changes wait until the replay has restored membership baselines.
        assertTrue("MEMBER:Edited" in next.rows.single { name(it.text) == "Team" }.text)
        assertFalse("MEMBER:Edited" in next.rows.single { name(it.text) == "Other" }.text)
    }

    /** Rust learns with each page which contacts have changes on the phone. These changes come after that. */
    @Test fun editsAfterThePageWasReadAreKept() {
        val removed = pair(card("Before"))
        both(removed.first, removed.second)
        for (side in removed.toList()) {
            side.changeOnServer("Before") { it.replace("FN:Before", "FN:Other device") }
            val stopped = fixture.atLog("Updating local address book resource", 1, {
                side.remove("Before")
            }) { side.sync() }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, stopped.outcome)
            assertTrue(stopped.rows.single().deleted)
            // The first conditional deletion establishes the conflict. Only the
            // confirmed edit on the other device can restore the deleted original.
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.sync().outcome)
            val restored = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
            assertEquals(listOf("Other device"), restored.names)
            assertFalse(restored.rows.single().deleted)
        }

        val (kotlin, rust) = pair(card("First"), card("Edited"), card("Edited and gone"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.changeOnServer("First") { it.replace("FN:First", "FN:First\r\nNOTE:From the server") }
            side.changeOnServer("Edited") { it.replace("FN:Edited", "FN:Edited\r\nNOTE:From the server") }
            side.removeOnServer("Edited and gone")
            side.forgetListing()
        }
        val kept = listOf(kotlin, rust).map { side ->
            fixture.atLog("Updating local address book resource", 1, {
                side.edit("Edited") { note = "Meanwhile" }
                side.edit("Edited and gone") { note = "Still wanted" }
            }) { side.sync() }
        }
        assertEquals(kept[0], kept[1])
        assertEquals(SyncManager.ProviderOutcome.FAILURE, kept[0].outcome)
        assertEquals(listOf("Edited", "Edited and gone"), kept[0].rows.filter { it.pending }.map { name(it.text) }.sorted())
        val next = both(kotlin, rust)
        assertTrue("NOTE:From the server" in next.card("First"))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, next.outcome)
        assertTrue("NOTE:From the server" in next.card("Edited"))
        assertFalse("Edited and gone" in next.names)
        assertTrue("NOTE:Meanwhile" in next.card("Edited (conflict copy)"))
        assertTrue("NOTE:Still wanted" in next.card("Edited and gone (conflict copy)"))
    }

    /** The first side always syncs with Kotlin. The other two switch after every sync, one the other way round. */
    @Test fun anAddressBookCanSwitchBetweenTheTwoAfterEverySync() {
        fake.itemPageSize = 2
        val sides = List(3) {
            Side(false, fixture.newCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK).also {
                fixture.add(it, card("Ada", "CATEGORIES:Home"), "not a vCard", card("Grace"), card("Removed"), group("Team", "Ada", "Grace"))
            })
        }
        var round = 0
        fun sync(before: (Side) -> Unit = {}): Result {
            val results = sides.mapIndexed { index, side ->
                side.rust = index > 0 && (round + index) % 2 == 0
                side.sync(before = { before(side) })
            }
            round++
            assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
            for (result in results) assertEquals("sync $round", results[0], result)
            return results[0]
        }
        val first = sync()
        assertEquals(SyncManager.ProviderOutcome.FAILURE, first.outcome)
        assertEquals(1, first.failed)

        for (side in sides) {
            side.edit("Ada") { note = "Edited"; categories += "Work" }
            side.remove("Removed")
            side.insert("New", "Home")
            side.join("New", "Team")
            side.changeOnServer(null) { card("Repaired") }
            side.changeOnServer("Grace") { it.replace("FN:Grace", "FN:Grace\r\nNOTE:From the server") }
        }
        val second = sync()
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, second.outcome)
        assertEquals(0, second.failed)
        assertEquals(listOf("Ada", "Grace", "New", "Repaired", "Team"), second.names)
        // The first sync never got to the group's members, so the group itself waits for the next upload.

        // The server takes the upload, but its answer is lost: the other sync must not send a second copy.
        for (side in sides) {
            side.insert("Newer")
            side.leave("Grace", "Team")
            side.join("Newer", "Team")
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, sync { fake.loseAnswer("POST", it.batchPath) }.outcome)
        for (side in sides) side.edit("Newer") { note = "Edited" }
        val repeated = sync()
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, repeated.outcome)
        assertEquals(1, repeated.names.count { it == "Newer" })
        assertTrue("NOTE:Edited" in repeated.card("Newer"))
        assertEquals(listOf("MEMBER:Ada", "MEMBER:New", "MEMBER:Newer"), repeated.members("Team"))

        // A listing that stops after its first page.
        for (side in sides) {
            fixture.add(side.remote, card("Late 1"), card("Late 2"), card("Late 3"))
            side.renameGroup("Work", "Office")
            fake.stallItemList(side.remote.uid, FakeEtebaseServer.Stall.NO_CURSOR)
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, sync().outcome)
        for (side in sides) fake.stallItemList(side.remote.uid, null)
        val complete = sync()
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, complete.outcome)
        assertEquals(listOf("Home", "Office"), complete.labels)
        assertEquals(9, complete.rows.size)
        assertTrue(complete.rows.none { it.pending })
        assertEquals("nothing is sent or applied again", complete.copy(sent = emptyList()), sync())
    }

    @Test fun anEditWithUnknownLabelsWaitsForTheServersLabels() {
        val (kotlin, rust) = pair(card("Ada", "CATEGORIES:Home"), card("Grace"), group("Team", "Grace"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.edit("Ada") { note = "Edited" }
            // The listing from the start also holds back a group the server knows.
            side.join("Ada", "Team")
            side.renameGroup("Team", "Renamed")
            side.forgetLabels("Ada")
        }
        val held = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, held.outcome)
        assertEquals("an edit without its labels is not sent", emptyList<Int>(), held.sent)
        assertEquals(listOf("Ada", "Renamed"), held.rows.filter { it.pending }.map { name(it.text) }.sorted())
        val sent = both(kotlin, rust)
        assertTrue(sent.card("Ada").containsAll(listOf("CATEGORIES:Home", "NOTE:Edited")))
        assertEquals(listOf("MEMBER:Ada", "MEMBER:Grace"), sent.members("Renamed"))
        assertTrue(sent.rows.none { it.pending })

        // A phone rename during a failed listing must survive repair of the group card.
        val sides = listOf(kotlin, rust)
        for (side in sides) side.changeOnServer("Renamed") { "not a vCard" }
        assertEquals(1, both(kotlin, rust).failed)
        for (side in sides) {
            side.renameGroup("Renamed", "Phone")
            side.changeOnServer(null) { group("Team", "Grace") }
        }
        val repaired = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
        val copy = "Phone (conflict copy)"
        assertEquals(copy, name(repaired.rows.single { it.pending }.text))
        val uploaded = both(kotlin, rust)
        assertEquals(listOf("MEMBER:Grace"), uploaded.members("Team"))
        assertEquals(listOf("MEMBER:Ada", "MEMBER:Grace"), uploaded.members(copy))
        assertTrue(both(kotlin, rust).sent.isEmpty())

        // A deletion held back by a broken card must not block its repaired server copy.
        for (side in sides) side.changeOnServer("Team") { "not a vCard" }
        assertEquals(1, both(kotlin, rust).failed)
        for (side in sides) {
            side.renameGroup("Team", "Pending")
            side.checkPendingRepair("Pending")
            side.removeGroup("Pending")
            side.changeOnServer(null) { group("Team", "Ada") }
        }
        val restored = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
        assertEquals(0, restored.failed)
        assertEquals(listOf("MEMBER:Ada"), restored.rows.single { name(it.text) == "Team" }.text.lines()
            .filter { it.startsWith("MEMBER:") })
        assertTrue(both(kotlin, rust).sent.isEmpty())
        aPhoneRenameSurvivesDeletionOfAnUnreadableServerGroup()
    }

    private fun aPhoneRenameSurvivesDeletionOfAnUnreadableServerGroup() {
        // The group arrives before its member is readable. Its server list stays staged.
        val (kotlin, rust) = pair("not a vCard", group("Team", "Ada"))
        val sides = listOf(kotlin, rust)
        assertEquals(1, both(kotlin, rust).failed)
        for (side in sides) {
            side.changeOnServer(null) { card("Ada") }
            side.changeOnServer("Team") { "not a vCard" }
        }
        assertEquals(1, both(kotlin, rust).failed)
        for (side in sides) {
            side.renameGroup("Team", "Phone")
            side.changeOnServer(null) { null }
        }
        val repaired = both(kotlin, rust)
        assertEquals(0, repaired.failed)
        val copy = "Phone (conflict copy)"
        assertEquals(copy, name(repaired.rows.single { it.pending }.text))
        val uploaded = both(kotlin, rust)
        assertEquals(listOf("MEMBER:Ada"), uploaded.members(copy))
        assertTrue(uploaded.rows.none { it.pending })
        assertTrue(both(kotlin, rust).sent.isEmpty())
    }

    @Test fun anUnreadableContactIsRetriedUntilItsFixArrives() {
        val (kotlin, rust) = pair(card("Ada", "CATEGORIES:Home"), "not a vCard", card("Grace"))
        for (round in 1..2) {
            if (round == 2) for (side in listOf(kotlin, rust)) side.edit("Grace") { note = "Edited" }
            val failed = both(kotlin, rust)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, failed.outcome)
            assertEquals(1, failed.failed)
            assertEquals(2, failed.rows.size)
        }
        for (side in listOf(kotlin, rust)) side.changeOnServer(null) { card("Fixed") }
        val fixed = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, fixed.outcome)
        assertEquals(0, fixed.failed)
        assertEquals(listOf("Ada", "Fixed", "Grace"), fixed.names)
        assertEquals(listOf("Ada", "Fixed", "Grace"), fixed.rows.map { name(it.text) }.sorted())
        assertTrue("NOTE:Edited" in fixed.card("Grace"))

        // A previously synced contact may also become unreadable while a device edit is pending.
        val sides = listOf(kotlin, rust)
        for (side in sides) side.changeOnServer("Ada") { "not a vCard" }
        assertEquals(1, both(kotlin, rust).failed)
        for (side in sides) side.edit("Ada") { note = "From phone" }
        val blocked = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, blocked.outcome)
        assertEquals(1, blocked.failed)
        assertTrue(blocked.sent.isEmpty())
        assertTrue("NOTE:From phone" in blocked.rows.single { it.pending }.text)

        for (side in sides) side.changeOnServer(null) { card("Ada", "NOTE:Repaired") }
        val repaired = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
        assertEquals(0, repaired.failed)
        assertTrue(repaired.sent.isEmpty())
        val copy = "Ada (conflict copy)"
        assertEquals(copy, name(repaired.rows.single { it.pending }.text))
        assertTrue("NOTE:Repaired" in repaired.rows.single { !it.pending && name(it.text) == "Ada" }.text)
        val sent = both(kotlin, rust)
        assertEquals(listOf(1), sent.sent)
        assertEquals(listOf("Ada", copy, "Fixed", "Grace"), sent.names)
        assertTrue("NOTE:Repaired" in sent.card("Ada"))
        assertTrue(sent.card(copy).containsAll(listOf("NOTE:From phone", "CATEGORIES:Home")))
        assertTrue(both(kotlin, rust).sent.isEmpty())

        for (side in sides) side.changeOnServer("Fixed") { "not a vCard" }
        assertEquals(1, both(kotlin, rust).failed)
        for (side in sides) {
            side.remove("Fixed")
            side.changeOnServer(null) { card("Fixed", "NOTE:Restored") }
        }
        val restored = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
        assertTrue(restored.sent.isEmpty())
        assertTrue("NOTE:Restored" in restored.rows.single { name(it.text) == "Fixed" }.text)
        assertTrue(restored.rows.none { it.deleted || it.pending })

        // Custom FN with only a family name, then an FN without any supplied name parts.
        for ((original, editedName, family) in listOf(Triple("Grace", "Grace", "Smith"), Triple("Fixed", "Blue Sky", null))) {
            for (side in sides) side.changeOnServer(original) { "not a vCard" }
            assertEquals(1, both(kotlin, rust).failed)
            for (side in sides) side.edit(original) {
                givenName = null
                familyName = family
                displayName = editedName
            }
            // Android can derive N on first storing a display-only name. Preserve what it stored.
            val pending = both(kotlin, rust).rows.single { it.pending }.text
            val parts = pending.lines().filter { it.startsWith("N:") }
            if (family != null) assertEquals("N:$family", parts.single().trimEnd(';'))
            for (side in sides) side.changeOnServer(null) { card(original, "NOTE:Repaired") }
            val label = "$editedName (conflict copy)"
            val conflict = both(kotlin, rust).rows.single { it.pending }.text
            assertEquals(label, name(conflict))
            assertEquals(parts, conflict.lines().filter { it.startsWith("N:") })
            val uploaded = both(kotlin, rust)
            assertEquals(listOf(1), uploaded.sent)
            assertEquals(parts, uploaded.card(label).filter { it.startsWith("N:") })
        }
    }

    private fun aRestoredContactRejoinsUnchangedGroups() {
        for (side in pair(card("Ada"), card("Grace"), group("Team", "Ada", "Grace"), group("Other", "Ada")).toList()) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.sync().outcome)
            val manager = fixture.items(side.remote)
            // Keep a live snapshot, as an editor that was offline during deletion would.
            val original = fake.itemUids(side.remote.uid).map { manager.fetch(it) }.single {
                name(String(it.content, Charsets.UTF_8)) == "Ada"
            }
            side.removeOnServer("Ada")
            val removed = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, removed.outcome)
            assertFalse(removed.rows.any { name(it.text) == "Ada" })
            manager.batch(arrayOf(original.apply { setContent(card("Ada", "NOTE:Back")) }))
            val restored = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
            assertTrue(restored.rows.any { "NOTE:Back" in it.text })
            for (group in listOf("Team", "Other")) {
                val members = restored.rows.single { name(it.text) == group }.text.lines().filter { it.startsWith("MEMBER:") }
                assertTrue("MEMBER:Ada" in restored.members(group))
                assertEquals(group, restored.members(group), members)
            }
            assertTrue(restored.sent.isEmpty())
            assertTrue(side.sync().sent.isEmpty())
        }
    }

    @Test fun aReadOnlyAddressBookGetsTheServersContactsBack() {
        val (kotlin, rust) = pair(card("Changed", "CATEGORIES:Home"), card("Removed"), group("Team", "Changed"))
        for (side in listOf(kotlin, rust)) fake.setAccessLevel(side.remote.uid, 0L)
        val before = both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.edit("Changed") { note = "Only on the phone"; categories += "Mine" }
            side.remove("Removed")
            side.insert("New")
            side.renameGroup("Team", "Renamed")
        }
        val after = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, after.outcome)
        assertEquals(before.server, after.server)
        assertEquals(before.labels, after.labels)
        // The app only marks a changed group clean, so its new name stays on the phone.
        fun contacts(result: Result) = result.rows.filterNot { "KIND:group" in it.text }
        assertEquals(contacts(before), contacts(after))
        assertTrue(after.rows.none { it.pending || it.deleted })
        for (side in listOf(kotlin, rust)) {
            fake.setAccessLevel(side.remote.uid, 1L)
            side.changeOnServer("Changed") { "not a vCard" }
            fake.setAccessLevel(side.remote.uid, 0L)
            assertEquals(1, side.sync().failed)
            side.edit("Changed") { note = "Local" }
            fake.setAccessLevel(side.remote.uid, 1L)
            side.changeOnServer(null) { card("Changed", "NOTE:Owner") }
            fake.setAccessLevel(side.remote.uid, 0L)
            val repaired = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
            assertTrue(repaired.sent.isEmpty())
            assertTrue(repaired.rows.any { "NOTE:Owner" in it.text })
            assertTrue(repaired.rows.none { it.pending || it.deleted })
        }
    }

    /** Unlike the ones above, these edits were made while the phone could still write. */
    @Test fun editsMadeBeforeAnAddressBookBecameReadOnlyStayOnThePhone() {
        val (kotlin, rust) = pair(card("Ada"), card("Grace"), card("Removed"), group("Team", "Ada"))
        val before = both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.edit("Ada") { note = "Phone" }
            side.remove("Removed")
            side.insert("New")
            fake.setAccessLevel(side.remote.uid, 0L)
        }
        fun contacts(result: Result) = result.rows.filterNot { "KIND:group" in it.text }
        val kept = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept.outcome)
        assertTrue(kept.sent.isEmpty())
        assertEquals(0, kept.failed)
        assertTrue("the server's contacts are back", contacts(kept).containsAll(contacts(before)))
        val copies = contacts(kept) - contacts(before).toSet()
        assertEquals(setOf("Ada (conflict copy)", "New"), copies.map { name(it.text) }.toSet())
        assertTrue(copies.all { it.pending && !it.deleted })
        assertTrue(copies.any { "NOTE:Phone" in it.text })

        for (side in listOf(kotlin, rust)) side.edit("Grace") { note = "Later" }
        assertEquals(contacts(kept), contacts(both(kotlin, rust)))

        for (side in listOf(kotlin, rust)) fake.setAccessLevel(side.remote.uid, 1L)
        val sent = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf("Ada", "Ada (conflict copy)", "Grace", "New", "Removed", "Team"), sent.names)
        assertTrue(sent.rows.none { it.pending })
    }

    @Test fun moreChangesThanOneBatchHoldsAreAllSent() {
        val existing = pair(card("Ada"), card("Grace"), group("Team", "Grace")).first
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, existing.sync().outcome)
        existing.checkImportedMemberships()
        val (kotlin, rust) = pair()
        both(kotlin, rust)
        val names = (10..42).map { "Contact $it" }
        for (side in listOf(kotlin, rust)) {
            side.newGroup("Everyone")
            for (name in names) {
                side.insert(name)
                side.join(name, "Everyone")
            }
        }
        val sent = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf(30, 4), sent.sent)
        assertEquals(names.map { "MEMBER:$it" }, sent.members("Everyone"))
        assertTrue(sent.rows.none { it.pending })
    }

    /** Some systems grant the contacts permission but show the app an empty store and refuse its writes. */
    @Test fun aStoreThatHidesItsContactsDeletesNothingOnTheServer() {
        val (kotlin, rust) = pair(card("Ada", "CATEGORIES:Home"), card("Grace"), group("Team", "Ada"))
        val filled = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, filled.outcome)
        for (side in listOf(kotlin, rust)) fixture.add(side.remote, card("Added meanwhile"))
        for (silently in listOf(false, true)) for (side in listOf(kotlin, rust)) {
            val hidden = side.syncHidden(silently)
            assertEquals("${side.label} reports the failure", SyncManager.ProviderOutcome.FAILURE, hidden.outcome)
            assertEquals("${side.label} uploads nothing", emptyList<Int>(), hidden.sent)
            assertEquals("${side.label} keeps the server's contacts", filled.server,
                hidden.server.filterNot { "FN:Added meanwhile" in it })
            assertEquals("${side.label} keeps the phone's contacts", filled.rows, hidden.rows)
        }
        val shown = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, shown.outcome)
        assertEquals(listOf("Ada", "Added meanwhile", "Grace", "Team"), shown.names)
        assertEquals(filled.rows.size + 1, shown.rows.size)
    }

    private fun aGuardedReplacementCannotYieldHalfway() {
        val (kotlin, rust) = pair(card("Large", "NOTE:Before"), card("Later"))
        both(kotlin, rust)
        val addresses = Array(550) { "EMAIL:address$it@example.invalid" }
        for (side in listOf(kotlin, rust)) {
            side.changeOnServer("Large") { card("Large", "NOTE:After", *addresses) }
            side.changeOnServer("Later") { card("Later", "NOTE:Still moving") }
        }
        fake.itemPageSize = 1
        val partial = both(kotlin, rust)
        assertTrue("later contact was blocked", partial.rows.any { "NOTE:Still moving" in it.text })
        val large = partial.rows.single { name(it.text) == "Large" }.text
        // Providers can have different atomic operation limits. Either all
        // email rows and the new revision commit, or the old contact survives.
        if (partial.outcome == SyncManager.ProviderOutcome.SUCCESS) {
            assertTrue("NOTE:After" in large)
            assertEquals(addresses.size, large.lines().count { it.startsWith("EMAIL") })
        } else {
            assertEquals(SyncManager.ProviderOutcome.FAILURE, partial.outcome)
            assertEquals(1, partial.failed)
            assertTrue("NOTE:Before" in large)
            assertTrue("EMAIL" !in large)
        }
        for (side in listOf(kotlin, rust)) side.changeOnServer("Large") { card("Large", "NOTE:Smaller") }
        val fixed = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, fixed.outcome)
        assertEquals(0, fixed.failed)
        assertTrue(fixed.rows.any { "NOTE:Smaller" in it.text })
        assertTrue(both(kotlin, rust).sent.isEmpty())
    }

    /** Times whole first downloads. `-e listingEvents 500` sets the size. See [RustSyncFixture.timedOrder]. */
    private fun aLargeGroupSurvivesTheFirstDownloadAndNextSync() {
        val members = Array(230) { "Contact $it" }
        val book = fixture.newCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK)
        fixture.add(book, *members.map { card(it) }.toTypedArray(), group("Team", *members))
        for (rust in listOf(false, true)) {
            val side = Side(rust, book)
            repeat(2) {
                val result = side.sync()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
                assertTrue(result.sent.isEmpty())
                val team = result.rows.single { name(it.text) == "Team" }
                assertFalse(team.pending)
                assertEquals(members.map { "MEMBER:$it" }.sorted(),
                    team.text.lines().filter { it.startsWith("MEMBER:") })
            }
        }
    }

    @Test fun aLargeAddressBookMatchesAndReportsItsTimes() {
        aLargeGroupSurvivesTheFirstDownloadAndNextSync()
        aGuardedReplacementCannotYieldHalfway()
        val count = InstrumentationRegistry.getArguments().getString("listingEvents")?.toInt() ?: 60
        val remote = fixture.newCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK)
        fixture.add(remote, *Array(count) { card("Contact $it", "TEL;TYPE=cell:+1555$it", "CATEGORIES:Label ${it % 5}") })
        val times = Bundle()
        val results = fixture.timedOrder.mapIndexed { index, rust ->
            val side = Side(rust, remote)
            side.sync().also { times.putLong("contacts${index}${side.label}Ms", side.lastMs) }
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, results[0].outcome)
        assertEquals(count, results[0].rows.size)
        for (result in results) assertEquals(results[0], result)
        times.putInt("contacts", count)
        // 2 is a report during a test. 0 would end it.
        instrumentation.sendStatus(2, times)
    }

    /** [text] holds what the two sides must agree on. */
    private data class Row(val text: String, val pending: Boolean, val deleted: Boolean)

    /** What a side's phone and its server address book hold after a sync, without the ids that differ by side. */
    private data class Result(val outcome: SyncManager.ProviderOutcome, val rows: List<Row>, val labels: List<String>,
        val server: List<String>, val sent: List<Int>, val failed: Int, val completed: Boolean) {
        val names get() = server.filter { FN in it }.map(::name).sorted()
        fun card(name: String): List<String> = server.single { FN in it && name(it) == name }.lines()
        fun members(group: String) = card(group).filter { it.startsWith("MEMBER:") }
    }

    private inner class Side(var rust: Boolean, val remote: Collection) {
        val label get() = if (rust) "Rust" else "Kotlin"
        private val account = fixture.newAccount()
        private val settings = AccountSettings(context, account)
        private val cache = EtebaseLocalCache.getInstance(context, account.name)
        private val book: LocalAddressBook
        val batchPath = Regex(Regex.escape("collection/${remote.uid}/item/transaction/"))
        val listingPath = Regex(Regex.escape("collection/${remote.uid}/item/"))
        var lastMs = 0L
            private set

        init {
            fixture.refreshCollections(account, settings)
            book = LocalAddressBook.create(context, provider, account,
                synchronized(cache) { cache.collectionGet(fixture.server.collectionManager, remote.uid) })
            books[account] = book
            // Only this test may sync it.
            ContentResolver.setIsSyncable(book.androidAccount, ContactsContract.AUTHORITY, 0)
        }

        /** A sync that sees no contact and can store none. What it left behind is read from the real store. */
        fun syncHidden(silently: Boolean): Result = CategoryQueryFaultProvider.open(context).use { session ->
            session.hideEverything(silently)
            sync(through = session.client)
        }

        fun sync(through: ContentProviderClient = provider, before: () -> Unit = {}): Result {
            fixture.refreshCollections(account, settings)
            before()
            val earlier = fake.uploadSizes.size
            val started = SystemClock.elapsedRealtime()
            val outcome = fixture.run(rust) {
                ContactsSyncManager(context, book.androidAccount, settings, Bundle(), ContactsContract.AUTHORITY, through,
                    SyncResult(), LocalAddressBook(context, book.androidAccount, through), fake.baseUrl.toHttpUrl()).use { it.performSync() }
            }
            lastMs = SystemClock.elapsedRealtime() - started
            val sent = fake.uploadSizes.drop(earlier)
            val itemMgr = fixture.items(remote)
            val stored = fake.itemUids(remote.uid).map { itemMgr.fetch(it) }
            val live = book.findAll()
            val pending = book.findDirty().map(::key).toSet()
            if (outcome == SyncManager.ProviderOutcome.SUCCESS && pending.isEmpty()) {
                val revisions = stored.filterNot { it.isDeleted }.associate { it.uid to it.etag }
                assertEquals("$label stores the server's revisions", revisions, live.associate { it.fileName to eTag(it) })
                assertEquals("$label caches the server's revisions", revisions, synchronized(cache) {
                    cache.itemList(itemMgr, remote.uid).associate { it.item.uid to it.item.etag }
                })
            }
            val phone = (live.map { it to false } + book.findDeleted().map { it to true }).map { (row, deleted) ->
                Triple(row.content, key(row) in pending, deleted)
            }
            val server = stored.map { if (it.isDeleted) DELETED else String(it.content, Charsets.UTF_8) }
            val phoneNames = names(phone.map { it.first })
            val serverNames = names(server)
            return Result(outcome,
                phone.map { (text, waits, deleted) -> Row(comparable(text, phoneNames), waits, deleted) }.sortedBy { it.toString() },
                book.categoryGroups().values.sorted(),
                server.map { comparable(it, serverNames) }.sorted(),
                sent,
                synchronized(cache) { cache.failedItems(remote.uid) }.size,
                book.syncState != null)
        }

        private fun key(row: LocalAddress) = (row is LocalGroup) to if (row is LocalGroup) row.id else (row as LocalContact).id

        private fun eTag(row: LocalAddress) = if (row is LocalGroup) row.eTag else (row as LocalContact).eTag

        /** Rows made here, so that adding many to a group need not read them all each time. */
        private val inserted = HashMap<String, Long>()

        private fun id(name: String): Long = inserted[name] ?: checkNotNull(find(name).id)

        private fun find(name: String) = book.findAllContacts().single { it.contact?.displayName == name }

        fun edit(name: String, change: Contact.() -> Unit) {
            val row = find(name)
            row.updateAsDirty(checkNotNull(row.contact).apply(change))
        }

        fun insert(name: String, vararg labels: String) {
            val row = LocalContact(book, Contact().apply { displayName = name; categories += labels }, null, null)
            row.createAsDirty()
            inserted[name] = checkNotNull(row.id)
        }

        // The rest is written as a contacts app does it, so the store itself marks what changed.

        fun remove(name: String) = assertEquals(1, provider.delete(
            ContentUris.withAppendedId(RawContacts.CONTENT_URI, id(name)), null, null))

        fun newGroup(title: String) {
            checkNotNull(provider.insert(Groups.CONTENT_URI, ContentValues().apply {
                put(Groups.ACCOUNT_NAME, book.androidAccount.name)
                put(Groups.ACCOUNT_TYPE, book.androidAccount.type)
                put(Groups.TITLE, title)
            }))
        }

        fun checkImportedMemberships() = runBlocking {
            val generation = checkNotNull(AccountManager.get(context).getUserData(account, AccountSettings.KEY_CREATION_ID))
            val identity = CollectionLifecycleIdentity.existing(account, generation, remote.uid, Constants.ETEBASE_TYPE_ADDRESS_BOOK)
            val target = GuideImport.Target(remote.uid, "Personal", checkNotNull(book.importGeneration(context)), false)
            suspend fun importCards(text: String, choice: DuplicateChoice) = text.byteInputStream().reader().use {
                importFileEntries(context, identity, null, it, ImportResult(), { choice }, { _, _ -> },
                    guide = GuideFileAccess(target, { true }, { true }))
            }
            val grace = id("Grace")
            val originalGroup = groupId("Team")
            val missing = group("Team", "Ada", "Missing")
            for (choice in listOf(DuplicateChoice.UPDATE, DuplicateChoice.COPY)) {
                val refused = importCards(missing, choice)
                assertEquals(1L, refused.failed)
                assertFalse(refused.changed)
                assertEquals(listOf(grace), book.findGroupById(originalGroup).getMembers())
            }
            val incomplete = importCards(group("New", "Ada", "Missing"), DuplicateChoice.SKIP)
            assertEquals(1L, incomplete.failed)
            assertFalse(incomplete.changed)
            val copied = importCards(group("Team", "Ada") + card("Ada", "NOTE:New member"), DuplicateChoice.COPY)
            assertEquals(2L, copied.added)
            val member = book.findAllContacts().single { it.contact?.note == "New member" }
            val copy = book.findAll().filterIsInstance<LocalGroup>().single { it.id != originalGroup }
            assertEquals(listOf(checkNotNull(member.id)), copy.getMembers())
            assertEquals(listOf(grace), book.findGroupById(originalGroup).getMembers())
        }

        fun checkRetainedLabel() {
            try {
                assertTrue(book.hasPendingLabelEdits())
                assertTrue(book.keepUnsentChanges(context))
            } finally {
                cancelUnsentChanges(context)
            }
        }

        fun checkPendingRepair(title: String) {
            val group = book.findGroupById(groupId(title))
            group.stagePendingMembers(Contact())
            assertFalse(group.detachForRepair(requireNotNull(group.fileName)))
        }

        fun removeGroup(title: String) = assertEquals(1, provider.delete(
            ContentUris.withAppendedId(Groups.CONTENT_URI, groupId(title)), null, null))

        fun renameGroup(title: String, newTitle: String) = assertEquals(1, provider.update(
            ContentUris.withAppendedId(Groups.CONTENT_URI, groupId(title)),
            ContentValues().apply { put(Groups.TITLE, newTitle) }, null, null))

        fun join(name: String, group: String) {
            checkNotNull(provider.insert(Data.CONTENT_URI, ContentValues().apply {
                put(Data.RAW_CONTACT_ID, id(name))
                put(Data.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
                put(GroupMembership.GROUP_ROW_ID, groupId(group))
            }))
        }

        fun leave(name: String, group: String) = assertEquals(1, provider.delete(Data.CONTENT_URI,
            "${Data.RAW_CONTACT_ID}=? AND ${Data.MIMETYPE}=? AND ${GroupMembership.GROUP_ROW_ID}=?",
            arrayOf(id(name).toString(), GroupMembership.CONTENT_ITEM_TYPE, groupId(group).toString())))

        private fun groupId(title: String): Long = checkNotNull(provider.query(Groups.CONTENT_URI, arrayOf(Groups._ID),
            "${Groups.ACCOUNT_NAME}=? AND ${Groups.ACCOUNT_TYPE}=? AND ${Groups.TITLE}=? AND ${Groups.DELETED}=0",
            arrayOf(book.androidAccount.name, book.androidAccount.type, title), null)).use {
            assertEquals("groups named $title", 1, it.count)
            it.moveToFirst()
            it.getLong(0)
        }

        fun removeOnServer(name: String) {
            val itemMgr = fixture.items(remote)
            itemMgr.batch(arrayOf(itemMgr.fetch(checkNotNull(find(name).fileName)).apply { delete() }))
        }

        /** Rewrites the item of [name], or the only one that is no vCard. */
        fun changeOnServer(name: String?, change: (String) -> String?) {
            val itemMgr = fixture.items(remote)
            val item = fake.itemUids(remote.uid).map { itemMgr.fetch(it) }.filterNot { it.isDeleted }.single {
                val text = String(it.content, Charsets.UTF_8)
                if (name == null) FN !in text else FN in text && name(text) == name
            }
            val updated = change(String(item.content, Charsets.UTF_8))
            if (updated == null) item.delete() else item.setContent(updated)
            itemMgr.batch(arrayOf(item))
        }

        /** As if the contacts store had lost this address book's own state, so the next sync lists from the start. */
        fun forgetListing() {
            book.syncState = null
        }

        /** As a contact from before labels were stored, whose revision is no longer in the cache. */
        fun forgetLabels(name: String) {
            // Evict the cache without inventing a different applied revision on the phone.
            val uid = requireNotNull(find(name).fileName)
            synchronized(cache) { cache.itemUnset(fixture.items(remote), remote.uid, uid) }
            assertEquals(1, provider.update(
                book.syncAdapterURI(ContentUris.withAppendedId(RawContacts.CONTENT_URI, id(name))),
                ContentValues().apply { putNull(LocalContact.COLUMN_CATEGORIES) }, null, null))
        }
    }

    private fun pair(vararg contents: String): Pair<Side, Side> {
        fun side(rust: Boolean) =
            Side(rust, fixture.newCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK).also { fixture.add(it, *contents) })
        return side(false) to side(true)
    }

    private fun both(kotlin: Side, rust: Side, before: (Side) -> Unit = {}): Result {
        val expected = kotlin.sync(before = { before(kotlin) })
        assertEquals(expected, rust.sync(before = { before(rust) }))
        assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
        return expected
    }

    /** Syncs each side and does [change] while the request that [hold] parks is under way. */
    private fun during(kotlin: Side, rust: Side, hold: (Side) -> FakeEtebaseServer.Hold, change: (Side) -> Unit): Result {
        val executor = Executors.newSingleThreadExecutor()
        try {
            val results = listOf(kotlin, rust).map { side ->
                val parked = hold(side)
                val run = executor.submit<Result> { side.sync() }
                parked.awaitArrival()
                change(side)
                parked.release()
                run.get(60, TimeUnit.SECONDS)
            }
            assertEquals(results[0], results[1])
            return results[0]
        } finally {
            fake.releaseAll()
            executor.shutdownNow()
        }
    }

    private companion object {
        const val DELETED = "deleted"
        const val FN = "\nFN:"

        fun uid(name: String) = "uid-" + name.lowercase().replace(' ', '-')

        fun card(name: String, vararg lines: String) = (listOf("BEGIN:VCARD", "VERSION:4.0", "UID:${uid(name)}", "FN:$name",
            "N:;$name;;;") + lines + "END:VCARD").joinToString("\r\n", postfix = "\r\n")

        fun group(name: String, vararg members: String) = (listOf("BEGIN:VCARD", "VERSION:4.0", "UID:${uid(name)}",
            "KIND:group", "FN:$name") + members.map { "MEMBER:urn:uuid:${uid(it)}" } + "END:VCARD")
            .joinToString("\r\n", postfix = "\r\n")

        fun name(text: String) = text.lines().first { it.startsWith("FN:") }.removePrefix("FN:")

        /** Names by UID. A contact made on a phone gets a random one. */
        fun names(texts: List<String>) = texts.filter { FN in it }
            .associate { text -> text.lines().first { it.startsWith("UID:") }.removePrefix("UID:") to name(text) }

        /** Every line but those that name the writer or an id, in a fixed order. */
        fun comparable(text: String, names: Map<String, String>): String = text.replace(Regex("\r?\n[ \t]"), "").lines()
            .filterNot { line -> line.isEmpty() || listOf("UID:", "PRODID:", "REV:").any(line::startsWith) }
            .map { line ->
                when {
                    line.startsWith("MEMBER:urn:uuid:") -> "MEMBER:" + names[line.removePrefix("MEMBER:urn:uuid:")]
                    line.startsWith("CATEGORIES:") -> "CATEGORIES:" + line.substringAfter(':').split(',').sorted().joinToString(",")
                    else -> line
                }
            }.sorted().joinToString("\n")
    }
}
