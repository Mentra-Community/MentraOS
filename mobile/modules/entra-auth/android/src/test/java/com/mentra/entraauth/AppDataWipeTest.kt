package com.mentra.entraauth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.attribute.PosixFilePermissions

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

  /** Where the SDK keeps its state in an app (AppDataWipe says how each place is known). */
  private val sdkState = listOf(
    "databases/IntuneMAM",
    "databases/IntuneMAM-journal",
    "shared_prefs/com.microsoft.intune.mam.accountRegistry.xml",
    "shared_prefs/com.microsoft.intune.mam.enrollmentStatus.xml",
    "shared_prefs/com.microsoft.intune.mam.user.local-1.xml",
    "cache/com.microsoft.intune.mam.log/IntuneMAM0.log",
    "cache/com.microsoft.intune.mam.telemetry/TelemetryEvents.json",
  )

  @Test
  fun `keeps the SDK's own state and Android's folders`() {
    val data = temporary.newFolder("data")
    val kept = (sdkState + listOf("lib/libapp.so", "code_cache/startup")).map { write(data, it) }

    assertEquals(emptyList<String>(), AppDataWipe.clear(data))
    kept.forEach { assertTrue(it.path, it.exists()) }
  }

  /** Names a person, a miniapp or a company can choose that look like the SDK's, or like the wipe's marker. */
  private val lookalikes = listOf(
    "shared_prefs/MentraJS-com.acme.intune.xml",
    "shared_prefs/MentraJS-com.acme.mammography.xml",
    "shared_prefs/MentraJS-com.microsoft.intune.mam.policy.xml",
    "shared_prefs/com.microsoft.intune.mam.notes/report.pdf",
    "databases/intune-notes.db",
    "databases/IntuneMAM-report.db",
    "databases/com.microsoft.intune.mam.log/notes.db",
    "files/Intune-report.pdf",
    "files/IntuneMAM",
    "files/com.acme.intune/report.pdf",
    "files/mentra-wipe-pending",
    "files/com.microsoft.intune.mam.log/report.pdf",
    "cache/mammography.jpg",
    "cache/IntuneMAM/report.pdf",
    "cache/com.microsoft.intune.mam.log.pdf",
    "no_backup/com.acme.intune/state",
    "no_backup/notes/mentra-wipe-pending",
    "app_webview/Default/IndexedDB/https_com.acme.intune_0/000003.log",
    "app_intune/report.pdf",
    "app_textures/com.microsoft.intune.mam.log/tile",
    "Intune-report.pdf",
    "IntuneMAM/report.pdf",
    "mentra-wipe-pending",
  )

  @Test
  fun `a wipe deletes what is only named like the SDK's state, in every folder`() {
    val data = temporary.newFolder("data")
    val external = temporary.newFolder("external")
    val files = lookalikes.map { write(data, it) } + lookalikes.map { write(external, it) }
    val sdk = sdkState.map { write(data, it) }

    assertEquals(emptyList<String>(), AppDataWipe.wipe(data, listOf(external)))
    files.forEach { assertFalse(it.path, it.exists()) }
    sdk.forEach { assertTrue(it.path, it.exists()) }
  }

  @Test
  fun `the next start deletes what is only named like the SDK's state`() {
    val data = temporary.newFolder("data")
    AppDataWipe.wipe(data)
    val files = lookalikes.map { write(data, it) }
    val sdk = sdkState.map { write(data, it) }

    assertEquals(emptyList<String>(), AppDataWipe.finishPending(data))
    files.forEach { assertFalse(it.path, it.exists()) }
    sdk.forEach { assertTrue(it.path, it.exists()) }
  }

  /** Runs [block] with [folder]'s contents impossible to delete, and unlisted too without [readable]. */
  private fun locked(folder: File, readable: Boolean = true, block: () -> Unit) {
    Files.setPosixFilePermissions(folder.toPath(), PosixFilePermissions.fromString(if (readable) "r-xr-xr-x" else "--x--x--x"))
    try {
      // Root ignores permissions, so there is nothing to test as root.
      assumeFalse(folder.canWrite())
      block()
    } finally {
      Files.setPosixFilePermissions(folder.toPath(), PosixFilePermissions.fromString("rwxr-xr-x"))
    }
  }

  @Test
  fun `says what is left when something can't be deleted, and still ends a pending wipe`() {
    val data = temporary.newFolder("data")
    val report = write(data, "files/reports/report.pdf")
    write(data, "files/notes.txt")
    locked(report.parentFile!!) {
      val left = listOf(report.parentFile!!.path)
      assertEquals(left, AppDataWipe.wipe(data))
      assertEquals(left, AppDataWipe.finishPending(data))
      // The next person's data must not go at every start.
      assertNull(AppDataWipe.finishPending(data))
    }
  }

  @Test
  fun `says a folder it can't read is left`() {
    val data = temporary.newFolder("data")
    val files = write(data, "files/report.pdf").parentFile!!
    locked(files, readable = false) { assertEquals(listOf(files.path), AppDataWipe.clear(data)) }
  }

  @Test
  fun `deletes a link and not what it points to`() {
    val data = temporary.newFolder("data")
    val library = write(temporary.newFolder("apk"), "libapp.so")
    File(data, "files").mkdirs()
    val links = listOf("files/lib", "libraries").map { File(data, it) }
    links.forEach { Files.createSymbolicLink(it.toPath(), library.parentFile!!.toPath()) }

    assertEquals(emptyList<String>(), AppDataWipe.clear(data))
    links.forEach { assertFalse(it.path, Files.exists(it.toPath(), LinkOption.NOFOLLOW_LINKS)) }
    assertTrue(library.exists())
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

    assertEquals(emptyList<String>(), AppDataWipe.finishPending(data))
    assertFalse(resurrected.exists())
    assertFalse(marker.exists())
    assertNull(AppDataWipe.finishPending(data))
  }

  @Test
  fun `without a wipe, a start touches nothing`() {
    val data = temporary.newFolder("data")
    val kept = listOf("shared_prefs/SecureStore.xml", "files/mmkv/mmkv.default", "databases/RKStorage").map { write(data, it) }

    assertNull(AppDataWipe.finishPending(data))
    kept.forEach { assertTrue(it.path, it.exists()) }
  }
}
