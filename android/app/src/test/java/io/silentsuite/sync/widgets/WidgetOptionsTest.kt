/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.content.ContextWrapper
import android.content.SharedPreferences
import android.content.res.Configuration
import android.content.res.Resources
import io.silentsuite.sync.widget.month.MonthWidgetProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.lang.reflect.Proxy
import java.time.LocalDate

class WidgetOptionsTest {
    private val files = mutableMapOf<String, MutableMap<String, Any?>>()
    private val context = object : ContextWrapper(null) {
        @Suppress("DEPRECATION")
        private val stub = object : Resources(null, null, null) {
            override fun getConfiguration() = Configuration()
        }
        override fun getResources(): Resources = stub
        override fun getSharedPreferences(name: String, mode: Int) = preferences(files.getOrPut(name) { mutableMapOf() })
    }

    private fun preferences(values: MutableMap<String, Any?>): SharedPreferences = proxy { _, method, args ->
        if (method == "edit") proxy<SharedPreferences.Editor> { editor, call, change ->
            when (call) {
                "apply" -> null
                "clear" -> editor.also { values.clear() }
                else -> editor.also { values[change[0] as String] = change[1] }
            }
        } else values.getOrDefault(args[0] as String, args[1])
    }

    private inline fun <reified T> proxy(crossinline answer: (Any, String, Array<out Any?>) -> Any?): T =
        Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { self, method, args ->
            answer(self, method.name, args ?: emptyArray<Any?>())
        } as T

    @Test fun `every widget keeps its settings when a restore gives it a new ID`() {
        for (provider in listOf(AgendaWidgetProvider(), MonthWidgetProvider(), TasksWidget())) {
            files.clear()
            val first = WidgetOptions(accountKey = "account", calendars = setOf("home"), days = 3)
            val second = WidgetOptions(accountKey = "account", calendars = setOf("work"), choices = setOf("list"), hidden = true)
            first.save(context, 1)
            second.save(context, 2)
            // The new ID of the first placement is the old ID of the second.
            provider.onRestored(context, intArrayOf(1, 2, 3), intArrayOf(2, 4, 5))
            assertEquals(first, WidgetOptions.load(context, 2).copy(token = ""))
            assertEquals(second, WidgetOptions.load(context, 4).copy(token = ""))
            assertTrue(WidgetOptions.load(context, 2).token.isNotEmpty())
            assertEquals("", WidgetOptions.load(context, 1).token)
            assertEquals("a placement without saved settings keeps the defaults", "", WidgetOptions.load(context, 5).token)
        }
    }

    private val today = LocalDate.of(2026, 12, 24)

    @Test fun `event rows open from Agenda and from the selected day below Month`() {
        val selected = today.plusDays(40)
        val below = WidgetOptions(days = 3, beneath = true)
        assertEquals(today to 3, below.eventWindow(WidgetKind.AGENDA, null, today))
        assertEquals(selected to 1, below.eventWindow(WidgetKind.MONTH, selected, today))
        assertNull(below.eventWindow(WidgetKind.MONTH, null, today))
        assertNull(below.copy(beneath = false).eventWindow(WidgetKind.MONTH, selected, today))
        assertNull(below.eventWindow(WidgetKind.TODAY, selected, today))
        assertNull(below.eventWindow(null, selected, today))
    }

    @Test fun `the agenda below Month gives its rows a click template`() {
        assertTrue(File("src/main/java/io/silentsuite/sync/widget/month/MonthWidgetProvider.kt").readText()
            .contains("setPendingIntentTemplate(R.id.widget_month_agenda,"))
    }

    @Test fun `widget settings left with Home stay out of the app's own task, one page at a time`() {
        val activity = Regex("""<activity android:name="\.widgets\.WidgetOptionsActivity"[^>]*>""")
            .find(File("src/main/AndroidManifest.xml").readText())!!.value
        assertTrue(activity.contains("android:taskAffinity=\"\""))
        assertTrue(File("src/main/java/io/silentsuite/sync/widgets/WidgetOptions.kt").readText()
            .contains("Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK"))
    }

    @Test fun `the settings button is 48dp in every widget and fits its header`() {
        val settings = Regex("""<TextView[^>]*@\+id/widget_settings"[^>]*>""")
        for (name in listOf("widget_agenda", "widget_month", "widget_suite")) {
            val layout = File("src/main/res/layout/$name.xml").readText()
            val button = settings.findAll(layout).single().value
            assertTrue(name, button.contains("layout_width=\"48dp\"") && button.contains("layout_height=\"48dp\""))
            assertTrue(name, !layout.contains("android:layout_width=\"match_parent\" android:layout_height=\"40dp\""))
        }
    }
}
