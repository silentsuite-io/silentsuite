package io.silentsuite.sync.syncadapter

import android.content.ContentProvider
import android.content.ContentProviderClient
import android.content.ContentUris
import android.content.ContentValues
import android.database.Cursor
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import androidx.test.rule.provider.ProviderTestRule
import at.bitfire.ical4android.TaskProvider
import org.dmfs.tasks.contract.TaskContract
import org.dmfs.tasks.contract.TaskContract.Properties
import org.dmfs.tasks.contract.TaskContract.TaskLists
import org.dmfs.tasks.contract.TaskContract.Tasks

/**
 * An in-memory stand-in for the store of a tasks app, because the emulators in CI have none. It keeps what it is
 * given and does only what the task sync relies on: rows of one list or account, a task joined with its
 * properties, and a delete by anyone but the sync adapter that only marks the task. Like the real ones it refuses
 * to unmark a deleted task. It validates nothing else.
 */
class TestTaskProvider : ContentProvider() {
    companion object {
        private const val LISTS = TaskLists.CONTENT_URI_PATH
        private const val TASKS = Tasks.CONTENT_URI_PATH
        private const val PROPERTIES = Properties.CONTENT_URI_PATH

        fun open(): TaskProvider {
            val name = TaskProvider.ProviderName.OpenTasks
            @Suppress("DEPRECATION")
            val rule = ProviderTestRule.Builder(TestTaskProvider::class.java, name.authority).build()
            val client = checkNotNull(rule.resolver.acquireContentProviderClient(name.authority))
            // The public ways to one check the version of an installed tasks app.
            return TaskProvider::class.java
                .getDeclaredConstructor(TaskProvider.ProviderName::class.java, ContentProviderClient::class.java)
                .apply { isAccessible = true }
                .newInstance(name, client)
        }
    }

    private lateinit var db: SQLiteDatabase
    /** Columns by table. Any other column is added when it is first written. */
    private val columns = mutableMapOf<String, MutableSet<String>>()

    override fun onCreate(): Boolean {
        db = SQLiteDatabase.create(null)
        val sync = (1..8).associate { "sync$it" to "" }
        table(LISTS, mapOf(TaskLists._ID to "INTEGER PRIMARY KEY", TaskLists._SYNC_ID to "TEXT",
            TaskContract.ACCOUNT_NAME to "TEXT", TaskContract.ACCOUNT_TYPE to "TEXT") + sync)
        table(TASKS, mapOf(Tasks._ID to "INTEGER PRIMARY KEY", Tasks.LIST_ID to "INTEGER", Tasks._SYNC_ID to "TEXT",
            Tasks._DIRTY to "INTEGER NOT NULL DEFAULT 1", Tasks._DELETED to "INTEGER NOT NULL DEFAULT 0") + sync)
        table(PROPERTIES, mapOf(Properties.PROPERTY_ID to "INTEGER PRIMARY KEY", Properties.TASK_ID to "INTEGER"))
        db.execSQL("CREATE TRIGGER list_gone AFTER DELETE ON $LISTS BEGIN " +
            "DELETE FROM $TASKS WHERE ${Tasks.LIST_ID}=OLD.${TaskLists._ID}; END")
        db.execSQL("CREATE TRIGGER task_gone AFTER DELETE ON $TASKS BEGIN " +
            "DELETE FROM $PROPERTIES WHERE ${Properties.TASK_ID}=OLD.${Tasks._ID}; END")
        return true
    }

    private fun table(name: String, definition: Map<String, String>) {
        db.execSQL("CREATE TABLE $name (${definition.entries.joinToString { "${it.key} ${it.value}" }})")
        columns[name] = definition.keys.toMutableSet()
    }

    private fun table(uri: Uri): String = uri.pathSegments[0].also { check(it in columns) { "Unknown table $it" } }

    private fun where(uri: Uri, selection: String?): String {
        val table = table(uri)
        val id = uri.pathSegments.getOrNull(1)?.toLong()
        val account = uri.getQueryParameter(TaskContract.ACCOUNT_NAME)
        return listOfNotNull(
            id?.let { "${if (table == PROPERTIES) Properties.PROPERTY_ID else Tasks._ID}=$it" },
            account?.takeIf { table == LISTS }?.let { "${TaskContract.ACCOUNT_NAME}=${DatabaseUtils.sqlEscapeString(it)}" },
            selection,
        ).joinToString(" AND ") { "($it)" }.ifEmpty { "1" }
    }

    private fun admit(table: String, values: ContentValues) {
        val known = columns.getValue(table)
        for (column in values.keySet()) if (known.add(column)) db.execSQL("ALTER TABLE $table ADD COLUMN $column")
    }

    override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor {
        val table = table(uri)
        val from = if (table == TASKS && uri.getQueryParameter(TaskContract.LOAD_PROPERTIES) == "1")
            "$TASKS LEFT JOIN $PROPERTIES ON ${Properties.TASK_ID}=$TASKS.${Tasks._ID}" else table
        return db.query(from, projection, where(uri, selection), selectionArgs, null, null, sortOrder)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri {
        val table = table(uri)
        admit(table, checkNotNull(values))
        return ContentUris.withAppendedId(uri, db.insertOrThrow(table, null, values))
    }

    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int {
        val table = table(uri)
        admit(table, checkNotNull(values))
        require(table != TASKS || !values.containsKey(Tasks._DELETED)) { "modification of _DELETE is not allowed" }
        return db.update(table, values, where(uri, selection), selectionArgs)
    }

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int {
        val table = table(uri)
        if (table == TASKS && uri.getQueryParameter(TaskContract.CALLER_IS_SYNCADAPTER) != "true")
            return db.update(table, ContentValues().apply { put(Tasks._DELETED, 1) }, where(uri, selection), selectionArgs)
        return db.delete(table, where(uri, selection), selectionArgs)
    }

    override fun getType(uri: Uri): String? = null
}
