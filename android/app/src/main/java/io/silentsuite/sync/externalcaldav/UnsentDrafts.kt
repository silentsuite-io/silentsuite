/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.externalcaldav

import android.content.Context
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import io.silentsuite.sync.EtebaseLocalCache
import java.io.File
import java.io.IOException

/** Connected-calendar changes this phone keeps outside the calendar, all of which a sign-out deletes. */
internal object UnsentDrafts {
    /**
     * One key per change kept for the account: `cal:<row>` where it belongs to a calendar row, so a change that is
     * in both places counts once. Only names and row numbers are read. Throws when anything there cannot be read.
     */
    fun keys(context: Context, accountName: String, server: String?, generation: String): Set<String> {
        val keys = mutableSetOf<String>()
        for (binding in list(EtebaseLocalCache.hostedDraftsDirectory(context, accountName)))
            for (source in list(binding)) for (file in list(source))
                file.name.removeSuffix(".bak").toLongOrNull()?.let { keys += "cal:$it" }
        if (server != null)
            for (file in list(EtebaseLocalCache.linkedDirectory(context, accountName, server, generation)))
                if (file.name.endsWith(".db")) journal(file, keys)
        return keys
    }

    private fun list(directory: File): List<File> =
        if (!directory.isDirectory) emptyList()
        else directory.listFiles()?.toList() ?: throw IOException("Cannot list kept changes")

    private fun journal(file: File, keys: MutableSet<String>) {
        // The default handler deletes a file it finds corrupt. This only counts.
        val keep = DatabaseErrorHandler { }
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE, keep).use { db ->
            val tables = db.rawQuery("SELECT name FROM sqlite_master WHERE type='table'", null).use {
                buildSet { while (it.moveToNext()) add(it.getString(0)) }
            }
            // A superseded edit was replaced by a newer one, which is counted itself.
            for ((table, open) in listOf("drafts" to "1", "edits" to "status!='superseded'")) if (table in tables)
                db.rawQuery("SELECT rowId,uid FROM $table WHERE $open", null).use {
                    while (it.moveToNext())
                        keys += if (it.isNull(0)) "link:${file.name}:${it.getString(1)}" else "cal:${it.getLong(0)}"
                }
        }
    }
}
