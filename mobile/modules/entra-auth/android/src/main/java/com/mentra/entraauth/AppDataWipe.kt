package com.mentra.entraauth

import java.io.File
import java.io.IOException
import java.nio.file.Files

/**
 * Intune's selective wipe, done by the app. In a single-identity app the SDK's default wipe deletes only the files
 * tagged with the managed account, and files the app opened before the account was managed (its key-value stores,
 * the Core session, glasses media) can carry no tag and stay. So the app removes all of its own data instead: one
 * account's data is all of it.
 *
 * The SDK's own state stays, so it can finish the wipe and unenroll the account: only what is known to be the SDK's,
 * by its exact place ([isSdkState]). A person's file or a miniapp can have any name, so a name alone keeps nothing,
 * and whatever isn't known goes.
 */
object AppDataWipe {
  /** Folders in the app's data directory that Android manages itself: its libraries and compiled code. */
  private val SYSTEM = setOf("lib", "code_cache")

  /** The SDK's one database, with the files SQLite keeps beside it. */
  private val SDK_DATABASE = setOf("", "-journal", "-wal", "-shm").map { "IntuneMAM$it" }.toSet()

  /** The SDK's logs and telemetry, which it holds open. */
  private val SDK_CACHE = setOf("com.microsoft.intune.mam.log", "com.microsoft.intune.mam.telemetry")

  /** Left by a wipe until the next start has finished it, in `no_backup`. */
  const val PENDING = "mentra-wipe-pending"

  private fun pending(dataDir: File) = File(File(dataDir, "no_backup"), PENDING)

  /**
   * Whether [entry], directly in the app's data folder called [folder], is the SDK's. The places are those the SDK
   * 12.4.0 and Company Portal 5.0.7186.0, whose code runs in the app, open files in. Its preferences are one file
   * each, all named `com.microsoft.intune.mam.` and a name of the SDK's; only code names preferences, and a miniapp's
   * are `MentraJS-` and its package.
   */
  private fun isSdkState(folder: String, entry: File) = when (folder) {
    "databases" -> entry.name in SDK_DATABASE && entry.isFile
    "shared_prefs" -> entry.name.startsWith("com.microsoft.intune.mam.") && entry.isFile
    "cache" -> entry.name in SDK_CACHE && entry.isDirectory
    else -> false
  }

  /**
   * The wipe itself, from the SDK's notification: deletes the app's data, then leaves [PENDING], since the process
   * still runs until it ends and can write what it holds in memory back (a preferences file, the session). Returns
   * what is left of the app's data, by path.
   */
  fun wipe(dataDir: File, others: List<File> = emptyList()): List<String> {
    val left = clear(dataDir, others)
    pending(dataDir).apply {
      parentFile?.mkdirs()
      writeText("")
    }
    return left
  }

  /**
   * At the next start, before anything opens the app's stores: if a wipe left [PENDING], deletes whatever was
   * written after it, then the marker, and returns what is left of the app's data, by path. Without one (no wipe, as
   * for any account no policy manages) nothing is touched, and it returns null.
   */
  fun finishPending(dataDir: File, others: List<File> = emptyList()): List<String>? {
    val marker = pending(dataDir)
    if (!marker.exists()) return null
    val left = clear(dataDir, others)
    // Even with something left: a marker that stayed would wipe the next person's data at every start.
    marker.delete()
    return left
  }

  /**
   * Deletes everything in [dataDir] and in [others] (the app's external folders) but the SDK's state. Returns what is
   * left of the app's data, by path, from what is on disk afterwards.
   */
  fun clear(dataDir: File, others: List<File> = emptyList()): List<String> {
    fun appData() = appEntries(dataDir) + others.flatMap(::entries)
    appData().forEach(::delete)
    return appData().map { it.path }
  }

  /** The app's own entries: each data folder's contents, since Android and open stores expect the folders to stay. */
  private fun appEntries(dataDir: File): List<File> = entries(dataDir).flatMap { folder ->
    when {
      folder.name in SYSTEM -> emptyList()
      !folder.isDirectory || isLink(folder) -> listOf(folder)
      else -> entries(folder).filterNot { isSdkState(folder.name, it) || it == pending(dataDir) }
    }
  }

  /** A folder's contents. One that exists and can't be read counts as an entry itself, so it's reported as left. */
  private fun entries(folder: File): List<File> =
    folder.listFiles()?.toList() ?: if (folder.exists()) listOf(folder) else emptyList()

  private fun isLink(file: File) = Files.isSymbolicLink(file.toPath())

  /** A link is deleted, not what it points to. */
  private fun delete(file: File) {
    if (file.isDirectory && !isLink(file)) file.listFiles()?.forEach(::delete)
    try {
      Files.deleteIfExists(file.toPath())
    } catch (_: IOException) {
      // Still there, so [clear] reports it.
    }
  }
}
