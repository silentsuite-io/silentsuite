package io.silentsuite.sync.ui.etebase

import io.silentsuite.sync.Constants
import org.junit.Assert.assertEquals
import org.junit.Test

class ItemPresentationTest {
    private data class Entry(val name: String, val deleted: Boolean, val content: String = "BEGIN:VCARD", val mtime: Long? = 1L)

    private fun ItemPresentation.select(type: String, entries: List<Entry>) =
        select(type, entries, { it.deleted }, { isEmptiedDeletion(it.deleted, it.content, it.mtime) })

    private val entries = listOf(
        Entry("live-1", false),
        Entry("deleted-1", true),
        Entry("live-2", false),
        Entry("deleted-2", true)
    )

    @Test
    fun ordinaryAddressBookListLeavesDeletedContactsOut() {
        assertEquals(
            listOf("live-1", "live-2"),
            ItemPresentation.ORDINARY.select(Constants.ETEBASE_TYPE_ADDRESS_BOOK, entries).map { it.name }
        )
    }

    @Test
    fun recoveryListShowsOnlyDeletedContactsInOrder() {
        assertEquals(
            listOf("deleted-1", "deleted-2"),
            ItemPresentation.DELETED_CONTACTS.select(Constants.ETEBASE_TYPE_ADDRESS_BOOK, entries).map { it.name }
        )
    }

    @Test
    fun recoveryListLeavesOutOnlyDeletionsWhoseDetailsWereCleanedUp() {
        val deletions = listOf(
            Entry("web-deletion", true, content = ""),
            Entry("web-deletion-without-time", true, content = "", mtime = null),
            Entry("cleaned-up", true, content = "", mtime = 0L),
            Entry("content-left", true, mtime = 0L),
            Entry("live-empty", false, content = "", mtime = 0L),
        )
        assertEquals(
            listOf("web-deletion", "web-deletion-without-time", "content-left"),
            ItemPresentation.DELETED_CONTACTS.select(Constants.ETEBASE_TYPE_ADDRESS_BOOK, deletions).map { it.name }
        )
        assertEquals(
            listOf("live-empty"),
            ItemPresentation.ORDINARY.select(Constants.ETEBASE_TYPE_ADDRESS_BOOK, deletions).map { it.name }
        )
        assertEquals(deletions, ItemPresentation.ORDINARY.select(Constants.ETEBASE_TYPE_CALENDAR, deletions))
    }

    @Test
    fun calendarsTasksAndNotesKeepEveryEntryAndHaveNoContactsRecoveryList() {
        listOf(Constants.ETEBASE_TYPE_CALENDAR, Constants.ETEBASE_TYPE_TASKS, Constants.ETEBASE_TYPE_NOTES).forEach { type ->
            assertEquals(type, entries, ItemPresentation.ORDINARY.select(type, entries))
            assertEquals(type, emptyList<Entry>(), ItemPresentation.DELETED_CONTACTS.select(type, entries))
        }
    }
}
