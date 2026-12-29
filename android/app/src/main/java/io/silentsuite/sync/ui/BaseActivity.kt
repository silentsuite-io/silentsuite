package io.silentsuite.sync.ui

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import io.silentsuite.sync.R

open class BaseActivity : AppCompatActivity() {
    private var statusBarScrims: Map<Int, View> = emptyMap()
    private var navigationBarScrims: Map<Int, View> = emptyMap()
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyReadableSystemBars()
    }

    override fun onContentChanged() {
        super.onContentChanged()
        applyContentInsets()
    }

    override fun onPostCreate(savedInstanceState: Bundle?) {
        super.onPostCreate(savedInstanceState)
        // Fragment-only activities may never call setContentView(), so onContentChanged()
        // is not guaranteed to run after AppCompat installs android.R.id.content.
        applyContentInsets()
    }

    override fun onResume() {
        super.onResume()
        applyReadableSystemBars()
    }

    // A launcher root survives Back. Keep its drawer or web history callback enabled for the return.
    protected fun leaveDashboardOrHome() {
        if (!isTaskRoot || !moveTaskToBack(false)) finish()
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        if (item.itemId == android.R.id.home) {
            if (!supportFragmentManager.popBackStackImmediate()) {
                finish()
            }
            return true
        }
        return false
    }

    // The bundled page can override Android's night mode. Keep its choice across onResume.
    protected var webDarkTheme: Boolean? = null
        set(value) {
            if (field == value) return
            field = value
            applyReadableSystemBars()
        }

    protected var webSearchOpen = false
        set(value) {
            if (field == value) return
            field = value
            applyReadableSystemBars()
        }

    // Only pages that reserve their own scroll tail and floating controls can draw under navigation.
    protected var webHandlesBottomBar = false
        set(value) {
            if (field == value) return
            field = value
            applyReadableSystemBars()
            ViewCompat.requestApplyInsets(window.decorView)
        }

    protected open fun onWebBottomInset(pixels: Int) = Unit

    protected open val firstRunBackground: Boolean get() = false

    /** First-run screens and the pages beside the web app use the page's status icon contrast. */
    protected open val statusBarMatchesPage: Boolean get() = false

    /** Resolves colours for the bundled page, whose light or dark choice can differ from Android's. */
    internal fun pageColors(dark: Boolean): Context =
        createConfigurationContext(Configuration(resources.configuration).apply {
            uiMode = (uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or
                (if (dark) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO)
        })

    private fun applyReadableSystemBars() {
        val webDark = webDarkTheme
        // The bars take the page's exact colour: plain white beside the off-white page shows as a band.
        val background = ContextCompat.getColor(webDark?.let(::pageColors) ?: this, R.color.semantic_background)
        // Continue the search dialog's 60% black backdrop across the native margins.
        val pageColor = if (webSearchOpen) ColorUtils.compositeColors(Color.argb(153, 0, 0, 0), background)
            else background
        val useLightIcons = webDark == true || webSearchOpen
        val statusColor = if (webDark != null || statusBarMatchesPage) pageColor
            else ContextCompat.getColor(this, R.color.semantic_system_bar)
        val nightMode = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

        // Display cutouts and the space behind an opening keyboard show the window itself.
        if (firstRunBackground) {
            // One drawable behind the safe content, toolbar and both system bars. Keep the
            // normal inset handling for controls, cutouts, landscape and the keyboard.
            val palette = webDark?.let(::pageColors) ?: this
            val surface = ContextCompat.getColor(palette, R.color.semantic_surface)
            val accent = ContextCompat.getColor(palette, R.color.semantic_primary_container)
            val colors = intArrayOf(background, surface, ColorUtils.blendARGB(background, accent, 0.18f))
            window.setBackgroundDrawable(android.graphics.drawable.GradientDrawable(
                android.graphics.drawable.GradientDrawable.Orientation.TL_BR, colors))
            supportActionBar?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        } else if (webDark != null) window.setBackgroundDrawable(ColorDrawable(pageColor))
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        if (firstRunBackground) {
            val transparent = SystemBarStyle.dark(Color.TRANSPARENT)
            enableEdgeToEdge(transparent, transparent)
            window.setNavigationBarContrastEnforced(false)
        } else if (Build.VERSION.SDK_INT >= 35) {
            window.setNavigationBarContrastEnforced(false)
            installSystemBarScrims(statusColor, pageColor)
        } else if (webDark != null) {
            fun style(color: Int) = if (useLightIcons) SystemBarStyle.dark(color)
                else SystemBarStyle.light(color, color)
            enableEdgeToEdge(style(statusColor), style(if (webHandlesBottomBar) Color.TRANSPARENT else pageColor))
        }
        WindowCompat.getInsetsController(window, window.decorView).apply {
            if (webDark == null) {
                // Other native screens always use a navy status bar above the page.
                if (statusBarMatchesPage) isAppearanceLightStatusBars = !nightMode
                else isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = !nightMode
            } else {
                isAppearanceLightStatusBars = !useLightIcons
                isAppearanceLightNavigationBars = !useLightIcons
            }
        }
    }

    private fun installSystemBarScrims(statusColor: Int, navigationColor: Int) {
        val overlay = window.decorView as ViewGroup
        fun scrims(existing: Map<Int, View>, tagPrefix: String, color: Int): Map<Int, View> =
            SCRIM_EDGES.associate { (gravity, suffix) ->
                gravity to (existing[gravity] ?: View(this).also {
                    it.tag = "$tagPrefix-$suffix"
                    it.isClickable = false
                    it.isFocusable = false
                    it.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    overlay.addView(it, FrameLayout.LayoutParams(0, 0))
                }).apply { setBackgroundColor(color) }
            }
        statusBarScrims = scrims(statusBarScrims, STATUS_BAR_SCRIM_TAG, statusColor)
        navigationBarScrims = scrims(navigationBarScrims, NAVIGATION_BAR_SCRIM_TAG, navigationColor)
        if (webHandlesBottomBar) navigationBarScrims.getValue(Gravity.BOTTOM).setBackgroundColor(Color.TRANSPARENT)
        ViewCompat.setOnApplyWindowInsetsListener(overlay) { view, insets ->
            val status = insets.getInsets(WindowInsetsCompat.Type.statusBars())
            val navigation = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
            statusBarScrims.forEach { (gravity, scrim) ->
                scrim.layoutParams = scrimLayoutParams(status, gravity)
            }
            navigationBarScrims.forEach { (gravity, scrim) ->
                scrim.layoutParams = scrimLayoutParams(navigation, gravity)
            }
            // A listener replaces DecorView's normal onApplyWindowInsets call. Invoke it so
            // decor bookkeeping still runs and the resulting insets reach the content tree.
            ViewCompat.onApplyWindowInsets(view, insets)
        }
        ViewCompat.requestApplyInsets(overlay)
    }

    /**
     * Claim the system bars once, either as native padding or as a web scroll inset.
     * Descendants can therefore add IME padding without double-claiming the navigation bar.
     */
    private fun applyContentInsets() {
        val content = window.decorView.findViewById<ViewGroup>(android.R.id.content) ?: return
        content.clipToPadding = false
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val safeTypes = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            val safeDrawing = insets.getInsets(safeTypes)
            var bottom = safeDrawing.bottom
            if (webHandlesBottomBar) {
                // With the IME up, keep the normal native bar + residual keyboard padding.
                // Always consume the full safe area so WebView cannot apply it again.
                if (insets.getInsets(WindowInsetsCompat.Type.ime()).bottom == 0) {
                    bottom = insets.getInsets(safeTypes and WindowInsetsCompat.Type.navigationBars().inv()).bottom
                }
                onWebBottomInset(safeDrawing.bottom - bottom)
            }
            view.setPadding(safeDrawing.left, safeDrawing.top, safeDrawing.right, bottom)
            ViewCompat.onApplyWindowInsets(view, insets.inset(safeDrawing))
        }
        ViewCompat.requestApplyInsets(content)
    }

    private fun scrimLayoutParams(insets: Insets, gravity: Int): FrameLayout.LayoutParams =
        when (gravity) {
            Gravity.TOP -> FrameLayout.LayoutParams(-1, insets.top, gravity)
            Gravity.BOTTOM -> FrameLayout.LayoutParams(-1, insets.bottom, gravity)
            Gravity.LEFT -> FrameLayout.LayoutParams(insets.left, -1, gravity)
            Gravity.RIGHT -> FrameLayout.LayoutParams(insets.right, -1, gravity)
            else -> FrameLayout.LayoutParams(0, 0, Gravity.NO_GRAVITY)
        }

    companion object {
        const val STATUS_BAR_SCRIM_TAG = "color-parity-status-bar-scrim"
        const val NAVIGATION_BAR_SCRIM_TAG = "color-parity-navigation-bar-scrim"
        internal val SCRIM_EDGES = listOf(
            Gravity.TOP to "top",
            Gravity.BOTTOM to "bottom",
            Gravity.LEFT to "left",
            Gravity.RIGHT to "right",
        )
    }
}
