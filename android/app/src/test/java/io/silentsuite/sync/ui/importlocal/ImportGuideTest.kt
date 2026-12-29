package io.silentsuite.sync.ui.importlocal

import io.silentsuite.sync.FreePlan
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import org.junit.Assert.*
import org.junit.Test

class ImportGuideTest {
    @Test fun allThreeDestinationsRequireACompleteEmptyPageAgainBeforeCopy() {
        for (provider in listOf("42", "address-book-generation", "org.dmfs.tasks:42")) {
            val target = GuideImport.Target("owned", "Personal", provider, needsEmptyListing = true)
            assertFalse(target.readyForImport({ false }) { error("stale discovery") })
            assertThrows(SecurityException::class.java) {
                target.readyForImport({ true }) { throw SecurityException() }
            }
            assertFalse(target.readyForImport({ true }) { false to 0 })
            assertFalse(target.readyForImport({ true }) { false to 1 })
            assertTrue(target.readyForImport({ true }) { true to 0 })
            // The first remote item appeared while the duplicate prompt was open.
            assertFalse(target.readyForImport({ true }) { true to 1 })
            assertThrows(java.io.IOException::class.java) {
                target.readyForImport({ true }) { throw java.io.IOException() }
            }
        }
    }

    @Test fun aListingCannotOutliveTheAccountCacheOrProviderItWasReadFor() {
        val target = GuideImport.Target("owned", "Personal", "42", needsEmptyListing = true)
        assertFalse(target.readyForImport({ false }) { error("no read for stale target") })
        var current = true
        assertFalse(target.readyForImport({ current }) {
            current = false
            true to 0
        })
        val synced = target.copy(needsEmptyListing = false)
        assertNotEquals(target, synced)
        assertTrue(synced.readyForImport({ true }) { error("already synced") })
        assertFalse(synced.readyForImport({ false }) { error("stale") })
    }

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
        val types = SystemSyncPolicy.Type.entries
        for (blocked in types) {
            val snapshot = SystemSyncPolicy.Snapshot(types.associateWith {
                SystemSyncPolicy.Effective(
                    if (it == blocked) SystemSyncPolicy.Mode.WEB_ONLY else SystemSyncPolicy.Mode.BOTH,
                    providerAvailable = true, permissionGranted = true, manual = true, automatic = true, waiting = false)
            }, 0L, true)
            assertFalse(GuideImport.deviceReady(snapshot, blocked))
            for (other in types.filter { it != blocked }) {
                assertTrue(GuideImport.deviceReady(snapshot, other))
                assertFalse(GuideImport.deviceReady(snapshot.copy(readable = false), other))
            }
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
