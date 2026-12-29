package com.mentra.bluetoothsdk.sgcs

import org.json.JSONObject

/** A string field that is absent, JSON null or empty reads as null. */
internal fun jsonNullableString(json: JSONObject, key: String): String? {
    if (!json.has(key) || json.isNull(key)) return null
    val value = json.optString(key, "")
    return value.takeIf { it.isNotEmpty() }
}
