/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

/** Pure decisions of Background refresh (Settings > Experimental, Android, off by default). */
internal object RefreshPolicy {
    /** Page cap and deadline handed to the document; the host's own timeout is a little longer. */
    const val MAX_PAGES = 40
    const val DEADLINE_MS = 60_000L
    const val HOST_TIMEOUT_MS = 90_000L

    enum class Start { RUN, SWITCH_OFF, WEB_ACTIVITY_ALIVE, ALREADY_RUNNING, NO_ACCOUNT, NOT_ELIGIBLE }

    /**
     * A web activity in any state (even paused) holds the session and the profile's storage, so a
     * refresh never starts beside one, nor beside the probe. One account row with the web home on,
     * at least one type "In SilentSuite".
     */
    fun start(switchOn: Boolean, webActivities: Int, running: Boolean, rows: Int, webTypes: Int): Start = when {
        !switchOn -> Start.SWITCH_OFF
        webActivities > 0 -> Start.WEB_ACTIVITY_ALIVE
        running -> Start.ALREADY_RUNNING
        rows != 1 -> Start.NO_ACCOUNT
        webTypes == 0 -> Start.NOT_ELIGIBLE
        else -> Start.RUN
    }

    /** What a job was scheduled with, or what the row's settings want now. */
    data class Schedule(val periodMs: Long, val wifiOnly: Boolean)

    /**
     * A delivered job runs only on the row's current schedule and network rules. The job keeps the
     * period and network type it was scheduled with, so one that no longer matches (another
     * interval, Wi-Fi only switched, manual sync or no single eligible row: [wanted] null) is
     * replaced or cancelled instead of running; a run the Wi-Fi rules refuse (also a saved network
     * name, which cannot be checked) is skipped, as the sync adapters skip theirs.
     */
    fun delivery(wanted: Schedule?, scheduled: Schedule, conditionsAllow: () -> Boolean): SyncProbePolicy.Delivery = when {
        wanted != scheduled -> SyncProbePolicy.Delivery.RESCHEDULE
        !conditionsAllow() -> SyncProbePolicy.Delivery.SKIP
        else -> SyncProbePolicy.Delivery.RUN
    }

    /**
     * A schedule is replaced only for calendar or tasks shown "In SilentSuite", with reminders on,
     * where the open app already stored a schedule for the current mode revision. The host never
     * creates the first one (and so never a reminder key).
     */
    fun remindersReplaceable(type: String, inSilentSuite: Boolean, remindersOn: Boolean, storedRevision: Long?, revision: Long?): Boolean =
        (type == "calendar" || type == "tasks") && inSilentSuite && remindersOn && revision != null && storedRevision == revision

    /** Codes the document may report; the host adds its own (see [HostCode]). */
    val PAGE_CODES = setOf(
        "ok", "partial", "not_eligible", "too_large", "membership_changed", "session_expired", "key_pin",
        "deadline", "inactive", "storage_full", "network", "failed", "aborted",
    )
    val TYPE_STATES = setOf("ok", "skipped", "not_eligible", "too_large", "membership_changed", "failed")

    enum class HostCode(val code: String) {
        UNAVAILABLE("unavailable"), NO_BUNDLE("no_bundle"), REFUSED("refused"), CANCELLED("cancelled"), TIMEOUT("host_timeout"),
        RENDERER_GONE("renderer_gone"),
    }

    data class TypeResult(val state: String, val pages: Int, val omitted: Int) {
        val valid get() = state in TYPE_STATES && pages in 0..MAX_PAGES && omitted in 0..1_000_000
    }

    data class Report(val code: String, val wallMs: Long, val types: Map<String, TypeResult>)

    val TYPES = listOf("calendar", "contacts", "tasks")

    /** A report is kept only in this exact shape; anything else is recorded as "failed". */
    fun valid(report: Report): Boolean =
        report.code in PAGE_CODES && report.wallMs in 0..DEADLINE_MS * 2 &&
            report.types.keys == TYPES.toSet() && report.types.values.all { it.valid }
}
