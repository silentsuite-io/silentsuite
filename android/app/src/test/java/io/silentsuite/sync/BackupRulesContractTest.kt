package io.silentsuite.sync

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.w3c.dom.Element

class BackupRulesContractTest {
    @Test
    fun appDataStaysOutOfBackupsAndDeviceTransfers() {
        val parser = DocumentBuilderFactory.newInstance().newDocumentBuilder()
        val manifest = parser.parse(File("src/main/AndroidManifest.xml"))
        val app = manifest.getElementsByTagName("application").item(0) as Element
        assertEquals("false", app.getAttribute("android:allowBackup"))
        assertEquals("false", app.getAttribute("android:fullBackupContent"))
        assertFalse(app.hasAttribute("android:backupAgent"))
        assertEquals("@xml/data_extraction_rules", app.getAttribute("android:dataExtractionRules"))

        val rules = parser.parse(File("src/main/res/xml/data_extraction_rules.xml")).documentElement
        assertEquals("data-extraction-rules", rules.tagName)
        val modes = rules.children()
        assertEquals(listOf("cloud-backup", "device-transfer"), modes.map { it.tagName }.sorted())
        val domains = setOf(
            "root", "file", "database", "sharedpref", "external",
            "device_root", "device_file", "device_database", "device_sharedpref"
        )
        for (mode in modes) {
            val excluded = mode.children().map {
                assertEquals("exclude", it.tagName)
                assertEquals(".", it.getAttribute("path"))
                it.getAttribute("domain")
            }
            assertEquals(mode.tagName, domains, excluded.toSet())
        }
    }

    private fun Element.children() =
        (0 until childNodes.length).mapNotNull { childNodes.item(it) as? Element }
}
