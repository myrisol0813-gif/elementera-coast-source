package com.elementeracoast.app.core.remote

import kotlinx.serialization.Serializable
import java.time.Instant

@Serializable data class PlaybackLine(val at_ms:Long,val text:String)
@Serializable data class PlaybackLines(val previous:PlaybackLine?,val current:PlaybackLine?,val next:PlaybackLine?)

// Only this projection can cross a conversation boundary. No paths, queue or originals.
@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
@Serializable
data class RemotePlayback(
    @kotlinx.serialization.EncodeDefault val schema:Int=1,
    @kotlinx.serialization.EncodeDefault val source:String="android",
    val title:String,val version:String,val state:String,val position_ms:Long,
    val duration_ms:Long,val captured_at_ms:Long,val lyrics_kind:String,val lyrics:PlaybackLines?
) {
    fun asReality():String {
        if(schema!=1 || position_ms<0 || duration_ms<=0 || title.isBlank() ||
            state !in setOf("playing","paused","buffering","ended"))return ""
        var trimmed=false
        fun clean(s:String):String {
            if(s.length>160)trimmed=true
            return s.replace(Regex("\\s+")," ").trim().take(160)
        }
        val parts=mutableListOf("Android",Instant.ofEpochMilli(captured_at_ms).toString(),clean(title),clean(version),state,"$position_ms / $duration_ms ms")
        if(lyrics_kind=="timed"&&lyrics!=null) {
            for((label,line) in listOf("上句" to lyrics.previous,"当前" to lyrics.current,"下句" to lyrics.next)){
                if(line==null||line.at_ms !in 0..duration_ms||(label=="下句")!=(line.at_ms>position_ms))continue
                parts.add("$label ${line.at_ms} ms "+kotlinx.serialization.json.JsonPrimitive(clean(line.text)))
            }
        }
        if(trimmed)parts.add("已按每项 160 字裁剪")
        return parts.joinToString(" · ")
    }
}
