package com.mentra.entraauth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class AppDataWipeTest {
  @get:Rule val temporary = TemporaryFolder()

  private fun write(root: File, path: String) = File(root, path).apply {
    parentFile?.mkdirs()
    writeText("data")
  }

  @Test
  fun `removes the app's files, preferences, databases, key-value stores and caches`() {
    val data = temporary.newFolder("data")
    val app = listOf(
      "files/mmkv/mmkv.default",
      "files/MentraPhotos/IMG_1/base.jpg",
      "shared_prefs/com.mentra.entraauth.xml",
      "shared_prefs/SecureStore.xml",
      "databases/RKStorage",
      "no_backup/androidx.work.workdb",
      "cache/http/journal",
      "app_webview/Default/Cookies",
    ).map { write(data, it) }

    assertEquals(emptyList<String>(), AppDataWipe.clear(data))
    app.forEach { assertFalse(it.path, it.exists()) }
  }

  @Test
  fun `keeps the SDK's own state and Android's folders`() {
    val data = temporary.newFolder("data")
    val kept = listOf(
      "shared_prefs/com.microsoft.intune.mam.MAMInfo.xml",
      "databases/mamlog.db",
      "files/.msmam/policy",
      "lib/libapp.so",
      "code_cache/startup",
    ).map { write(data, it) }

    AppDataWipe.clear(data)
    kept.forEach { assertTrue(it.path, it.exists()) }
  }

  @Test
  fun `empties the app's external folders`() {
    val data = temporary.newFolder("data")
    val external = temporary.newFolder("external")
    val media = write(external, "Pictures/IMG_1.jpg")

    AppDataWipe.clear(data, listOf(external))
    assertFalse(media.exists())
    assertTrue(external.exists())
  }

  @Test
  fun `the next start deletes what was written after the wipe, then the marker`() {
    val data = temporary.newFolder("data")
    write(data, "shared_prefs/SecureStore.xml")
    AppDataWipe.wipe(data)
    // The process wrote its in-memory preferences back before it ended.
    val resurrected = write(data, "shared_prefs/SecureStore.xml")
    val marker = File(data, "no_backup/${AppDataWipe.PENDING}")
    assertTrue(marker.exists())

    assertTrue(AppDataWipe.finishPending(data))
    assertFalse(resurrected.exists())
    assertFalse(marker.exists())
    assertFalse(AppDataWipe.finishPending(data))
  }

  @Test
  fun `without a wipe, a start touches nothing`() {
    val data = temporary.newFolder("data")
    val kept = listOf("shared_prefs/SecureStore.xml", "files/mmkv/mmkv.default", "databases/RKStorage").map { write(data, it) }

    assertFalse(AppDataWipe.finishPending(data))
    kept.forEach { assertTrue(it.path, it.exists()) }
  }
}
