/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.app.Activity
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** A one-way appearance signal, independent of the authenticated settings and sign-in channels. */
internal object WebSystemBars {
    private const val BRIDGE = "silentSuiteSystemBars"

    fun listen(
        view: WebView,
        bundle: WebAppBundle,
        onInsets: (Boolean) -> Unit = {},
        onSearch: (Boolean) -> Unit = {},
        onTheme: (Boolean) -> Unit,
    ) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(view, BRIDGE, setOf(bundle.originUrl)) { sender, message, origin, mainFrame, _ ->
            if (sender === view && mainFrame && WebAppRequestPolicy.Origin.of(origin.toString()) == bundle.origin &&
                message.type == WebMessageCompat.TYPE_STRING) {
                when (message.data) {
                    "dark" -> onTheme(true)
                    "light" -> onTheme(false)
                    "insets:1" -> onInsets(true)
                    "insets:0" -> onInsets(false)
                    "search:1" -> onSearch(true)
                    "search:0" -> onSearch(false)
                }
            }
        }
    }

    fun setBottomInset(view: WebView, pixels: Int) {
        view.evaluateJavascript("""
            if (document.documentElement?.dataset.androidInsets === '1') {
                document.documentElement.style.setProperty('--android-bottom', ($pixels / window.devicePixelRatio) + 'px');
            }
        """.trimIndent(), null)
    }

    /**
     * Brings an open page up to Android's current theme, text size and language. The screen is kept for these
     * changes, because a reload would lose the text of an open form.
     */
    fun configurationChanged(activity: Activity, view: WebView) {
        // The view reads light or dark from the activity's theme, and only while it applies a changed setting.
        activity.theme.rebase()
        view.settings.apply {
            val size = defaultFixedFontSize
            defaultFixedFontSize = size + 1
            defaultFixedFontSize = size
            textZoom = (100 * activity.resources.configuration.fontScale).toInt()
        }
        // The same comment that names the language of a page as it loads (WebBundleResponses.languageMarker).
        val marker = WebBundleResponses.LANGUAGE_MARKER
        view.evaluateJavascript("""
            (() => {
                const marker = Array.from(document.childNodes).find(n => n.nodeType === 8 && n.data.startsWith('$marker'));
                if (!marker) return;
                marker.data = '$marker${WebBundleResponses.pageLanguage(activity)}';
                window.dispatchEvent(new Event('androidlanguagechange'));
            })();
        """.trimIndent(), null)
    }

    // next-themes resolves both explicit and system preferences on the root element.
    // onPageFinished can repeat for the same document, including fragment navigation.
    fun observeTheme(view: WebView) {
        view.evaluateJavascript("""
            (() => {
                const bars = window.$BRIDGE;
                if (!bars || bars.observing) return;
                const root = document.documentElement;
                const update = () => bars.postMessage(root.classList.contains('dark') ? 'dark' : 'light');
                new MutationObserver(update).observe(root, {attributeFilter: ['class']});
                const updateInsets = () => {
                    const enabled = root.dataset.androidInsets === '1';
                    if (!enabled) root.style.removeProperty('--android-bottom');
                    bars.postMessage(enabled ? 'insets:1' : 'insets:0');
                };
                new MutationObserver(updateInsets).observe(root, {attributeFilter: ['data-android-insets']});
                const updateSearch = () => bars.postMessage(root.dataset.androidSearch === '1' ? 'search:1' : 'search:0');
                new MutationObserver(updateSearch).observe(root, {attributeFilter: ['data-android-search']});
                bars.observing = true;
                updateSearch();
                updateInsets();
                update();
            })();
        """.trimIndent(), null)
    }
}
