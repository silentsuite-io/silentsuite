package io.silentsuite.sync.ui.notes

import android.os.DeadObjectException
import android.os.TransactionTooLargeException
import io.silentsuite.sync.R
import org.junit.Assert.assertEquals
import org.junit.Test

/** What a refused copy says: "too large" only when the size was the reason. */
class SensitiveClipTest {
    @Test fun `an oversized transaction says the text is too large`() {
        assertEquals(R.string.notes_copy_too_large, SensitiveClip.refusalMessage(RuntimeException(TransactionTooLargeException())))
    }

    @Test fun `any other refusal says the text could not be copied`() {
        for (e in listOf(RuntimeException("refused"), RuntimeException(DeadObjectException()), SecurityException("denied"), IllegalStateException()))
            assertEquals(e.toString(), R.string.notes_copy_failed, SensitiveClip.refusalMessage(e))
    }
}
