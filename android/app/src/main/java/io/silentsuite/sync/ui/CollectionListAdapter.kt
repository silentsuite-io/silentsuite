/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.content.Context
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.TextView
import androidx.core.view.ViewCompat
import io.silentsuite.sync.R
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalCalendar

/** Shared collection rows. The host checks the current account generation before opening a collection. */
internal class CollectionListAdapter(context: Context) :
    ArrayAdapter<CollectionListItemInfo>(context, R.layout.account_collection_item) {

    override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
        val row = convertView ?: LayoutInflater.from(context).inflate(R.layout.account_collection_item, parent, false)
        val info = requireNotNull(getItem(position))
        val title = info.displayName.ifEmpty { info.uid }
        row.findViewById<TextView>(R.id.title).text = title
        row.findViewById<TextView>(R.id.description).apply {
            text = info.description
            visibility = if (info.description.isEmpty()) View.GONE else View.VISIBLE
        }
        row.findViewById<View>(R.id.color).apply {
            visibility = if (info.enumType == CollectionInfo.Type.ADDRESS_BOOK) View.GONE else View.VISIBLE
            if (visibility == View.VISIBLE) setBackgroundColor(info.color ?: LocalCalendar.defaultColor)
        }
        row.findViewById<View>(R.id.read_only).visibility = if (info.isReadOnly) View.VISIBLE else View.GONE
        row.findViewById<View>(R.id.shared).visibility = if (info.isAdmin) View.GONE else View.VISIBLE

        val spoken = mutableListOf(title)
        if (info.description.isNotBlank()) spoken += info.description
        if (info.isReadOnly) spoken += context.getString(R.string.account_collection_read_only_indicator)
        if (!info.isAdmin) spoken += context.getString(R.string.account_collection_shared_indicator)
        row.contentDescription = spoken.joinToString(". ")
        ViewCompat.setImportantForAccessibility(row, ViewCompat.IMPORTANT_FOR_ACCESSIBILITY_YES)
        listOf(R.id.title, R.id.description, R.id.shared, R.id.read_only, R.id.color).forEach { child ->
            ViewCompat.setImportantForAccessibility(row.findViewById(child), ViewCompat.IMPORTANT_FOR_ACCESSIBILITY_NO)
        }
        return row
    }
}
