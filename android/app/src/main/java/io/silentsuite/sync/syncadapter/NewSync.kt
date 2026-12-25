/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings.Companion.writeVerified
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import org.json.JSONObject
import java.util.logging.Level

/**
 * The "New calendar sync" switch (Settings > Experimental, off by default), kept on the account row.
 *
 * Both syncs use the same rows, change marks, cache and cursor, and [RustSync] keeps nothing between runs. So the
 * app's own sync can take over after any run, also after one that stopped halfway. It does until the next app
 * version, or until the switch is turned off and on, once Rust fails by itself or the app dies three times in a row
 * while syncing the same calendar.
 */
internal object NewSync {
    enum class State { OFF, ON, PAUSED }

    private const val KEY_ENABLED = "new_sync_enabled_v1"
    /** The app version that paused it. */
    private const val KEY_PAUSED = "new_sync_paused_v1"
    /** Runs that never came back, by calendar. One count for all calendars would be cleared by the healthy ones. */
    internal const val KEY_UNFINISHED = "new_sync_unfinished_v1"
    private const val MAX_UNFINISHED = 3
    private val version = BuildConfig.VERSION_CODE.toString()

    /**
     * TEST BUILD ONLY, never for main: every calendar, address book and task list syncs in Rust, whatever the switch
     * says. There is no pause and no other sync to take over, so a failure shows. The comparison tests clear it.
     */
    @Volatile internal var only = true

    /** What runs a sync, or null when the library does not load. Only tests replace it. */
    @Volatile internal var engine: () -> ((SyncManager<*>.RemoteSync) -> Int)? =
        { if (RustSync.available) RustSync::run else null }

    fun state(manager: AccountManager, account: Account): State = if (only) State.ON else try {
        when {
            manager.getUserData(account, KEY_ENABLED) != "true" -> State.OFF
            manager.getUserData(account, KEY_PAUSED) == version -> State.PAUSED
            else -> State.ON
        }
    } catch (_: Exception) {
        State.OFF
    }

    fun set(manager: AccountManager, account: Account, enabled: Boolean): Boolean =
        writeVerified(manager, account, KEY_PAUSED, "") && writeVerified(manager, account, KEY_UNFINISHED, "") &&
            writeVerified(manager, account, KEY_ENABLED, if (enabled) "true" else "false")

    /** Runs [sync] in Rust and returns how many items still need a retry, or null when the app's own sync has to run. */
    fun run(context: Context, account: Account, type: CollectionInfo.Type, collection: String,
            sync: () -> SyncManager<*>.RemoteSync): Int? {
        if (only) {
            Logger.log.info("Using only the new sync: $type")
            val engine = engine() ?: throw IllegalStateException("The new sync cannot be loaded")
            // Its own type would be repeated quietly.
            return try { engine(sync()) } catch (e: RustSyncException) { throw IllegalStateException("The new sync failed", e) }
        }
        if (type != CollectionInfo.Type.CALENDAR) return null
        val manager = AccountManager.get(context)
        if (state(manager, account) != State.ON) return null
        val engine = engine() ?: return null
        val unfinished = unfinished(manager, account).optInt(collection)
        if (unfinished >= MAX_UNFINISHED) {
            pause(manager, account)
            return null
        }
        // Stored before the run, so it is still there when the app dies.
        if (!setUnfinished(manager, account, collection, unfinished + 1)) return null
        Logger.log.info("Using the new calendar sync")
        val retry = try {
            engine(sync())
        } catch (e: Exception) {
            // An Error is not caught: it usually ends the app, so its run stays counted as unfinished.
            if (e is RustSyncException) {
                Logger.log.log(Level.SEVERE, "The new calendar sync failed", e)
                pause(manager, account)
            } else setUnfinished(manager, account, collection, 0)
            throw e
        }
        setUnfinished(manager, account, collection, 0)
        return retry
    }

    private fun pause(manager: AccountManager, account: Account) {
        Logger.log.warning("The new calendar sync is paused until the next app version")
        writeVerified(manager, account, KEY_PAUSED, version)
        writeVerified(manager, account, KEY_UNFINISHED, "")
    }

    private fun unfinished(manager: AccountManager, account: Account): JSONObject =
        runCatching { JSONObject(manager.getUserData(account, KEY_UNFINISHED)) }.getOrDefault(JSONObject())

    private fun setUnfinished(manager: AccountManager, account: Account, collection: String, count: Int): Boolean {
        val all = unfinished(manager, account)
        if (count == 0) all.remove(collection) else all.put(collection, count)
        return writeVerified(manager, account, KEY_UNFINISHED, all.toString())
    }
}
