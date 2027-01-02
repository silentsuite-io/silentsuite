/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.content.Context
import android.os.Build
import android.util.JsonReader
import android.util.JsonToken
import io.silentsuite.sync.ui.settings.ProxySettingsValidation
import org.json.JSONObject
import java.io.StringReader

/** Version 1 of apps/web/app/lib/android-settings-channel.ts. */
internal object WebSettingsProtocol {
    const val BRIDGE = "silentSuiteAndroidSettings"
    // Eleven opaque RGB triplets, light to dark. Shared by the first document and readPresentation.
    fun phonePalette(context: Context): String? {
        if (Build.VERSION.SDK_INT < 31) return null
        return runCatching {
            intArrayOf(
                android.R.color.system_accent1_10, android.R.color.system_accent1_50,
                android.R.color.system_accent1_100, android.R.color.system_accent1_200,
                android.R.color.system_accent1_300, android.R.color.system_accent1_400,
                android.R.color.system_accent1_500, android.R.color.system_accent1_600,
                android.R.color.system_accent1_700, android.R.color.system_accent1_800,
                android.R.color.system_accent1_900
            ).joinToString("") { (context.getColor(it) and 0xffffff).toString(16).padStart(6, '0') }
        }.getOrNull()
    }

    private const val VERSION = 1
    private const val REQUEST_BYTES = 4096
    private const val REPORT_BYTES = 32 * 1024
    private const val REPLY_BYTES = 8192
    private val idPattern = Regex(
        "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}" +
            "|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff"
    )
    // Android's JsonReader also accepts some non-JSON tokens in strict mode. Restrict its
    // inputs to JSON punctuation, strings, booleans and whole numbers used by this protocol.
    private val wireToken = Regex("""[ \t\r\n]+|[{}:,]|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*+"|true|false|-?(?:0(?![0-9])|[1-9][0-9]*)""")
    val transferUid = Regex("[A-Za-z0-9_-]{1,128}")
    val intervals = setOf(-1L, 900L, 1800L, 3600L, 7200L, 14400L, 86400L)

    enum class Error(val wire: String) {
        INVALID("invalid"), UNAVAILABLE("unavailable"), STALE("stale"), CANCELLED("cancelled"), FAILED("failed"),
        BLOCKED("blocked"), WEB_NOTES("webNotes"), CONTACTS_SYNC_PAUSED("contactsSyncPaused"), CONTACTS_SYNC_ENABLING("contactsSyncEnabling")
    }

    private enum class Shape { WATCH, PROFILE, SAVE_DRAFT, READ_DRAFT, PREVIEW, REPORT, DEBUG, EMPTY, PRESENTATION, ENABLED, NETWORK, MODE, TYPE, INTERVAL, THEME, LANGUAGE, PROXY, START, ENTRY, COMMIT, STATUS, SYSTEM_PAGE, PAGE, LICENSE, IMPORT, EXPORT, DEVICE_REVIEW, GUIDE_STATUS, GUIDE_PAGE, GUIDE_START, GUIDE_DECIDE, SETUP, LINKED_PAGE, LINKED_CHOICE, ENTRY_ITEM, COUNT, HAPTIC }

    @Suppress("EnumEntryName") // Exact operation names are part of the wire contract.
    enum class Operation(private val shape: Shape = Shape.EMPTY) {
        readReminders(Shape.STATUS), setReminders(Shape.ENABLED), openExactAlarms, revokeReminders,
        beginReminders(Shape.START), stageReminder(Shape.ENTRY), commitReminders(Shape.COMMIT),
        resetSyncModes, enableMasterSync, installTasksOrg, installOpenTasks, hideTaskReminder, openBatterySettings,
        readGuideStatus(Shape.GUIDE_STATUS), reviewGuide(Shape.GUIDE_PAGE),
        startGuide(Shape.GUIDE_START), decideGuide(Shape.GUIDE_DECIDE),
        readTransfers(Shape.PAGE), importCollection(Shape.IMPORT), exportData(Shape.EXPORT),
        readPresentation(Shape.PRESENTATION), takeDestination, readNavigation, readDeviceSettings, readHapticFeedback, performHaptic(Shape.HAPTIC), readAccountSettings, readBirthdaysState,
        openSignInAgain,
        readFirstCalendarEvent(Shape.WATCH), readSystemSync(Shape.SYSTEM_PAGE), syncSystemType(Shape.TYPE), openSystemApp(Shape.TYPE),
        refreshAfterInvitation, syncAll, openAccountPicker, addAccount, openSubscription,
        reviewWebAppData(Shape.PAGE), confirmWebDataDeletion(Shape.PROFILE), syncNativeNotesForHandoff,
        setNotesEnabled(Shape.ENABLED), setNotesAutomaticNetwork(Shape.NETWORK), setNotesSyncNowNetwork(Shape.NETWORK),
        setConnectedCalendarsEnabled(Shape.ENABLED), setBirthdaysEnabled(Shape.ENABLED), setWidgetsEnabled(Shape.ENABLED), setSystemSync(Shape.MODE),
        openIntegrationPermissions(Shape.TYPE), setSyncInterval(Shape.INTERVAL), setSyncWifiOnly(Shape.ENABLED),
        setBackgroundRefresh(Shape.ENABLED), setNewSync(Shape.ENABLED),
        clearLegacyWifiNetwork, setPreferTasksOrg(Shape.ENABLED), openNotificationSettings,
        setChangeNotifications(Shape.ENABLED), setTheme(Shape.THEME), setAppLanguage(Shape.LANGUAGE), resetHints,
        saveReportDraft(Shape.SAVE_DRAFT), readReportDraft(Shape.READ_DRAFT),
        openUnsyncedNotes, readReportPreview(Shape.PREVIEW), useReport(Shape.REPORT), useDebugInfo(Shape.DEBUG), readCredits, readLicense(Shape.LICENSE),
        setNativeProxy(Shape.PROXY), setDistrustSystemCertificates(Shape.ENABLED),
        resetCertificates, setLogToFile(Shape.ENABLED), setVerboseLogging(Shape.ENABLED),
        reviewRemoveAccount, adoptSession, readSessionSecret,
        readSignOutCount(Shape.COUNT), reviewDeviceSignOut(Shape.DEVICE_REVIEW), awaitDeviceSync,
        readCalendarWake, setCalendarWake(Shape.ENABLED), openClientCertificate, openPasswordChange,
        readLinkedCalendar(Shape.LINKED_PAGE), settleLinkedCalendar(Shape.LINKED_CHOICE), readRemovedCalendars,
        emailEventGuests(Shape.ENTRY_ITEM),
        shareLog,
        sendLog,
        removePhoneCopies(Shape.TYPE),
        // Only the setup channel admits it; see WebSettingsChannel.
        saveSetupModes(Shape.SETUP);

        val reporting: Boolean get() = this == saveReportDraft || this == readReportDraft ||
            this == readReportPreview || this == useReport || this == useDebugInfo

        val syncRepair: Boolean get() = when (this) {
            resetSyncModes, enableMasterSync, installTasksOrg, installOpenTasks, hideTaskReminder, openBatterySettings -> true
            else -> false
        }

        val guide: Boolean get() = this == importCollection || this == readGuideStatus || this == reviewGuide || this == startGuide || this == decideGuide

        val transfer: Boolean get() = this == readTransfers || this == exportData

        fun accepts(args: Map<String, Any>): Boolean {
            val type = args["type"] == "calendar" || args["type"] == "contacts" || args["type"] == "tasks"
            val collection = guide && "uid" in args
            val guideFile = guide && !collection && args["file"] == true
            if (guide && (!type || !collection && !guideFile && args["type"] == "tasks")) return false
            if (collection && !transferUid.matches(args["uid"] as? String ?: return false)) return false
            val guideKeys = when {
                collection -> args.keys - "uid"
                guideFile -> args.keys - "file"
                else -> args.keys
            }
            return when (shape) {
                Shape.GUIDE_STATUS -> guideKeys == setOf("type")
                Shape.IMPORT -> {
                    val offset = args["offset"] as? Long ?: return false
                    collection && guideKeys == setOf("type", "offset", "id", "file") && args["file"] is Boolean &&
                        offset in 0L..Int.MAX_VALUE.toLong() && offset % 6 == 0L &&
                        (if (offset == 0L) args["id"] == "" else id(args["id"]) != null) &&
                        (if (args["file"] == true) offset == 0L else args["type"] != "tasks")
                }
                Shape.SAVE_DRAFT -> args.keys == setOf("owner", "text") &&
                    ((args["owner"] as? String)?.length ?: 0) in 1..1024 && args["text"] is String
                Shape.READ_DRAFT -> args.keys == setOf("owner", "offset") &&
                    ((args["owner"] as? String)?.length ?: 0) in 1..1024 && (args["offset"] as? Long ?: -1L) in 0L..32768L
                Shape.PREVIEW -> args.keys - "failure" == setOf("scope", "preview", "offset") &&
                    ("failure" !in args || (args["scope"] == "report" && id(args["failure"]) != null)) &&
                    args["scope"] in setOf("report", "debug", "scheduling") &&
                    (if (args["offset"] == 0L) args["preview"] == ""
                    else id(args["preview"]) != null && (args["offset"] as? Long ?: -1L) in 1L..Int.MAX_VALUE.toLong())
                Shape.DEBUG -> args.keys == setOf("preview", "action") && id(args["preview"]) != null &&
                    args["action"] in setOf("copy", "share")
                Shape.REPORT -> if (args["action"] == "clear") {
                    args.keys == setOf("preview", "action") && id(args["preview"]) != null
                } else args.keys - setOf("includeSync", "includeLog") == setOf("preview", "action", "kind", "summary", "description", "email", "include") &&
                    ("includeLog" !in args || args["includeLog"] is Boolean) &&
                    ("includeSync" !in args || args["includeSync"] is Boolean &&
                        (args["includeSync"] == false || args["kind"] == "problem")) &&
                    id(args["preview"]) != null && args["action"] in setOf("copy", "email", "send") &&
                    args["kind"] in setOf("problem", "feature") && args["include"] is Boolean &&
                    args["summary"] is String && args["description"] is String && args["email"] is String
                Shape.GUIDE_PAGE -> {
                    val offset = args["offset"] as? Long ?: return false
                    !collection && guideKeys == setOf("type", "offset", "id") && offset in 0L..510L && offset % 6 == 0L &&
                        (if (offset == 0L) args["id"] == "" else id(args["id"]) != null)
                }
                Shape.GUIDE_START -> {
                    val sources = args["sources"] as? String ?: return false
                    if (collection) {
                        if (guideKeys != setOf("type", "id", "target", "sources") || id(args["id"]) == null ||
                            args["target"] != 0L) return false
                        return sources == "file" || args["type"] != "tasks" &&
                            sources.toIntOrNull()?.let { it >= 0 && it.toString() == sources } == true
                    }
                    if (guideKeys != setOf("type", "id", "target", "sources") || id(args["id"]) == null ||
                        (args["target"] as? Long ?: -1L) !in 0L..511L) return false
                    if (guideFile) return sources == "file"
                    if (sources.length !in 1..2047) return false
                    val indices = sources.split(',')
                    indices.size <= 512 &&
                        indices.distinct().size == indices.size && indices.all {
                            val index = it.toIntOrNull()
                            index != null && index in 0..511 && index.toString() == it
                        }
                }
                Shape.GUIDE_DECIDE -> guideKeys == setOf("type", "id", "choice") && id(args["id"]) != null &&
                    args["choice"] in setOf("skip", "copy", "update", "cancel")
                Shape.STATUS -> args.keys == setOf("takeRoute") && args["takeRoute"] is Boolean
                Shape.START -> args.keys == setOf("type", "count", "item", "limited", "revision") &&
                    (args["type"] == "calendar" || args["type"] == "tasks") && args["limited"] is Boolean &&
                    args["revision"] is String && (args["count"] as? Long ?: -1L) in 0L..128L &&
                    (args["item"] == "" || digest(args["item"]))
                Shape.ENTRY -> args.keys == setOf("lease", "index", "item", "slot", "title", "at", "wall", "offset") &&
                    id(args["lease"]) != null && digest(args["item"]) && digest(args["slot"]) &&
                    (args["index"] as? Long ?: -1L) in 0L..127L && args["at"] is Long && args["offset"] is Long &&
                    ((args["wall"] as? String)?.length ?: -1) in 0..23 &&
                    ((args["title"] as? String)?.toByteArray()?.size ?: -1) in 0..512
                Shape.COMMIT -> args.keys == setOf("lease") && id(args["lease"]) != null
                Shape.WATCH -> args.keys == setOf("uid", "token") && id(args["token"]) != null &&
                    transferUid.matches(args["uid"] as? String ?: return false)
                Shape.PROFILE -> args.keys == setOf("offer") && id(args["offer"]) != null
                Shape.LICENSE -> args.keys == setOf("index", "offset") &&
                    (args["index"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true &&
                    (args["offset"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true
                Shape.PAGE -> args.keys == setOf("offset") && (args["offset"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true
                Shape.EXPORT -> {
                    val uid = args["uid"] as? String
                    (type && args.keys == setOf("type", "uid") && uid != null && transferUid.matches(uid)) ||
                        (args.keys == setOf("type") && (type || args["type"] == "zip"))
                }
                Shape.HAPTIC -> args.keys == setOf("kind", "mode") &&
                    args["kind"] in setOf("selection", "tap", "success", "warning", "error", "longPress") &&
                    args["mode"] in setOf("phone", "on")
                Shape.EMPTY -> args.isEmpty()
                Shape.PRESENTATION -> args.isEmpty() || args == mapOf("restored" to true)
                // The page's own unsynced count (-1: unknown) and, without a shared session, its own token.
                Shape.DEVICE_REVIEW -> args["webCount"] is Long && (args.keys == setOf("webCount") ||
                    args.keys == setOf("webCount", "webToken") &&
                    ((args["webToken"] as? String)?.toByteArray()?.size ?: -1) in 1..512)
                Shape.ENABLED -> args.keys == setOf("enabled") && args["enabled"] is Boolean
                Shape.NETWORK -> args.keys == setOf("policy") && (args["policy"] == "wifiOnly" || args["policy"] == "any")
                Shape.MODE -> args.keys == setOf("type", "mode") && type &&
                    (args["mode"] as? String) in setOf("both", "androidOnly", "webOnly")
                Shape.TYPE -> args.keys == setOf("type") && type
                Shape.SETUP -> args.keys == setOf("calendar", "contacts", "tasks") &&
                    args.values.all { it == "androidOnly" || it == "webOnly" }
                Shape.LINKED_PAGE -> {
                    val offset = args["offset"] as? Long ?: return false
                    args.keys == setOf("uid", "id", "offset") && transferUid.matches(args["uid"] as? String ?: return false) &&
                        offset in 0L..Int.MAX_VALUE.toLong() && offset % WebLinkedCalendar.CHUNK == 0L &&
                        (if (offset == 0L) args["id"] == "" else id(args["id"]) != null)
                }
                Shape.ENTRY_ITEM -> args.keys == setOf("uid", "item") &&
                    args.values.all { it is String && transferUid.matches(it) }
                // Everything a sign-out would drop, or what waits in one collection, or for one of its entries.
                Shape.COUNT -> args.isEmpty() || type && args.keys - "item" == setOf("type", "uid") &&
                    (args - "type").values.all { it is String && transferUid.matches(it) }
                Shape.LINKED_CHOICE -> args.keys == setOf("uid", "id", "line", "choice") &&
                    transferUid.matches(args["uid"] as? String ?: return false) && id(args["id"]) != null &&
                    (args["line"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true &&
                    args["choice"] in setOf("DISCARD_DRAFT", "KEEP_PROVIDER", "APPLY_MINE", "CONFIRM")
                Shape.SYSTEM_PAGE -> args.keys == setOf("type", "offset", "revision") && type &&
                    (args["offset"] as? Long)?.let { it in 0L..Int.MAX_VALUE.toLong() } == true &&
                    (args["revision"] as? Long)?.let { it >= 0L } == true
                Shape.INTERVAL -> args.keys == setOf("seconds") && (args["seconds"] as? Long) in intervals
                Shape.LANGUAGE -> args.keys == setOf("language") && (args["language"] as? String) in setOf("system", "en", "de", "it", "ru")
                Shape.THEME -> args.keys == setOf("mode") && (args["mode"] as? String) in setOf("system", "light", "dark")
                Shape.PROXY -> args["enabled"] is Boolean &&
                    (args.keys == setOf("enabled") || args.keys == setOf("enabled", "endpoint") && endpoint(args["endpoint"]) != null)
            }
        }
    }

    data class Endpoint(val host: String, val port: Int)

    private fun endpoint(value: Any?): Endpoint? {
        val fields = value as? Map<*, *> ?: return null
        if (fields.keys != setOf("host", "port")) return null
        val host = fields["host"] as? String ?: return null
        val port = fields["port"] as? Long ?: return null
        if (host.length > 253 || !ProxySettingsValidation.isValidHost(host) || port !in 1L..65535L) return null
        return Endpoint(host, port.toInt())
    }

    data class Request(val id: String, val operation: Operation, val args: Map<String, Any>) {
        // Reminder publication also carries a type, but runs on any protected page.
        fun systemTypeOn(settings: Boolean): String? = when (operation) {
            Operation.readSystemSync, Operation.syncSystemType -> string("type")
            Operation.openSystemApp, Operation.openIntegrationPermissions -> if (settings) null else string("type")
            else -> null
        }

        fun allowedOn(path: String, settings: Boolean): Boolean = when (operation) {
            Operation.readPresentation, Operation.takeDestination, Operation.readNavigation, Operation.syncAll, Operation.readReminders, Operation.beginReminders,
            Operation.stageReminder, Operation.commitReminders, Operation.revokeReminders,
            Operation.readSignOutCount, Operation.reviewDeviceSignOut, Operation.awaitDeviceSync,
            Operation.readHapticFeedback, Operation.performHaptic -> true
            // Also from the reminder of an open event or task, which must not have to be left for it.
            Operation.setReminders, Operation.openNotificationSettings, Operation.removePhoneCopies -> true
            Operation.readSystemSync, Operation.syncSystemType -> path == "/${args["type"]}/"
            // A type kept in both places has no page of its own on the phone side, so Sync settings opens its app.
            Operation.openSystemApp -> path == "/${args["type"]}/" || (settings && path == "/settings/android/")
            Operation.openIntegrationPermissions -> settings || path == "/${args["type"]}/"
            Operation.reviewWebAppData, Operation.confirmWebDataDeletion,
            Operation.readGuideStatus, Operation.reviewGuide, Operation.startGuide, Operation.decideGuide,
            Operation.setAppLanguage, Operation.readCredits, Operation.readLicense,
            Operation.saveReportDraft, Operation.readReportDraft,
            Operation.readReportPreview, Operation.useReport, Operation.useDebugInfo,
            Operation.readFirstCalendarEvent, Operation.readTransfers, Operation.importCollection, Operation.exportData -> settings && path == "/settings/android/"
            Operation.openSignInAgain -> settings && path == "/settings/account/"
            // Also after a collection was created, changed or deleted in the page: beside its own list, or on its details.
            Operation.refreshAfterInvitation -> path in setOf("/settings/sharing/", "/settings/collection/",
                "/calendar/", "/contacts/", "/tasks/")
            Operation.readLinkedCalendar, Operation.settleLinkedCalendar, Operation.emailEventGuests -> settings && path == "/settings/collection/"
            Operation.saveSetupModes -> false
            else -> settings && (!operation.syncRepair || path == "/settings/android/")
        }

        val enabled: Boolean get() = args.getValue("enabled") as Boolean
        val proxyEndpoint: Endpoint? get() = endpoint(args["endpoint"])
        fun string(key: String) = args.getValue(key) as String
        fun integer(key: String) = args.getValue(key) as Long
    }

    /** If the request has no unambiguous bounded ID, callers cannot reply. */
    fun decode(raw: String): Pair<String, Request?>? {
        // Only a report draft can contain a 4,000-code-point description.
        if (raw.length > REPORT_BYTES) return null
        val size = raw.toByteArray(Charsets.UTF_8).size
        if (size > REPORT_BYTES) return null
        var offset = 0
        for (token in wireToken.findAll(raw)) {
            if (token.range.first != offset) return null
            offset = token.range.last + 1
        }
        if (offset != raw.length) return null
        val fields = try {
            JsonReader(StringReader(raw)).use { reader ->
                val result = readObject(reader, depth = 0)
                require(reader.peek() == JsonToken.END_DOCUMENT)
                result
            }
        } catch (_: Exception) {
            return null
        }
        val id = id(fields["id"]) ?: return null
        val operation = Operation.entries.firstOrNull { it.name == fields["operation"] }
        if (size > REQUEST_BYTES && operation != Operation.useReport && operation != Operation.saveReportDraft) return null
        @Suppress("UNCHECKED_CAST") // readObject constructs all nested maps.
        val args = fields["args"] as? Map<String, Any>
        val request = if (fields.keys == setOf("version", "id", "operation", "args") &&
            fields["version"] == VERSION.toLong() && operation != null && args != null && operation.accepts(args))
            Request(id, operation, args)
        else null
        return id to request
    }

    private fun digest(value: Any?) = value is String && value.matches(Regex("[a-f0-9]{64}"))

    private fun id(value: Any?): String? = (value as? String)?.takeIf(idPattern::matches)

    private fun readObject(reader: JsonReader, depth: Int): Map<String, Any> {
        require(depth <= 2)
        val fields = mutableMapOf<String, Any>()
        reader.beginObject()
        while (reader.hasNext()) {
            val key = reader.nextName()
            require(key !in fields)
            fields[key] = when (reader.peek()) {
                JsonToken.BEGIN_OBJECT -> readObject(reader, depth + 1)
                JsonToken.STRING -> reader.nextString()
                JsonToken.NUMBER -> requireNotNull(reader.nextString().toLongOrNull())
                JsonToken.BOOLEAN -> reader.nextBoolean()
                else -> throw IllegalArgumentException("Invalid field type")
            }
        }
        reader.endObject()
        return fields
    }

    fun reply(id: String, result: JSONObject? = null, error: Error? = null): String? =
        JSONObject().put("version", VERSION).put("id", id).apply {
            put("ok", error == null)
            if (error == null) put("result", result ?: JSONObject.NULL)
            else put("error", error.wire)
        }.toString().takeIf { it.toByteArray(Charsets.UTF_8).size <= REPLY_BYTES }
}
