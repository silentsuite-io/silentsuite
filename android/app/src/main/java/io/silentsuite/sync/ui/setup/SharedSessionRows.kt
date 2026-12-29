/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

/**
 * Rules for accounts created by the web sign-in.
 *
 * Such a row holds the bundled web app's own server session: one token for web and Android.
 * The server renews it by extending its expiry without changing the key, so both copies stay
 * equal, and one logout ends both. The row is the only durable owner; the web home only ever
 * receives a copy of it. Rows without the marker keep their separate web and Android sessions.
 */
internal object SharedSessionRows {
    /** Value of [io.silentsuite.sync.AccountSettings.KEY_SESSION_SHARED] on a shared row. */
    const val MARKER = "web-v1"

    /**
     * An explicit set, never an ordinal comparison: RECOVERY_REQUIRED is declared after COMPLETE,
     * and a missing or unknown stored state decodes to it.
     */
    val COMMITTED_PHASES = setOf(
        PostLoginSetupState.ACCOUNT_CREATED, PostLoginSetupState.COLLECTIONS, PostLoginSetupState.PERMISSIONS,
        PostLoginSetupState.INITIAL_SYNC, PostLoginSetupState.READY, PostLoginSetupState.COMPLETE,
    )

    /**
     * What the row stores. [homeChoice] is the creation-bound web-home choice as decoded by
     * AccountSettings.webHomeChoice: null when missing, bound to another creation ID or invalid.
     */
    data class Evidence(
        val storedCreationId: String?,
        val expectedCreationId: String,
        val phase: PostLoginSetupState?,
        val marker: String?,
        val homeChoice: Boolean?,
    )

    fun isShared(marker: String?): Boolean = marker == MARKER

    /**
     * The row was created completely. Creation writes the choice as true; a later opt-out stores
     * a valid false, and that row stays committed with its normal native sync.
     */
    fun committed(e: Evidence): Boolean =
        e.storedCreationId != null && e.storedCreationId == e.expectedCreationId &&
            e.phase in COMMITTED_PHASES && isShared(e.marker) && e.homeChoice != null

    /** The same for a row on the user's own server. Its session belongs to Android alone, so it has no marker. */
    fun committedOwnServer(e: Evidence): Boolean =
        e.storedCreationId != null && e.storedCreationId == e.expectedCreationId &&
            e.phase in COMMITTED_PHASES && e.marker == null && e.homeChoice != null

    /** Native sync for a shared row. Rows without the marker are not decided here. */
    fun allowsNativeSync(e: Evidence): Boolean = committed(e)

    /** State of the web-home profile for the row, as the profile ledger reports it. */
    enum class Profile {
        /** Active with consent for this exact row. */
        ENABLED,
        /** Kept, and its owner is this exact row: type, name, creation ID and generation. */
        KEPT_EXACT_ROW,
        /** Kept data of another row with the same name. */
        KEPT_OTHER,
        NONE,
    }

    enum class ProfileAction {
        /** Not committed: the existing quarantine and recovery path owns the row. */
        BLOCKED,
        /** The user switched the web home off: keep the row and native sync, touch no web state. */
        NATIVE_ONLY,
        NOTHING,
        /** Consent was interrupted after the ledger save: recover this exact row's profile. */
        RECOVER,
        ENABLE,
        /** Kept data of another row is only ever reviewed explicitly by the user. */
        REVIEW_KEPT,
    }

    fun profileAction(e: Evidence, profile: Profile): ProfileAction = when {
        !committed(e) -> ProfileAction.BLOCKED
        e.homeChoice == false -> ProfileAction.NATIVE_ONLY
        else -> when (profile) {
            Profile.ENABLED -> ProfileAction.NOTHING
            Profile.KEPT_EXACT_ROW -> ProfileAction.RECOVER
            Profile.KEPT_OTHER -> ProfileAction.REVIEW_KEPT
            Profile.NONE -> ProfileAction.ENABLE
        }
    }

    /**
     * The home page may receive the row's session only to seed an empty profile bound to this
     * exact row. It never replaces a session the page already holds.
     */
    fun allowsAdopt(e: Evidence, profileBoundToRow: Boolean, pageHasSession: Boolean): Boolean =
        committed(e) && e.homeChoice == true && profileBoundToRow && !pageHasSession

    /**
     * A native password change logs in again and deletes every other server session, and a
     * native re-login mints a second token. Either would split the shared session, so shared
     * rows use sign-out and a fresh web sign-in instead.
     */
    fun allowsNativeCredentialChange(marker: String?): Boolean = !isShared(marker)

    /**
     * Only a 401 for the token the row holds right now ends the session. A late answer to a
     * request made with an earlier token is ignored.
     */
    fun endsSession(status: Int, tokenUsed: String?, currentToken: String?): Boolean =
        status == 401 && tokenUsed != null && tokenUsed == currentToken

    /**
     * A sync's unauthorized answer sends a shared row to the full sign-out, then a fresh web sign-in;
     * such rows have no native re-login. Other rows, and a late answer for an earlier token, keep
     * the existing route.
     */
    fun signOutAfterUnauthorized(marker: String?, tokenUsed: String?, currentToken: String?): Boolean =
        isShared(marker) && endsSession(401, tokenUsed, currentToken)
}
