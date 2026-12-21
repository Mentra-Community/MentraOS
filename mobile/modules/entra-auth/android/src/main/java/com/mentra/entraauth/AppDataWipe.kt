package com.mentra.entraauth

import java.io.File

/**
 * Intune's selective wipe, done by the app. In a single-identity app the SDK's default wipe deletes only the files
 * tagged with the managed account, and files the app opened before the account was managed (its key-value stores,
 * the Core session, glasses media) can carry no tag and stay. So the app removes all of its own data instead: one
 * account's data is all of it. The SDK's own state is kept, so it can finish the wipe.
 */
object AppDataWipe {
  /** Folders in the app's data directory that Android manages itself. */
  private val SYSTEM = setOf("lib", "code_cache")

  /** The SDK's own files and preferences, whatever folder they're in. */
  private val SDK = Regex("(?i)intune|mam")

  /** Left by a wipe until the next start has finished it, in `no_backup`. */
  const val PENDING = "mentra-wipe-pending"

  private fun pending(dataDir: File) = File(File(dataDir, "no_backup"), PENDING)

  /**
   * The wipe itself, from the SDK's notification: deletes the app's data, then leaves [PENDING], since the process
   * still runs until it ends and can write what it holds in memory back (a preferences file, the session).
   */
  fun wipe(dataDir: File, others: List<File> = emptyList()): List<String> {
    val failed = clear(dataDir, others)
    pending(dataDir).apply {
      parentFile?.mkdirs()
      writeText("")
    }
    return failed
  }

  /**
   * At the next start, before anything opens the app's stores: if a wipe left [PENDING], deletes whatever was
   * written after it, then the marker. Without one (no wipe, as for any account no policy manages) nothing is touched.
   */
  fun finishPending(dataDir: File, others: List<File> = emptyList()): Boolean {
    val marker = pending(dataDir)
    if (!marker.exists()) return false
    clear(dataDir, others)
    marker.delete()
    return true
  }

  /**
   * Deletes everything in [dataDir] and in [others] (the app's external folders) but the SDK's state. Returns the
   * entries that couldn't be deleted, by path.
   */
  fun clear(dataDir: File, others: List<File> = emptyList()): List<String> {
    val failed = mutableListOf<String>()
    for (folder in dataDir.listFiles().orEmpty()) {
      if (folder.name in SYSTEM) continue
      if (!folder.isDirectory) {
        if (!SDK.containsMatchIn(folder.name) && !folder.delete()) failed += folder.path
        continue
      }
      for (entry in folder.listFiles().orEmpty()) {
        if (SDK.containsMatchIn(entry.name) || entry.name == PENDING) continue
        if (!entry.deleteRecursively()) failed += entry.path
      }
    }
    for (folder in others) {
      for (entry in folder.listFiles().orEmpty()) if (!entry.deleteRecursively()) failed += entry.path
    }
    return failed
  }
}
