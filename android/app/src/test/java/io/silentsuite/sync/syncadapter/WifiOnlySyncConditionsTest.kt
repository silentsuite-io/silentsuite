package io.silentsuite.sync.syncadapter

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** A saved WiFi network name can never be matched without location access (#971). */
class WifiOnlySyncConditionsTest {
    private val sourceRoot = File("src/main/java/io/silentsuite/sync")

    @Test
    fun savedNetworkNameBlocksAutomaticSyncWithoutReadingTheNetwork() {
        var networkReads = 0
        assertFalse(wifiOnlySyncAllowed("Home") { networkReads++; true })
        assertFalse(wifiOnlySyncAllowed("") { networkReads++; true })
        assertEquals(0, networkReads)
    }

    @Test
    fun withoutSavedNameWifiOnlyFollowsTheConnectedWifiCheck() {
        assertTrue(wifiOnlySyncAllowed(null) { true })
        assertFalse(wifiOnlySyncAllowed(null) { false })
    }

    @Test
    fun conditionsNeverReadTheWifiNameAndStayOffWithoutWifiOnly() {
        val source = File(sourceRoot, "syncadapter/SyncAdapterService.kt").readText()
        val conditions = source.substringAfter("internal fun syncConditionsAllow(")
            .substringBefore("internal fun putSyncAttempt(")
        assertTrue(conditions.contains(
            "!settings.syncWifiOnly || wifiOnlySyncAllowed(settings.syncWifiOnlySSID) { onConnectedWifi(context) }"))
        assertTrue("plain Wi-Fi-only still needs connected WiFi",
            conditions.contains("network.type != ConnectivityManager.TYPE_WIFI || !network.isConnected"))
        listOf("WifiManager", "WIFI_SERVICE", "connectionInfo", ".ssid", "!!").forEach {
            assertFalse("sync conditions must not use $it", conditions.contains(it))
        }
        assertFalse(source.contains("android.net.wifi"))
        assertTrue("a missing ConnectivityManager counts as no network",
            conditions.contains("as? ConnectivityManager)?.activeNetworkInfo"))
    }

    @Test
    fun manualRunsStillSkipTheConditions() {
        mapOf(
            "syncadapter/CalendarsSyncAdapterService.kt" to
                "!extras.containsKey(ContentResolver.SYNC_EXTRAS_MANUAL) && !checkSyncConditions(settings)",
            "syncadapter/ContactsSyncAdapterService.kt" to
                "!extras.containsKey(ContentResolver.SYNC_EXTRAS_MANUAL) && !checkSyncConditions(settings)",
            "syncadapter/AddressBooksSyncAdapterService.kt" to
                "!extras.containsKey(ContentResolver.SYNC_EXTRAS_MANUAL) && !checkSyncConditions(settings)",
            "syncadapter/TasksSyncAdapterService.kt" to
                "!extras.containsKey(ContentResolver.SYNC_EXTRAS_MANUAL) && !checkSyncConditions(accountSettings)",
        ).forEach { (file, guard) ->
            assertTrue("$file keeps its manual bypass", File(sourceRoot, file).readText().contains(guard))
        }
        // Notes runs decide with NotesNetwork: a run the user started follows the Sync now for Notes
        // setting instead of this switch (NotesNetworkPolicy.decide, NotesNetworkPolicyTest).
        assertTrue("the Notes runner tells NotesNetwork whether the user started the run",
            File(sourceRoot, "notes/NotesSyncRunner.kt").readText()
                .contains("NotesNetwork.verdict(appContext, manager, account, settings, explicit = request.manual)"))
    }

    @Test
    fun theAppNeverAsksForLocation() {
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertFalse("no location permission", manifest.contains("_LOCATION"))
    }
}
