/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.content.res.AssetManager
import android.text.Html
import ezvcard.Ezvcard
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import java.io.IOException

/** Both Help and the standalone viewer use the same APK-specific credits. */
internal object LicenseCatalog {
    class ComponentInfo(
        val title: String,
        val version: String?,
        val website: String,
        val copyright: String,
        val licenseInfo: Int,
        val licenseTextFile: String,
    )

    fun read(assets: AssetManager, fileName: String): CharSequence {
        val raw = assets.open(fileName).bufferedReader().use { it.readText() }
        return if (fileName.endsWith(".html")) Html.fromHtml(raw) else raw
    }

    fun visibleComponents(assets: AssetManager): Array<ComponentInfo> = try {
        if (assets.list("webapp")?.contains("manifest.json") == true) components + webComponents else components
    } catch (_: IOException) {
        components
    }

    private val webComponents = arrayOf(
        ComponentInfo("SilentSuite web app (AGPL-3.0)", null, "https://github.com/silentsuite-io/silentsuite/tree/main/apps/web",
            "SilentSuite", R.string.about_license_info_no_warranty, "webapp/LICENSE-AGPL-3.0.txt"),
        ComponentInfo("Inter (OFL-1.1)", null, "https://github.com/rsms/inter",
            "The Inter Project Authors", R.string.about_license_info_no_warranty, "webapp/OFL.txt"),
        ComponentInfo("Third-party notices", null, "https://github.com/silentsuite-io/silentsuite/tree/main/apps/web",
            "Respective authors", R.string.about_license_info_no_warranty, "webapp/THIRD-PARTY-NOTICES.txt"),
    )

    private val components = arrayOf(ComponentInfo(
            App.appName, BuildConfig.VERSION_NAME, Constants.webUri.toString(),
            "SilentSuite",
            R.string.about_license_info_no_warranty, "gpl-3.0-standalone.html"
    ), ComponentInfo(
            "AmbilWarna", null, "https://github.com/yukuku/ambilwarna",
            "Yuku", R.string.about_license_info_no_warranty, "apache2.html"
    ), ComponentInfo(
            "AndroidX WebKit", "1.11.0", "https://developer.android.com/jetpack/androidx/releases/webkit",
            "The Android Open Source Project", R.string.about_license_info_no_warranty, "apache2.html"
    ), ComponentInfo(
            "Apache Commons", null, "https://commons.apache.org/",
            "Apache Software Foundation", R.string.about_license_info_no_warranty, "apache2.html"
    ), ComponentInfo(
            "commonmark-java", null, "https://github.com/commonmark/commonmark-java",
            "Atlassian Pty Ltd, Robin Stocker", R.string.about_license_info_no_warranty, "commonmark-java-LICENSE.txt"
    ), ComponentInfo(
            "dnsjava", null, "https://dnsjava.org/",
            "Brian Wellington", R.string.about_license_info_no_warranty, "bsd.html"
    ), ComponentInfo(
            "ez-vcard", Ezvcard.VERSION, "https://github.com/mangstadt/ez-vcard",
            "Michael Angstadt", R.string.about_license_info_no_warranty, "bsd.html"
    ), ComponentInfo(
            "ical4j", "2.x", "https://ical4j.github.io/",
            "Ben Fortuna", R.string.about_license_info_no_warranty, "bsd-3clause.html"
    ), ComponentInfo(
            "OkHttp", null, "https://square.github.io/okhttp/",
            "Square, Inc.", R.string.about_license_info_no_warranty, "apache2.html"
    ), ComponentInfo(
            "Tink", null, "https://github.com/tink-crypto/tink-java",
            "Google LLC", R.string.about_license_info_no_warranty, "apache2.html"
    ), ComponentInfo(
            "UnifiedPush Android connector", null, "https://codeberg.org/UnifiedPush/android-connector",
            "UnifiedPush", R.string.about_license_info_no_warranty, "apache2.html"
    ), ComponentInfo(
            "Project Lombok", null, "https://projectlombok.org/",
            "The Project Lombok Authors", R.string.about_license_info_no_warranty, "mit.html"
    ))
}
