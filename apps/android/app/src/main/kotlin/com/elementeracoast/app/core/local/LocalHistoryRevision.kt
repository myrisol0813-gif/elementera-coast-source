package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.RemoteHistory
import kotlinx.serialization.json.Json
import java.security.MessageDigest

/** Device-local version of the authoritative saved history; never a cloud token. */
internal object LocalHistoryRevision {
    private val json=Json { ignoreUnknownKeys=true; encodeDefaults=true; explicitNulls=false }
    fun fingerprint(history:RemoteHistory):String=MessageDigest.getInstance("SHA-256")
        .digest(json.encodeToString(RemoteHistory.serializer(),history.copy(historyRevision=null)).toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it.toInt() and 255) }
    fun receipt(history:RemoteHistory):RemoteHistory=history.copy(historyRevision=fingerprint(history))
}
