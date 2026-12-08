package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.le.ScanRecord
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

/**
 * An advertisement from Live firmware that predates model IDs: Mentra manufacturer data (company
 * ID 0xB822) holding a Classic MAC, with no secure-pairing trailer. Discovery classifies a
 * name-only packet as incomplete, so a test that needs the glasses to be found must carry this.
 */
internal fun legacyMentraLiveScanRecord(): ScanRecord {
    val payload = byteArrayOf(0x22, 0xB8.toByte(), 1, 2, 3, 4, 5, 6)
    return ReflectionHelpers.callStaticMethod(
        ScanRecord::class.java,
        "parseFromBytes",
        ClassParameter.from(
            ByteArray::class.java,
            byteArrayOf((payload.size + 1).toByte(), 0xff.toByte()) + payload + byteArrayOf(0),
        ),
    )
}
