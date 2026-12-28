/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.annotation.SuppressLint
import android.os.Bundle
import android.text.util.Linkify
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.appcompat.widget.Toolbar
import androidx.fragment.app.Fragment
import androidx.fragment.app.FragmentManager
import androidx.fragment.app.FragmentPagerAdapter
import androidx.lifecycle.lifecycleScope
import androidx.viewpager.widget.ViewPager
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.LicenseCatalog.ComponentInfo
import io.silentsuite.sync.ui.LicenseCatalog.visibleComponents
import io.silentsuite.sync.ui.report.ReportProblemActivity
import com.google.android.material.tabs.TabLayout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.util.logging.Level

class AboutActivity : BaseActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_about)

        setSupportActionBar(findViewById<View>(R.id.toolbar) as Toolbar)
        supportActionBar!!.setDisplayHomeAsUpEnabled(true)

        val viewPager = findViewById<View>(R.id.viewpager) as ViewPager
        viewPager.adapter = TabsAdapter(supportFragmentManager, visibleComponents(assets))

        val tabLayout = findViewById<View>(R.id.tabs) as TabLayout
        tabLayout.setupWithViewPager(viewPager)
    }

    private class TabsAdapter(fm: FragmentManager, private val components: Array<ComponentInfo>) :
        FragmentPagerAdapter(fm, BEHAVIOR_RESUME_ONLY_CURRENT_FRAGMENT) {

        override fun getCount(): Int {
            return components.size
        }

        override fun getPageTitle(position: Int): CharSequence? {
            return components[position].title
        }

        override fun getItem(position: Int): Fragment {
            return ComponentFragment.instantiate(position)
        }
    }

    class ComponentFragment : Fragment() {

        @SuppressLint("SetTextI18n")
        override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View? {
            val position = requireArguments().getInt(KEY_POSITION)
            val info = visibleComponents(requireContext().assets)[position]

            val v = inflater.inflate(R.layout.about_component, container, false)

            // Help first on the SilentSuite page; component licences stay below and in the other tabs.
            if (position == 0) {
                v.findViewById<View>(R.id.help_actions).visibility = View.VISIBLE
                v.findViewById<View>(R.id.help_user_guide).setOnClickListener {
                    WebViewActivity.openUrl(requireContext(), Constants.androidAppsDocsUri)
                }
                v.findViewById<View>(R.id.help_report_problem).setOnClickListener {
                    startActivity(ReportProblemActivity.newIntent(requireContext()))
                }
            }

            var tv = v.findViewById<View>(R.id.title) as TextView
            tv.text = info.title + if (info.version != null) " " + info.version else ""

            tv = v.findViewById<View>(R.id.website) as TextView
            tv.autoLinkMask = Linkify.WEB_URLS
            tv.text = info.website

            tv = v.findViewById<View>(R.id.copyright) as TextView
            tv.text = "© " + info.copyright

            tv = v.findViewById<View>(R.id.license_info) as TextView
            tv.setText(info.licenseInfo)

            return v
        }

        override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
            super.onViewCreated(view, savedInstanceState)
            val info = visibleComponents(requireContext().assets)[requireArguments().getInt(KEY_POSITION)]
            loadLicense(view, info.licenseTextFile)
        }

        private fun loadLicense(v: View, fileName: String) {
            val assets = requireContext().applicationContext.resources.assets
            viewLifecycleOwner.lifecycleScope.launch {
                val license: CharSequence? = withContext(Dispatchers.IO) {
                    Logger.log.fine("Loading license file $fileName")
                    try {
                        LicenseCatalog.read(assets, fileName)
                    } catch (e: IOException) {
                        Logger.log.log(Level.SEVERE, "Couldn't read license file", e)
                        null
                    }
                }
                if (license != null) {
                    val tv = v.findViewById<View>(R.id.license_text) as TextView?
                    if (tv != null) {
                        tv.autoLinkMask = Linkify.EMAIL_ADDRESSES or Linkify.WEB_URLS
                        tv.text = license
                    }
                }
            }
        }

        companion object {
            private val KEY_POSITION = "position"

            fun instantiate(position: Int): ComponentFragment {
                val frag = ComponentFragment()
                val args = Bundle(1)
                args.putInt(KEY_POSITION, position)
                frag.arguments = args
                return frag
            }
        }
    }
}
