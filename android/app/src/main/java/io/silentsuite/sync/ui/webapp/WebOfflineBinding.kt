/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** The installation nonce never enters WebView storage. A recovered profile can retain
 * its old name, so always include the current account creation ID and ledger generation. */
internal object WebOfflineBinding {
    @Synchronized
    fun read(context: Context, profile: WebCalendarProfile): String? = runCatching {
        val file = AtomicFile(File(context.noBackupFilesDir, "web_offline_installation"))
        if (!file.baseFile.exists()) {
            val stream = file.startWrite()
            try {
                stream.write(ByteArray(32).also { SecureRandom().nextBytes(it) })
                file.finishWrite(stream)
            } catch (e: Exception) {
                file.failWrite(stream)
                throw e
            }
        }
        val nonce = file.readFully()
        require(nonce.size == 32)
        derive(nonce, profile)
    }.getOrNull()

    internal fun derive(nonce: ByteArray, profile: WebCalendarProfile): String {
        val row = checkNotNull(profile.owner)
        val creation = checkNotNull(WebAppAccountBinding.profileName(row.type, row.name, row.creationId, profile.generation))
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(nonce, "HmacSHA256"))
        // Hosted copies keep the value they were made with. A copy from the user's own server is also tied to it.
        val server = profile.server?.let { ":$it" }.orEmpty()
        return mac.doFinal("offline-v1:$creation:${profile.name}$server".toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
