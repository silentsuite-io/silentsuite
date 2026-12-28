package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.content.Context
import android.os.Bundle
import android.provider.CalendarContract
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.BaseExpandableListAdapter
import android.widget.ExpandableListView
import android.widget.ImageView
import android.widget.TextView
import androidx.fragment.app.ListFragment
import androidx.fragment.app.commit
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import io.silentsuite.sync.R
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import at.bitfire.ical4android.AndroidCalendar
import io.silentsuite.sync.App
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.webapp.WebTransfers
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext


class LocalCalendarImportFragment : ListFragment() {
    private lateinit var account: Account
    private lateinit var uid: String
    private var importInProgress = false
    // Instrumentation can hold the worker between writes while recreating the activity.
    internal var afterRowForTest: ((Int) -> Unit)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val identity = CollectionLifecycleIdentity.from(arguments)
        if (identity?.collectionUid == null || !identity.validate(requireContext()) ||
            identity.collectionType !in setOf(Constants.ETEBASE_TYPE_CALENDAR, Constants.ETEBASE_TYPE_TASKS)) {
            requireActivity().finish()
            return
        }
        account = identity.account
        uid = identity.collectionUid
        retainInstance = true
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View? {
        return inflater.inflate(R.layout.fragment_local_calendar_import, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        if (!::account.isInitialized) return
        // ImportActivity asks before opening this picker; access can still be gone after a restart.
        if (!DeviceImportAccess.granted(requireContext(), DeviceImport.permissionsFor(Constants.ETEBASE_TYPE_CALENDAR))) {
            DeviceImportAccess.refuse(this, R.string.import_device_access_missing)
            return
        }
        showSourcesIfDestinationWritable()
    }

    /** Lists the other accounts' calendars only for an existing, writable destination on this phone. */
    private fun showSourcesIfDestinationWritable() {
        val destination = try {
            val provider = requireContext().contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI)
                ?: return DeviceImportAccess.refuse(this, R.string.import_device_destination_missing)
            try {
                DeviceImporter.destinationCalendar(account, provider, uid)
            } finally {
                provider.release()
            }
        } catch (e: SecurityException) {
            DeviceImportAccess.refuse(this, R.string.import_device_access_missing)
            return
        }
        DeviceImportAccess.destinationProblem(destination)?.let { problem ->
            DeviceImportAccess.refuse(this, problem)
            return
        }
        importAccount()
    }

    protected fun importAccount() {
        val calendarAccountList = try {
            CalendarAccount.loadAll(requireContext().contentResolver, setOf(App.accountType, App.addressBookAccountType))
        } catch (e: SecurityException) {
            Logger.log.warning("Calendar access missing for device import")
            emptyList()
        }

        val listCalendar = listView as ExpandableListView

        val adapter = ExpandableListAdapter(requireContext(), calendarAccountList)
        listCalendar.setAdapter(adapter)

        listCalendar.setOnChildClickListener { aExpandableListView, aView, groupPosition, childPosition, aL ->
            importEvents(calendarAccountList[groupPosition].getCalendars()[childPosition])
            false
        }
    }


    private inner class ExpandableListAdapter(private val context: Context, private val calendarAccounts: List<CalendarAccount>) : BaseExpandableListAdapter() {
        private val accountResolver: AccountResolver

        init {
            this.accountResolver = AccountResolver(context)
        }

        private inner class ChildViewHolder {
            internal var textView: TextView? = null
        }

        private inner class GroupViewHolder {
            internal var titleTextView: TextView? = null
            internal var descriptionTextView: TextView? = null
            internal var iconImageView: ImageView? = null
        }

        override fun getChild(groupPosition: Int, childPosititon: Int): Any {
            val calendar = calendarAccounts[groupPosition].getCalendars()[childPosititon]
            return calendar.displayName ?: calendar.name ?: ""
        }

        override fun getChildId(groupPosition: Int, childPosition: Int): Long {
            return childPosition.toLong()
        }

        override fun getChildView(groupPosition: Int, childPosition: Int,
                                  isLastChild: Boolean, convertView: View?, parent: ViewGroup): View {
            var convertView = convertView

            val childText = getChild(groupPosition, childPosition) as String
            val viewHolder: ChildViewHolder
            if (convertView == null) {
                val inflater = context
                        .getSystemService(Context.LAYOUT_INFLATER_SERVICE) as LayoutInflater
                convertView = inflater.inflate(R.layout.import_calendars_list_item, null)
            }

            if (convertView!!.tag != null) {
                viewHolder = convertView.tag as ChildViewHolder
            } else {
                viewHolder = ChildViewHolder()
                viewHolder.textView = convertView
                        .findViewById<View>(R.id.listItemText) as TextView
                convertView.tag = viewHolder
            }
            viewHolder.textView!!.text = childText
            return convertView
        }

        override fun getChildrenCount(groupPosition: Int): Int {
            return calendarAccounts[groupPosition].getCalendars()
                    .size
        }

        override fun getGroup(groupPosition: Int): Any {
            return calendarAccounts[groupPosition]
        }

        override fun getGroupCount(): Int {
            return calendarAccounts.size
        }

        override fun getGroupId(groupPosition: Int): Long {
            return groupPosition.toLong()
        }

        override fun getGroupView(groupPosition: Int, isExpanded: Boolean,
                                  convertView: View?, parent: ViewGroup): View {
            var convertView = convertView
            val calendarAccount = getGroup(groupPosition) as CalendarAccount
            val viewHolder: GroupViewHolder
            if (convertView == null) {
                val inflater = context
                        .getSystemService(Context.LAYOUT_INFLATER_SERVICE) as LayoutInflater
                convertView = inflater.inflate(R.layout.import_content_list_header, null)
            }
            if (convertView!!.tag != null) {
                viewHolder = convertView.tag as GroupViewHolder
            } else {
                viewHolder = GroupViewHolder()
                viewHolder.titleTextView = convertView
                        .findViewById<View>(R.id.title) as TextView
                viewHolder.descriptionTextView = convertView
                        .findViewById<View>(R.id.description) as TextView
                viewHolder.iconImageView = convertView.findViewById<View>(R.id.icon) as ImageView
                convertView.tag = viewHolder
            }

            viewHolder.titleTextView!!.text = calendarAccount.accountName
            val accountInfo = accountResolver.resolve(calendarAccount.accountType)
            viewHolder.descriptionTextView!!.text = accountInfo.name
            viewHolder.iconImageView!!.setImageDrawable(accountInfo.icon)

            return convertView
        }

        override fun hasStableIds(): Boolean {
            return false
        }

        override fun isChildSelectable(groupPosition: Int, childPosition: Int): Boolean {
            return true
        }
    }

    private fun importEvents(fromCalendar: LocalCalendar) {
        val identity = CollectionLifecycleIdentity.from(arguments)
        if (identity == null || !identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (importInProgress) return
        importInProgress = true
        val progress = DeviceImportProgress(this)
        val applicationContext = requireContext().applicationContext
        val profile = requireActivity().intent.getStringExtra(WebTransfers.EXTRA_PROFILE)

        lifecycleScope.launch {
            val result = try {
                withContext(Dispatchers.IO) {
                    val written = ResultFragment.ImportResult()
                    try {
                        doImportEvents(fromCalendar, progress, written, identity, applicationContext, profile)
                    } finally {
                        // Closing the activity can cancel the next row after earlier rows were saved.
                        if (written.changed && identity.validate(applicationContext))
                            ResultFragment.syncAfterImport(applicationContext, identity.account, written)
                    }
                }
            } catch (_: ImportCancelled) {
                return@launch
            } finally {
                progress.close()
                importInProgress = false
            }
            lifecycle.withResumed {
                if (activity?.isFinishing == false) onImportResult(result)
            }
        }
    }

    private suspend fun doImportEvents(
        fromCalendar: LocalCalendar,
        progress: DeviceImportProgress,
        written: ResultFragment.ImportResult,
        identity: CollectionLifecycleIdentity,
        applicationContext: Context,
        profile: String?,
    ): ResultFragment.ImportResult {
        try {
            val current = WebTransfers.importGuard(applicationContext, identity, profile)
            if (!current()) return staleImportResult()
            val provider = applicationContext.contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI)
                ?: throw Exception("Could not acquire calendar provider")
            try {
                val localCalendar = when (val destination = DeviceImporter.destinationCalendar(account, provider, uid)) {
                    is DeviceImporter.Destination.Ready -> destination.collection
                    else -> return ResultFragment.ImportResult().apply {
                        e = Exception("Destination is missing or read-only")
                        refused = true
                        failureMessage = DeviceImportAccess.destinationProblem(destination)?.let { applicationContext.getString(it) }
                    }
                }
                // Read the source again through this client; the picker's client is already released.
                val source = AndroidCalendar.findByID(fromCalendar.account, provider, LocalCalendar.Factory, fromCalendar.id)
                return DeviceImporter.copyCalendar(GuideEvent.installation(applicationContext), source, localCalendar,
                    stillCurrent = current,
                    choose = {
                        val choice = chooseDuplicates()
                        val checked = DeviceImporter.destinationCalendar(account, provider, uid)
                        if (checked !is DeviceImporter.Destination.Ready || checked.collection.id != localCalendar.id)
                            throw DeviceImporter.StaleRoute()
                        choice
                    },
                    result = written,
                    progress = { done, total ->
                        progress.update(done, total)
                        afterRowForTest?.invoke(done)
                    })
            } finally {
                provider.release()
            }
        } catch (e: ImportCancelled) {
            throw e
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: DeviceImporter.StaleRoute) {
            return staleImportResult()
        } catch (e: SecurityException) {
            return ResultFragment.ImportResult().apply {
                this.e = e
                failureMessage = applicationContext.getString(R.string.import_device_access_removed)
            }
        } catch (e: Exception) {
            Logger.log.warning("Device calendar import failed: ${e.javaClass.name}")
            return ResultFragment.ImportResult().apply { this.e = e }
        }
    }

    private fun staleImportResult() = ResultFragment.ImportResult().apply {
        e = Exception("The account route is no longer valid.")
    }

    fun onImportResult(importResult: ResultFragment.ImportResult) {
        val fragment = ResultFragment.newInstance(importResult)
        parentFragmentManager.commit(true) {
            add(fragment, "importResult")
        }
    }

    companion object {

        fun newInstance(identity: CollectionLifecycleIdentity) =
            LocalCalendarImportFragment().apply {
                requireNotNull(identity.collectionUid)
                arguments = identity.toBundle()
            }

    }
}
