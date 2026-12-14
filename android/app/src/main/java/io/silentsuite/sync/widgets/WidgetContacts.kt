/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.accounts.AccountManager
import android.content.Context
import android.provider.ContactsContract.CommonDataKinds.Event
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.RawContacts
import io.silentsuite.sync.R
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import java.security.MessageDigest
import java.time.LocalDate

internal fun opaqueKey(vararg parts: String): String =
    MessageDigest.getInstance("SHA-256").digest(parts.joinToString { "${it.length}:$it" }.toByteArray())
        .joinToString("") { "%02x".format(it) }

internal object WidgetContacts {
    data class Person(val key: String, val name: String, val value: String)

    fun read(context: Context, options: WidgetOptions, phones: Boolean): List<Person> {
        val account = checkNotNull(options.account(context))
        val policy = SystemSyncPolicy(context)
        val state = policy.read(account, checkNotNull(WidgetOptions.generation(context, account)))
        check(state != null && state.readable && state.types.getValue(SystemSyncPolicy.Type.CONTACTS).manual)
        val parent = options.accountKey
        val manager = AccountManager.get(context)
        val people = mutableListOf<Person>()
        val mime = if (phones) Phone.CONTENT_ITEM_TYPE else Event.CONTENT_ITEM_TYPE
        for (book in LocalAddressBook.find(context, null, account)) {
            val child = book.androidAccount
            if (manager.getUserData(child, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY) != parent) continue
            val generation = manager.getUserData(child, LocalAddressBook.USER_DATA_CREATION_ID) ?: continue
            // Aggregated display names can belong to a linked contact in a different account.
            val names = mutableMapOf<Long, String>()
            val rows = mutableListOf<Pair<Long, Person>>()
            val query = "${RawContacts.ACCOUNT_TYPE}=? AND ${RawContacts.ACCOUNT_NAME}=? AND " +
                "${Data.IN_VISIBLE_GROUP}=1 AND ${Data.MIMETYPE} IN (?,?)"
            checkNotNull(context.contentResolver.query(Data.CONTENT_URI, arrayOf(Data.RAW_CONTACT_ID,
                Data._ID, Data.MIMETYPE, Data.DATA1, Data.DATA2), query,
                arrayOf(child.type, child.name, StructuredName.CONTENT_ITEM_TYPE, mime), null)).use { cursor ->
                while (cursor.moveToNext()) {
                    val raw = cursor.getLong(0)
                    val value = cursor.getString(3)?.takeIf(String::isNotBlank) ?: continue
                    if (cursor.getString(2) == StructuredName.CONTENT_ITEM_TYPE) names[raw] = value
                    else if (phones || cursor.getInt(4) == Event.TYPE_BIRTHDAY) {
                        val key = opaqueKey(generation, raw.toString(), cursor.getString(1), value)
                        rows += raw to Person(key, "", value)
                    }
                }
            }
            rows.forEach { (raw, person) -> names[raw]?.let { people += person.copy(name = it) } }
        }
        check(options.account(context) == account && policy.allowsIntegration(account, SystemSyncPolicy.Type.CONTACTS))
        return people.sortedBy { it.name }
    }

    fun rows(context: Context, options: WidgetOptions, phones: Boolean): List<SuiteRow> {
        val today = LocalDate.now()
        val people = read(context, options, phones)
        if (phones && !people.map { it.key }.containsAll(options.choices))
            return listOf(SuiteRow(context.getString(R.string.widget_choose)))
        return people.mapNotNull { person ->
            if (person.key !in options.choices && (phones || options.choices.isNotEmpty())) return@mapNotNull null
            val name = if (options.hidden) context.getString(R.string.widget_person) else person.name
            if (phones) return@mapNotNull SuiteRow(name, phone = person)
            val left = WidgetDates.birthday(person.value, today) ?: return@mapNotNull null
            val detail = when (left) {
                0L -> context.getString(R.string.widget_month_today)
                1L -> context.getString(R.string.widget_tomorrow)
                else -> context.getString(R.string.widget_days_left, left)
            }
            SuiteRow(name, detail, order = left)
        }.sortedBy { it.order }
    }
}
