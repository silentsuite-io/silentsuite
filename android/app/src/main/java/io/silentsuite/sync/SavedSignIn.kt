/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import androidx.annotation.VisibleForTesting
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.setup.AccountCreationRegistry
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.SharedSessionRows
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.security.KeyStore
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** What a stored sign-in value holds. Only [Lost] means that signing in again is the way back. */
internal sealed class SavedValue {
    object None : SavedValue()
    class Value(val text: String) : SavedValue()
    /** Android's key store does not answer right now. The value is kept and read again later. */
    object Unavailable : SavedValue()
    /** The key is gone or no longer usable, or the value was changed. The value is kept until a new sign-in replaces it. */
    object Lost : SavedValue()
}

/** Handled like a server out of reach everywhere: nothing is signed out and the sync repeats. */
internal class SavedSignInUnavailable : ConnectionException("The saved sign-in can't be opened right now")

/** Handled like a refused session everywhere: the account asks to sign in again. No server was asked. */
internal class SavedSignInLost : UnauthorizedException("The saved sign-in can't be opened any more")

/** Holds the keys. An implementation never lets their bytes out. */
internal interface SignInVault {
    class KeyGone : Exception()
    class Sealed(val keyId: String, val bytes: ByteArray)

    /** With any key it has except [avoid], or a new one. */
    fun seal(aad: ByteArray, plain: ByteArray, avoid: (keyId: String) -> Boolean = { false }): Sealed
    /** Throws [KeyGone] without the key and [AEADBadTagException] for a value this key did not seal. */
    fun open(keyId: String, aad: ByteArray, sealed: ByteArray): ByteArray
}

/** Notes about keys that fail, kept across restarts because the failures that count are an hour apart. */
internal interface KeyFailures {
    fun get(keyId: String): String?
    fun put(keyId: String, note: String?)
}

/** The stored form `ks1.<key>.<iv and ciphertext>` and its failure rules, without Android types. */
internal class SealedText(
    private val vault: SignInVault,
    private val failures: KeyFailures,
    private val now: () -> Long = System::currentTimeMillis,
    private val pause: (Long) -> Unit = { Thread.sleep(it) },
) {
    /** [text] sealed for [binding] and proven to open again, or null when this phone can't do that now. */
    fun seal(binding: String, text: String): String? {
        repeat(ATTEMPTS) { attempt ->
            if (attempt > 0) pause(PAUSE_MS)
            val sealed = try {
                vault.seal(binding.toByteArray(), text.toByteArray(), ::unusable)
            } catch (_: Exception) {
                return@repeat
            }
            val stored = PREFIX + sealed.keyId + "." + Base64.getUrlEncoder().withoutPadding().encodeToString(sealed.bytes)
            if ((open(binding, stored) as? SavedValue.Value)?.text == text) return stored
        }
        return null
    }

    fun open(binding: String, stored: String?): SavedValue {
        if (stored == null) return SavedValue.None
        if (!isSealed(stored)) return SavedValue.Value(stored)
        val keyId = stored.removePrefix(PREFIX).substringBefore('.')
        val bytes = runCatching { Base64.getUrlDecoder().decode(stored.substringAfterLast('.')) }.getOrNull()
            ?: return SavedValue.Lost
        var lost = 0
        repeat(ATTEMPTS) { attempt ->
            if (attempt > 0) pause(PAUSE_MS)
            try {
                return SavedValue.Value(String(vault.open(keyId, binding.toByteArray(), bytes))).also {
                    if (failures.get(keyId) != null) failures.put(keyId, null)
                }
            } catch (_: SignInVault.KeyGone) {
                lost++
            } catch (_: AEADBadTagException) {
                lost++
            } catch (_: Exception) {
                // Anything else can pass by itself, so it never counts as a loss.
            }
        }
        return if (lost == ATTEMPTS || failedForGood(keyId)) SavedValue.Lost else SavedValue.Unavailable
    }

    /** How often [keyId] failed while the key store worked, and when it last did. */
    private fun noted(keyId: String): Pair<Int, Long> {
        val note = failures.get(keyId)?.split(' ')
        return (note?.getOrNull(0)?.toIntOrNull() ?: 0) to (note?.getOrNull(1)?.toLongOrNull() ?: 0)
    }

    private fun unusable(keyId: String) = noted(keyId).first >= FAILURES

    /**
     * Android has no certain answer for a key that is there but broken. So this one has to fail several times, at
     * least an hour apart, each time while another key works: a key store that is down as a whole says nothing about
     * a key, and signing in again could not be stored either. Counted steps, so a wrong clock can't add up to a loss.
     */
    private fun failedForGood(keyId: String): Boolean {
        val (count, last) = noted(keyId)
        if (count >= FAILURES) return true
        val time = now()
        if (count > 0 && time < last) failures.put(keyId, "$count $time") // The clock went back: the hour starts again.
        if (count > 0 && time - last < FAILURE_PAUSE_MS) return false
        val othersWork = runCatching {
            val probe = vault.seal(PROBE, PROBE) { it == keyId || unusable(it) }
            probe.keyId != keyId && vault.open(probe.keyId, PROBE, probe.bytes).contentEquals(PROBE)
        }.getOrDefault(false)
        if (!othersWork) return false
        failures.put(keyId, "${count + 1} $time")
        return count + 1 >= FAILURES
    }

    companion object {
        // No session (base64url) and no grant (hex, a dot, base64url) starts like this.
        private const val PREFIX = "ks1."
        private const val ATTEMPTS = 3
        private const val PAUSE_MS = 100L
        private const val FAILURES = 3
        private const val FAILURE_PAUSE_MS = 60 * 60 * 1000L
        private val PROBE = "probe".toByteArray()

        fun isSealed(stored: String?) = stored?.startsWith(PREFIX) == true
    }
}

/** AES-GCM keys inside the Android Keystore. They need no unlock, so sync also works on a locked phone. */
internal object KeystoreVault : SignInVault {
    @VisibleForTesting internal const val ALIAS = "saved-sign-in-v1-"
    private const val MAX_KEYS = 8

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    // getKey, not containsAlias: only getKey tells a missing key from a key store that failed.
    private fun key(store: KeyStore, id: String) =
        store.getKey(ALIAS + id, null) as? SecretKey ?: throw SignInVault.KeyGone()

    private fun encrypt(key: SecretKey, aad: ByteArray, plain: ByteArray): ByteArray =
        Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.ENCRYPT_MODE, key)
            updateAAD(aad)
            iv + doFinal(plain)
        }

    @Synchronized
    override fun seal(aad: ByteArray, plain: ByteArray, avoid: (String) -> Boolean): SignInVault.Sealed {
        val store = store()
        val known = store.aliases().toList().filter { it.startsWith(ALIAS) }.map { it.removePrefix(ALIAS) }.sorted()
        for (id in known.filterNot(avoid)) {
            val sealed = runCatching { encrypt(key(store, id), aad, plain) }.getOrNull() ?: continue
            return SignInVault.Sealed(id, sealed)
        }
        check(known.size < MAX_KEYS)
        // Always a new name: an unusable key may only be unusable now, and it still opens what it sealed.
        val id = UUID.randomUUID().toString().substring(0, 8)
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(ALIAS + id, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build())
            generateKey()
        }
        return SignInVault.Sealed(id, encrypt(key(store, id), aad, plain))
    }

    override fun open(keyId: String, aad: ByteArray, sealed: ByteArray): ByteArray {
        if (sealed.size <= IV_BYTES) throw AEADBadTagException()
        try {
            return Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, key(store(), keyId), GCMParameterSpec(128, sealed, 0, IV_BYTES))
                updateAAD(aad)
                doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
            }
        } catch (_: KeyPermanentlyInvalidatedException) {
            throw SignInVault.KeyGone()
        }
    }

    private const val IV_BYTES = 12
}

/**
 * The session and renewal grant of an account row, sealed with a key the Android Keystore holds, so a
 * copy of the phone's account storage alone can't sign in. Every read and write of the two fields goes
 * through here; [AccountSettings.writeVerified] on them would store or compare the sealed form.
 *
 * A sealed value is bound to its exact row (type, name, creation ID) and field. Before the first one, the
 * account's public key and server are kept unsealed beside it: after a lost key they prove that a new
 * sign-in is for the same account, so the row, its unsent edits and its web profile stay in place.
 */
internal object SavedSignIn {
    private const val SESSION = AccountSettings.KEY_ETEBASE_SESSION
    private const val GRANT = AccountSettings.KEY_ETEBASE_REFRESH
    @VisibleForTesting internal const val KEY_OWNER = "saved_sign_in_owner_v1"

    /** The web home's part of the key that wraps its own copy of the session. See [webSecret]. */
    private const val WEB_SECRET = "saved_sign_in_web_secret_v1"

    private var failureNotes: SharedPreferences? = null
    private val failures = object : KeyFailures {
        override fun get(keyId: String) = failureNotes?.getString(keyId, null)
        override fun put(keyId: String, note: String?) { failureNotes?.edit()?.putString(keyId, note)?.apply() }
    }
    private var sealer = SealedText(KeystoreVault, failures)

    /** At process start, before anything reads a saved sign-in. */
    fun start(context: Context) {
        failureNotes = context.getSharedPreferences("saved_sign_in_key_failures", Context.MODE_PRIVATE)
    }

    /** Tests replace the vault, or with null get the real one back; either way nothing stays opened. */
    @VisibleForTesting
    internal fun restartForTesting(vault: SignInVault? = null, now: () -> Long = System::currentTimeMillis) {
        check(BuildConfig.DEBUG)
        sealer = SealedText(vault ?: KeystoreVault, failures, now)
        synchronized(opened) { opened.clear() }
    }

    // The process already holds an opened session inside the SDK. Without this every request of the own-server
    // web home would ask the key store again.
    private val opened = object : LinkedHashMap<String, String>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?) = size > 16
    }

    /** The account a saved session belongs to: what a later sign-in must match. Public, not secret. */
    class Owner(val pubkey: ByteArray, val server: String) {
        fun matches(other: Owner?) = other != null && server == other.server && pubkey.contentEquals(other.pubkey)
    }

    private fun ownerOf(session: String): Owner? {
        val saved = SessionBlob.identity(session)?.takeIf { it.pubkey.size == 32 } ?: return null
        val url = saved.server.toHttpUrlOrNull() ?: return null
        val server = if (url.encodedPath.endsWith("/")) url else url.newBuilder().addPathSegment("").build()
        return Owner(saved.pubkey, server.toString())
    }

    private fun encode(creationId: String, owner: Owner) =
        listOf(creationId, Base64.getUrlEncoder().withoutPadding().encodeToString(owner.pubkey), owner.server).joinToString("|")

    /** The owner kept for this exact row, or null when there is none. */
    fun owner(manager: AccountManager, account: Account, creationId: String): Owner? = runCatching {
        val parts = manager.getUserData(account, KEY_OWNER)?.split('|', limit = 3) ?: return null
        if (parts.size != 3 || parts[0] != creationId) return null
        Owner(Base64.getUrlDecoder().decode(parts[1]), parts[2])
    }.getOrNull()

    /** Whether [session] is for the account and server this row was protected for. */
    fun owns(manager: AccountManager, account: Account, creationId: String, session: String) =
        owner(manager, account, creationId)?.matches(ownerOf(session)) == true

    /** Keeps [owner] for the row, or checks it against the one already kept. */
    private fun keepOwner(manager: AccountManager, account: Account, creationId: String, owner: Owner): Boolean {
        owner(manager, account, creationId)?.let { return it.matches(owner) }
        return AccountSettings.writeVerified(manager, account, KEY_OWNER, encode(creationId, owner))
    }

    fun isSealed(stored: String?) = SealedText.isSealed(stored)

    private fun binding(account: Account, creationId: String, key: String) =
        listOf("silentsuite-saved-sign-in-v1", account.type, account.name, creationId, key).joinToString("\u0000")

    fun read(manager: AccountManager, account: Account, key: String): SavedValue {
        val stored = manager.getUserData(account, key)
        if (!isSealed(stored)) return sealer.open("", stored)
        val binding = binding(account, manager.getUserData(account, AccountSettings.KEY_CREATION_ID).orEmpty(), key)
        val id = binding + "\u0000" + stored
        synchronized(opened) { opened[id] }?.let { return SavedValue.Value(it) }
        return sealer.open(binding, stored).also {
            if (it is SavedValue.Value) synchronized(opened) { opened[id] = it.text }
        }
    }

    /** The value, or null when the row has none. A value that can't be opened never looks like no value. */
    @Throws(SavedSignInUnavailable::class, SavedSignInLost::class)
    fun get(manager: AccountManager, account: Account, key: String): String? = when (val saved = read(manager, account, key)) {
        SavedValue.None -> null
        is SavedValue.Value -> saved.text
        SavedValue.Unavailable -> throw SavedSignInUnavailable()
        SavedValue.Lost -> throw SavedSignInLost()
    }

    /** The value if it can be opened now, for comparisons. */
    fun peek(manager: AccountManager, account: Account, key: String): String? =
        (read(manager, account, key) as? SavedValue.Value)?.text

    /**
     * Whether a changed session of this row could be stored now. Asked before a server replaces the
     * current one. A row from an earlier version that this phone can't seal keeps working as it was.
     */
    fun canStore(manager: AccountManager, account: Account): Boolean {
        if (!isSealed(manager.getUserData(account, SESSION))) return true
        val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID).orEmpty()
        return sealer.seal(binding(account, creationId, SESSION), "probe") != null
    }

    /**
     * Stores the session or grant of an existing row and proves it by reading back. A sealed row never gets an
     * unsealed value, and a session of another account or server is refused.
     */
    fun write(manager: AccountManager, account: Account, key: String, value: String?): Boolean =
        synchronized(SessionRenewal.pairLock(account.name)) {
            require(key == SESSION || key == GRANT)
            if (value == null) return AccountSettings.writeVerified(manager, account, key, null)
            val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID).orEmpty()
            val session = manager.getUserData(account, SESSION)
            if (key == SESSION) {
                // Not a session the SDK saved: nothing to protect, but it must not replace a protected one.
                val owner = ownerOf(value)
                if (owner == null || creationId.isBlank())
                    return !isSealed(session) && AccountSettings.writeVerified(manager, account, key, value)
                if (!keepOwner(manager, account, creationId, owner)) return false
            } else if (!isSealed(session)) {
                return AccountSettings.writeVerified(manager, account, key, value)
            }
            val sealed = sealer.seal(binding(account, creationId, key), value)
            when {
                sealed != null -> AccountSettings.writeVerified(manager, account, key, sealed)
                // This phone could not seal the row when it was updated. It stays as it was until it can.
                session != null && !isSealed(session) -> AccountSettings.writeVerified(manager, account, key, value)
                else -> false
            }
        }

    /**
     * What [web], the web home's exact profile, needs besides its own storage to open the session it saved there.
     * Made on first use and stored sealed with the row, so it ends with the row. [SavedValue.None] when this phone
     * can't keep one, never while an existing one just can't be opened. One that is lost, or was another
     * profile's, is replaced: the copy it was for can't be opened again, and the page signs in anew.
     */
    fun webSecret(manager: AccountManager, account: Account, creationId: String, web: String): SavedValue =
        synchronized(AccountCreationRegistry.ROW_LOCK) { synchronized(SessionRenewal.pairLock(account.name)) {
            if (ExactAccountRouting.validate(account, creationId, App.accountType, manager) == null)
                return SavedValue.Unavailable
            val binding = binding(account, creationId, WEB_SECRET) + "\u0000" + web
            val stored = manager.getUserData(account, WEB_SECRET)
            if (stored != null) {
                val saved = if (isSealed(stored)) sealer.open(binding, stored) else SavedValue.Lost
                if (saved !is SavedValue.Lost) return saved
            }
            val secret = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
            val sealed = sealer.seal(binding, secret) ?: return SavedValue.None
            if (AccountSettings.writeVerified(manager, account, WEB_SECRET, sealed)) SavedValue.Value(secret)
            else SavedValue.Unavailable
        } }

    /** Before a new sign-in replaces a lost one: a web home with the old session then takes the new one. */
    fun forgetWebSecret(manager: AccountManager, account: Account): Boolean =
        AccountSettings.writeVerified(manager, account, WEB_SECRET, null)

    /** The fields of a new row with its session and grant sealed, or null when this phone can't: then no row is added. */
    fun protect(account: Account, creationId: String, fields: List<Pair<String, String?>>): List<Pair<String, String?>>? {
        // A value that is no saved session is left to setup's own check, which refuses it.
        val owner = fields.firstOrNull { it.first == SESSION }?.second?.let(::ownerOf) ?: return fields
        return listOf(KEY_OWNER to encode(creationId, owner)) + fields.map { (key, value) ->
            if (value == null || (key != SESSION && key != GRANT)) key to value
            else key to (sealer.seal(binding(account, creationId, key), value) ?: return null)
        }
    }

    /**
     * Seals what an earlier version stored unsealed, on a background thread at each app start until it is done.
     * Whatever fails leaves the row as it was. Also opens each saved session once, so that a screen that needs it
     * doesn't wait for the key store.
     */
    fun protectExisting(context: Context) {
        if (!App.postLoginBootstrapSucceeded) return
        val manager = AccountManager.get(context)
        for (account in manager.getAccountsByType(App.accountType))
            runCatching { protectExisting(manager, account) }
                .onFailure { Logger.log.warning("A saved sign-in was not protected: ${it.javaClass.simpleName}") }
    }

    private fun protectExisting(manager: AccountManager, account: Account) {
        val creationId = manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf { it.isNotBlank() } ?: return
        // A row still being created, or waiting for recovery, belongs to that path.
        if (AccountSettings.setupState(manager, account, true) !in SharedSessionRows.COMMITTED_PHASES) return
        for (key in listOf(SESSION, GRANT)) {
            val stored = manager.getUserData(account, key) ?: continue
            if (isSealed(stored)) {
                read(manager, account, key)
                continue
            }
            val owner = if (key == SESSION) ownerOf(stored) ?: return else null
            // Outside the locks: renewals and sign-out never wait for the key store here.
            val sealed = sealer.seal(binding(account, creationId, key), stored) ?: return
            synchronized(AccountCreationRegistry.ROW_LOCK) {
                synchronized(SessionRenewal.pairLock(account.name)) {
                    if (SessionRenewal.signOutPending(account.name, creationId) ||
                        ExactAccountRouting.validate(account, creationId, App.accountType, manager) == null ||
                        manager.getUserData(account, key) != stored) return
                    if (owner != null && !keepOwner(manager, account, creationId, owner)) return
                    if (owner == null && !isSealed(manager.getUserData(account, SESSION))) return
                    if (!AccountSettings.writeVerified(manager, account, key, sealed)) {
                        manager.setUserData(account, key, stored)
                        return
                    }
                }
            }
        }
    }
}
