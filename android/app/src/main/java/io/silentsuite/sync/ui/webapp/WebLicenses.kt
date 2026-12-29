/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.content.Context
import io.silentsuite.sync.ui.LicenseCatalog
import org.json.JSONArray
import org.json.JSONObject

/** Public APK notices only. The page never supplies a filename or receives executable markup. */
internal class WebLicenses(private val context: Context) {
    private val components by lazy { LicenseCatalog.visibleComponents(context.assets) }
    private var current: Pair<Int, String>? = null

    fun credits(): JSONObject = JSONObject()
        .put("warranty", context.getString(components.first().licenseInfo))
        .put("components", JSONArray().apply {
            for (item in components) put(JSONObject()
                .put("title", listOfNotNull(item.title, item.version).joinToString(" "))
                .put("website", item.website)
                .put("copyright", item.copyright))
        })

    // Read on IO. Keep just the active notice between requests, including the generated JS notices.
    @Synchronized
    fun page(index: Int, offset: Int): JSONObject {
        val item = components[index]
        val text = current?.takeIf { it.first == index }?.second ?: run {
            val terms = LicenseCatalog.read(context.assets, item.licenseTextFile).toString()
            if (index == 0) LicenseCatalog.read(context.assets, "NOTICE.txt").toString() + "\n\n" + terms else terms
        }
        require(offset in text.indices && !text[offset].isLowSurrogate())
        var end = offset + minOf(6000, text.length - offset)
        // Leave room for the reply envelope after JSON escaping and UTF-8 encoding.
        while (true) {
            if (end < text.length && text[end].isLowSurrogate()) end--
            val part = text.substring(offset, end)
            if (JSONObject.quote(part).toByteArray().size <= 7800) {
                val more = end < text.length
                current = if (more) index to text else null
                return JSONObject().put("text", part).put("more", more)
            }
            end = offset + (end - offset) / 2
        }
    }
}
