/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** One random installation ID per opt-in. No file or alias contains account or item identifiers. */
internal class ReminderStorage(context: Context, owner: String, type: String) {
    class Corrupt : Exception()
    class MissingKey : Exception()

    private val alias = "reminders-v1-$owner"
    private val binding = "$alias-$type"
    private val file = AtomicFile(File(context.noBackupFilesDir, binding))
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun createKey() {
        if (store().containsAlias(alias)) return
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(keySpec(alias))
            generateKey()
        }
    }

    fun destroyKey() = store().deleteEntry(alias)
    fun clear() = file.delete()

    private fun cipher(iv: ByteArray? = null): Cipher {
        val keys = store()
        val key = keys.getKey(alias, null) as? SecretKey ?: run {
            check(!keys.containsAlias(alias))
            throw MissingKey()
        }
        return Cipher.getInstance("AES/GCM/NoPadding").apply {
            if (iv == null) init(Cipher.ENCRYPT_MODE, key)
            else init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            updateAAD(binding.toByteArray())
        }
    }

    fun save(schedule: ReminderSchedule) {
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use { out ->
            out.writeLong(schedule.modeRevision)
            out.writeUTF(schedule.token)
            out.writeBoolean(schedule.truncated)
            out.writeInt(schedule.entries.size)
            for (entry in schedule.entries) {
                out.writeUTF(entry.item)
                out.writeUTF(entry.id)
                out.writeLong(entry.at)
                out.writeUTF(entry.title)
                out.writeUTF(entry.wall)
                out.writeLong(entry.offset)
            }
            out.writeInt(schedule.consumed.size)
            schedule.consumed.forEach(out::writeUTF)
        }
        val cipher = cipher()
        val sealed = cipher.iv + cipher.doFinal(bytes.toByteArray())
        val stream = file.startWrite()
        try {
            stream.write(sealed)
            file.finishWrite(stream)
        } catch (failure: Exception) {
            file.failWrite(stream)
            throw failure
        }
        // AtomicFile.finishWrite can silently fail a rename. Never deliver an uncommitted claim.
        check(file.readFully().contentEquals(sealed))
    }

    fun read(): ReminderSchedule? {
        if (!file.baseFile.exists()) return null
        if (file.baseFile.length() !in 28L..524288L) throw Corrupt()
        val bytes = file.readFully()
        val plain = try {
            cipher(bytes.copyOfRange(0, 12)).doFinal(bytes, 12, bytes.size - 12)
        } catch (_: AEADBadTagException) {
            throw Corrupt()
        }
        return DataInputStream(ByteArrayInputStream(plain)).use { input ->
            val revision = input.readLong()
            val token = input.readUTF()
            val limited = input.readBoolean()
            val rows = List(input.readInt().also { require(it in 0..ReminderSchedule.MAX) }) {
                ReminderEntry(input.readUTF(), input.readUTF(), input.readLong(), input.readUTF(),
                    input.readUTF(), input.readLong())
            }
            val consumed = List(input.readInt().also { require(it in 0..ReminderSchedule.MAX * 4) }) { input.readUTF() }
            ReminderSchedule(revision, token, rows, consumed, limited)
        }
    }

    companion object {
        // After the first unlock the receiver must be able to claim reminders with the screen locked.
        fun keySpec(alias: String): KeyGenParameterSpec = KeyGenParameterSpec.Builder(alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setUserAuthenticationRequired(false)
            .build()
    }
}
