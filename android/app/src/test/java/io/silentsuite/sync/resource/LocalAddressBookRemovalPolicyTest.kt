package io.silentsuite.sync.resource

import io.silentsuite.sync.syncadapter.SyncStatusStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalAddressBookRemovalPolicyTest {
    @Test fun `child removal is recorded only after true confirmation`() {
        var recorded = 0
        onConfirmedAddressBookRemoval(false) { recorded++ }
        assertEquals(0, recorded)
        onConfirmedAddressBookRemoval(true) { recorded++ }
        assertEquals(1, recorded)
    }

    @Test fun `a row records its owner again when it stores none or an earlier generation`() {
        val current = SyncStatusStore.identityFromStorageKey("a".repeat(64))!!
        assertTrue("created before 0.5", addressBookOwnerOutdated(null, "generation", current))
        assertTrue(addressBookOwnerOutdated("b".repeat(64), "generation", current))
        assertFalse(addressBookOwnerOutdated(current.storageKey, "generation", current))
        assertFalse("no generation to record", addressBookOwnerOutdated(null, null, current))
    }
}
