package io.silentsuite.sync.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Sync now makes its Notes request with the id it recorded. No device step reaches this order, so the text is kept. */
class SyncNowContractTest {
    private val main = File("src/main/java/io/silentsuite/sync")

    @Test fun `Sync now records Notes as requested before the request with the same id`() {
        val request = File(main, "syncadapter/RequestSync.kt").readText().replace("\r\n", "\n")
        val record = "statusStore?.recordRequested(it, setOf(SyncStatusStore.Service.NOTES), requestId, System.currentTimeMillis())"
        val notes = "NotesSyncCoordinator.request(context, account, notesCreationId, NotesSyncPolicy.Trigger.MANUAL, requestId,"
        assertEquals("Notes is recorded as requested once", 1, request.split(record).size - 1)
        assertEquals("Notes is asked for once, as a run the user started", 1, request.split(notes).size - 1)
        assertTrue("Notes is recorded as requested before the request that carries the same id",
            request.indexOf(record) in 0 until request.indexOf(notes))
    }
}
