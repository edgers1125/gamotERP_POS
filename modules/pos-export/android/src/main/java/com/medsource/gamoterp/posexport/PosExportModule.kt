package com.medsource.gamoterp.posexport

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.StatFs
import android.provider.DocumentsContract
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedOutputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// B7 "Export journal" (docs/claude/bir-readings.md "Journal export"). Two jobs, nothing else:
//   1. createDocument — the Storage Access Framework "save as" (ACTION_CREATE_DOCUMENT): the user picks where the file
//      goes (USB / SD card / Downloads / Drive). The module never writes anywhere but the document the user chose.
//   2. The GERPJX1 writer. Byte layout (all integers unsigned big-endian):
//        0   7   magic "GERPJX1" (ASCII)
//        7   1   format version = 1
//        8   4   PBKDF2 iterations
//        12  16  salt (random)
//        28  12  iv (random) — chunk i's nonce = iv with its last 4 bytes XOR i
//        40  4   chunk size (max plaintext bytes per chunk)
//        44  4   manifest length N
//        48  N   manifest JSON, UTF-8, PLAINTEXT (readable without the passphrase)
//        then chunks: u32 L (= plaintext bytes + 16) | L bytes AES-256-GCM ciphertext || 16-byte tag
//      key = PBKDF2-HMAC-SHA256(UTF-8 passphrase, salt, iterations, 32 bytes)
//      AAD of chunk i = SHA-256(bytes 0 .. 48+N) || u32 i || u8 final (1 on the LAST chunk only) — so the plaintext
//      manifest is authenticated too, and a truncated, reordered or extended file fails to decrypt.
//      The last chunk may be empty (L = 16). The Node twin (scripts/journalExportFormat.ts) writes / reads the same.

private const val REQUEST_CREATE_DOCUMENT = 0x4A58 // "JX"
private val MAGIC = "GERPJX1".toByteArray(Charsets.US_ASCII)
private const val FORMAT_VERSION = 1
private const val TAG_BYTES = 16
private const val MIN_ITERATIONS = 100_000
private const val MAX_CHUNK = 4 * 1024 * 1024

internal class NoActivityException : CodedException("The app is not in the foreground — try the export again.")
internal class PickInProgressException : CodedException("A save dialog is already open.")
internal class NoFilePickerException : CodedException("This tablet has no file picker (Storage Access Framework).")
internal class UnknownWriterException : CodedException("The export file is no longer open — start the export again.")
internal class ExportWriteException(message: String?, cause: Throwable? = null) :
  CodedException("Could not write the export file: ${message ?: "unknown error"}", cause)

private class EncryptedWriter(
  val uri: Uri,
  val out: OutputStream,
  val fileDigest: MessageDigest,
  val key: SecretKeySpec,
  val iv: ByteArray,
  val headerHash: ByteArray,
  val chunkSize: Int,
) {
  val buffer = ByteArray(chunkSize)
  var filled = 0
  var index = 0
  var bytes = 0L

  fun writeRaw(b: ByteArray) {
    out.write(b)
    fileDigest.update(b)
    bytes += b.size
  }

  fun append(data: ByteArray) {
    var pos = 0
    while (pos < data.size) {
      // A full buffer is sealed only when more data follows, so the LAST chunk is sealed by finish() as final.
      if (filled == chunkSize) {
        seal(final = false)
      }
      val n = minOf(chunkSize - filled, data.size - pos)
      System.arraycopy(data, pos, buffer, filled, n)
      filled += n
      pos += n
    }
  }

  fun seal(final: Boolean) {
    val nonce = iv.copyOf()
    val counter = ByteBuffer.allocate(4).putInt(index).array()
    for (k in 0 until 4) nonce[8 + k] = (nonce[8 + k].toInt() xor counter[k].toInt()).toByte()
    val aad = ByteBuffer.allocate(headerHash.size + 5).put(headerHash).putInt(index).put(if (final) 1.toByte() else 0.toByte()).array()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_BYTES * 8, nonce))
    cipher.updateAAD(aad)
    val sealed = cipher.doFinal(buffer, 0, filled)
    writeRaw(ByteBuffer.allocate(4).putInt(sealed.size).array())
    writeRaw(sealed)
    java.util.Arrays.fill(buffer, 0, filled, 0)
    filled = 0
    index++
  }
}

class PosExportModule : Module() {
  private var pendingPick: Promise? = null
  private val writers = ConcurrentHashMap<String, EncryptedWriter>()
  private val random = SecureRandom()

  override fun definition() = ModuleDefinition {
    Name("PosExport")

    AsyncFunction("createDocument") { fileName: String, mimeType: String, promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject(NoActivityException())
        return@AsyncFunction
      }
      if (pendingPick != null) {
        promise.reject(PickInProgressException())
        return@AsyncFunction
      }
      val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = mimeType
        putExtra(Intent.EXTRA_TITLE, fileName)
      }
      pendingPick = promise
      try {
        activity.startActivityForResult(intent, REQUEST_CREATE_DOCUMENT)
      } catch (e: ActivityNotFoundException) {
        pendingPick = null
        promise.reject(NoFilePickerException())
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, payload ->
      if (payload.requestCode != REQUEST_CREATE_DOCUMENT) return@OnActivityResult
      val p = pendingPick ?: return@OnActivityResult
      pendingPick = null
      val uri = if (payload.resultCode == Activity.RESULT_OK) payload.data?.data else null
      p.resolve(uri?.toString())
    }

    AsyncFunction("beginEncryptedFile") { uriString: String, passphrase: String, manifestJson: String, iterations: Int, chunkSize: Int ->
      if (iterations < MIN_ITERATIONS) throw ExportWriteException("too few key iterations")
      if (chunkSize < 1024 || chunkSize > MAX_CHUNK) throw ExportWriteException("bad chunk size")
      val resolver = appContext.reactContext?.contentResolver ?: throw ExportWriteException("no context")
      val uri = Uri.parse(uriString)
      val salt = ByteArray(16).also { random.nextBytes(it) }
      val iv = ByteArray(12).also { random.nextBytes(it) }
      val passBytes = passphrase.toByteArray(Charsets.UTF_8)
      val keyBytes = try {
        pbkdf2Sha256(passBytes, salt, iterations)
      } finally {
        java.util.Arrays.fill(passBytes, 0)
      }
      val key = SecretKeySpec(keyBytes, "AES")
      java.util.Arrays.fill(keyBytes, 0)

      val manifest = manifestJson.toByteArray(Charsets.UTF_8)
      val header = ByteBuffer.allocate(48 + manifest.size)
        .put(MAGIC)
        .put(FORMAT_VERSION.toByte())
        .putInt(iterations)
        .put(salt)
        .put(iv)
        .putInt(chunkSize)
        .putInt(manifest.size)
        .put(manifest)
        .array()
      val headerHash = MessageDigest.getInstance("SHA-256").digest(header)

      val raw = try {
        resolver.openOutputStream(uri, "w")
      } catch (e: Exception) {
        throw ExportWriteException(e.message, e)
      } ?: throw ExportWriteException("the chosen location can't be written")
      val writer = EncryptedWriter(uri, BufferedOutputStream(raw, 64 * 1024), MessageDigest.getInstance("SHA-256"), key, iv, headerHash, chunkSize)
      try {
        writer.writeRaw(header)
      } catch (e: Exception) {
        closeQuietly(writer)
        deleteQuietly(uri)
        throw ExportWriteException(e.message, e)
      }
      val handle = UUID.randomUUID().toString()
      writers[handle] = writer
      return@AsyncFunction handle
    }

    AsyncFunction("writeText") { handle: String, text: String ->
      val writer = writers[handle] ?: throw UnknownWriterException()
      synchronized(writer) {
        try {
          writer.append(text.toByteArray(Charsets.UTF_8))
        } catch (e: Exception) {
          throw ExportWriteException(e.message, e)
        }
      }
      Unit
    }

    AsyncFunction("finish") { handle: String ->
      val writer = writers.remove(handle) ?: throw UnknownWriterException()
      synchronized(writer) {
        try {
          writer.seal(final = true)
          writer.out.flush()
          writer.out.close()
        } catch (e: Exception) {
          closeQuietly(writer)
          deleteQuietly(writer.uri)
          throw ExportWriteException(e.message, e)
        }
        return@AsyncFunction mapOf("bytes" to writer.bytes.toDouble(), "sha256" to hex(writer.fileDigest.digest()))
      }
    }

    AsyncFunction("abort") { handle: String ->
      val writer = writers.remove(handle) ?: return@AsyncFunction Unit
      synchronized(writer) {
        closeQuietly(writer)
        deleteQuietly(writer.uri)
      }
      Unit
    }

    // B6 storage capacity check (docs/claude/bir-readings.md "Storage check"): the volume that holds the app's files
    // (filesDir — where the SQLCipher DB / journal lives). availableBytes = what THIS app may still write (excludes the
    // root-reserved blocks). Returned as Double (JS number).
    AsyncFunction("freeBytes") {
      val dir = appContext.reactContext?.filesDir ?: throw ExportWriteException("no context")
      StatFs(dir.path).availableBytes.toDouble()
    }

    AsyncFunction("totalBytes") {
      val dir = appContext.reactContext?.filesDir ?: throw ExportWriteException("no context")
      StatFs(dir.path).totalBytes.toDouble()
    }
  }

  private fun closeQuietly(writer: EncryptedWriter) {
    try {
      writer.out.close()
    } catch (_: Exception) {
    }
  }

  private fun deleteQuietly(uri: Uri) {
    val resolver = appContext.reactContext?.contentResolver ?: return
    try {
      DocumentsContract.deleteDocument(resolver, uri)
    } catch (_: Exception) {
    }
  }
}

/** PBKDF2-HMAC-SHA256, one 32-byte block (RFC 8018), over the passphrase's UTF-8 bytes — written out rather than
 * SecretKeyFactory so the password encoding is exactly UTF-8 on every Android version (matches node:crypto pbkdf2). */
internal fun pbkdf2Sha256(password: ByteArray, salt: ByteArray, iterations: Int): ByteArray {
  val mac = Mac.getInstance("HmacSHA256")
  // HMAC keys must be non-empty for SecretKeySpec; the passphrase is ≥ 10 chars (JS checks), guard anyway.
  require(password.isNotEmpty()) { "empty passphrase" }
  mac.init(SecretKeySpec(password, "HmacSHA256"))
  mac.update(salt)
  mac.update(byteArrayOf(0, 0, 0, 1))
  var u = mac.doFinal()
  val t = u.copyOf()
  for (i in 1 until iterations) {
    u = mac.doFinal(u)
    for (k in t.indices) t[k] = (t[k].toInt() xor u[k].toInt()).toByte()
  }
  java.util.Arrays.fill(u, 0)
  return t
}

private fun hex(bytes: ByteArray): String {
  val sb = StringBuilder(bytes.size * 2)
  for (b in bytes) sb.append(String.format("%02x", b.toInt() and 0xff))
  return sb.toString()
}
