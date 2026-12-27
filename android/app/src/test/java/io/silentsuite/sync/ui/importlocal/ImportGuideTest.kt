package io.silentsuite.sync.ui.importlocal

import io.silentsuite.sync.FreePlan
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import org.junit.Assert.*
import org.junit.Test

class ImportGuideTest {
    @Test fun theSetupOfferIsConsumedOnceAndNeverTransfersAcrossGenerations() {
        assertFalse(ImportGuide.takeOffer("existing"))
        ImportGuide.offer("new")
        assertFalse(ImportGuide.takeOffer("other"))
        assertFalse(ImportGuide.takeOffer("new"))
        ImportGuide.offer("new")
        assertTrue(ImportGuide.takeOffer("new"))
        assertFalse(ImportGuide.takeOffer("new"))
    }

    @Test fun pausedSharedAndGeneratedDestinationsAreExcluded() {
        val plan = FreePlan(null, 3, setOf("owned", "paused"), setOf("shared"), setOf("owned", "shared"))
        assertTrue(ImportGuide.selectable(true, true, "owned", plan))
        assertFalse(ImportGuide.selectable(true, true, "owned", plan.copy(editable = emptySet())))
        assertFalse(ImportGuide.selectable(true, true, "paused", plan))
        assertFalse(ImportGuide.selectable(true, true, "shared", plan))
        assertFalse(ImportGuide.selectable(true, false, "owned", plan))
        assertFalse(ImportGuide.selectable(false, true, "shared", null))
        assertTrue(ImportGuide.selectable(true, true, "personal", null))
    }

    @Test fun appOnlySelectionBlocksOnlyItsOwnProvider() {
        val types = listOf(SystemSyncPolicy.Type.CALENDAR, SystemSyncPolicy.Type.CONTACTS)
        for (blocked in types) {
            val snapshot = SystemSyncPolicy.Snapshot(types.associateWith {
                SystemSyncPolicy.Effective(
                    if (it == blocked) SystemSyncPolicy.Mode.WEB_ONLY else SystemSyncPolicy.Mode.BOTH,
                    providerAvailable = true, permissionGranted = true, manual = true, automatic = true, waiting = false)
            }, 0L, true)
            assertFalse(GuideImport.deviceReady(snapshot, blocked))
            assertTrue(GuideImport.deviceReady(snapshot, types.single { it != blocked }))
            assertFalse(GuideImport.deviceReady(snapshot.copy(readable = false), types.single { it != blocked }))
        }
    }

    @Test fun soleAuthenticatedAdminNeedsNoTypedLoginMatch() {
        assertTrue(GuideImport.privateMembership(true, listOf("canonical-user")))
        assertFalse(GuideImport.privateMembership(false, listOf("canonical-user")))
        assertFalse(GuideImport.privateMembership(true, listOf("canonical-user", "another-member")))
        assertFalse(GuideImport.privateMembership(true, emptyList()))
        assertFalse(GuideImport.privateMembership(true, listOf(null)))
    }

    @Test fun sourceKeySeparatesCalendarsAndDoesNotExposeTheAccount() {
        val key = GuideEvent.sourceKey("provider", "user@example.invalid", "sync:one", "uid:event", lazyOf("phone-a"))
        assertTrue(key.matches(Regex("[a-f0-9]{64}")))
        assertEquals(key, GuideEvent.sourceKey("provider", "user@example.invalid", "sync:one", "uid:event", lazyOf("phone-a")))
        assertNotEquals(key, GuideEvent.sourceKey("provider", "user@example.invalid", "sync:two", "uid:event", lazyOf("phone-a")))
        assertNotEquals(key, GuideEvent.sourceKey("provider", "other@example.invalid", "sync:one", "uid:event", lazyOf("phone-a")))
    }

    @Test fun onlyLocalRowKeysDependOnTheInstallation() {
        fun key(calendar: String, item: String, phone: String) =
            GuideEvent.sourceKey("LOCAL", "My calendar", calendar, item, lazyOf(phone))
        for (calendar in listOf("owner:mine", "sync:abc", "row:3")) {
            for (item in listOf("uid:event", "sync:event", "row:12")) {
                val first = key(calendar, item, "first")
                assertEquals(first, key(calendar, item, "first"))
                val second = key(calendar, item, "second")
                if (calendar == "row:3" || item == "row:12") {
                    assertNotEquals(first, second)
                    assertNotEquals(GuideEvent.qualified(first), GuideEvent.qualified(second))
                } else assertEquals(first, second)
            }
        }
    }
}
