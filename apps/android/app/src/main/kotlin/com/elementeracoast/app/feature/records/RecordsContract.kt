package com.elementeracoast.app.feature.records

import kotlinx.serialization.Serializable
import com.elementeracoast.app.core.remote.PlaybackLine
import com.elementeracoast.app.core.remote.PlaybackLines
import com.elementeracoast.app.core.remote.RemotePlayback

internal enum class RecordSky(val id:String,val title:String) {
    Rose("rose","暮玫瑰"), Amber("amber","壁炉夜"), Lunar("lunar","月下鸢尾"), Night("night","深蓝星河");
    companion object { fun from(id:String?) = values().firstOrNull{it.id==id} ?: Rose }
}

@Serializable data class LyricLine(val at_ms: Long, val text: String)
@Serializable data class LyricWindow(val previous: LyricLine?, val current: LyricLine?, val next: LyricLine?)
@Serializable data class RecordPlaylist(val id:String,val name:String,val track_ids:List<String>)
@Serializable data class RecordReview(val id:String,val track_id:String,val author:String,val model_version:String?=null,val created_at:String,val body:String)
@Serializable data class RecordTrack(val id: String, val title: String, val uri: String, val version: String = "local", val lyrics_kind: String = "none", val lyrics: List<LyricLine> = emptyList(), val lyrics_text: String = "",val duration_ms:Long?=null,val reviews:List<RecordReview> = emptyList(), val artist:String="",val cover:String?=null,val crop:CoverCrop?=null,val favorite:Boolean=false)
@Serializable data class PlaybackSnapshot(val schema: Int = 1, val track_id: String?, val title: String?, val version: String?, val state: String, val position_ms: Long?, val duration_ms: Long?, val captured_at_ms: Long, val lyrics_kind: String, val lyrics: LyricWindow?)
internal object LivePlayback {
    // Installed and cleared by the existing session service on the main thread.
    val playing=kotlinx.coroutines.flow.MutableStateFlow(false)
    var player:androidx.media3.common.Player?=null
    var read:(()->RemotePlayback?)?=null
    var reload:(()->Unit)?=null
}
object RecordsContract {
    fun timestamp(ms:Long):String = String.format(java.util.Locale.ROOT,"[%02d:%02d.%03d]",ms/60000,ms/1000%60,ms%1000)
    fun editable(t:RecordTrack)=if(t.lyrics_kind=="timed"&&!stamp.containsMatchIn(t.lyrics_text))
        t.lyrics.joinToString("\n"){timestamp(it.at_ms)+it.text} else t.lyrics_text
    fun stampLine(text:String,index:Int,ms:Long):String {
        val rows=text.split('\n').toMutableList()
        require(index in rows.indices&&rows[index].isNotBlank()&&ms>=0){"请选择有效歌词行"}
        rows[index]=timestamp(ms)+stamp.replace(rows[index],"")
        return rows.joinToString("\n")
    }
    fun projection(s:PlaybackSnapshot):RemotePlayback? {
        val pos=s.position_ms?:return null
        val duration=s.duration_ms?.takeIf{it>0}?:return null
        if(s.state !in setOf("playing","paused","buffering","ended"))return null
        fun line(l:LyricLine?)=l?.let{PlaybackLine(it.at_ms,it.text.take(161))}
        val lines=s.lyrics?.takeIf{s.lyrics_kind=="timed"}?.let{PlaybackLines(line(it.previous),line(it.current),line(it.next))}
        return RemotePlayback(title=s.title?.take(161)?:return null,version=s.version.orEmpty().take(161),state=s.state,
            position_ms=pos,duration_ms=duration,captured_at_ms=s.captured_at_ms,lyrics_kind=s.lyrics_kind,lyrics=lines)
    }
    private val stamp = Regex("""\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]""")
    fun parseLrc(text: String): List<LyricLine> = text.lineSequence().flatMap { row ->
        val body = stamp.replace(row, "").trim()
        stamp.findAll(row).mapNotNull { m ->
            val min = m.groupValues[1].toLongOrNull() ?: return@mapNotNull null
            val sec = m.groupValues[2].toInt()
            if (body.isEmpty() || sec >= 60 || min > 9007199254740991L / 60000 - 1) null
            else LyricLine(min * 60000 + sec * 1000 + m.groupValues[3].padEnd(3,'0').toInt(), body)
        }
    }.sortedBy { it.at_ms }.toList()
    fun window(track: RecordTrack?, position: Long): LyricWindow? {
        if (track?.lyrics_kind != "timed") return null
        val i = track.lyrics.indexOfLast { it.at_ms <= position }
        return LyricWindow(track.lyrics.getOrNull(i-1),track.lyrics.getOrNull(i),track.lyrics.getOrNull(i+1))
    }
    fun snapshot(track: RecordTrack?, state: String, position: Long, duration: Long, captured: Long = System.currentTimeMillis()) =
        PlaybackSnapshot(track_id=track?.id,title=track?.title,version=track?.version,state=state,position_ms=position.takeIf{it>=0},duration_ms=duration.takeIf{it>=0},captured_at_ms=captured,lyrics_kind=track?.lyrics_kind?:"none",lyrics=window(track,position))
}

// Fractions of the available pan, independent of the screen and original resolution.
@Serializable data class CoverCrop(val x:Float=.5f,val y:Float=.5f,val zoom:Float=1f) {
    init { require(x in 0f..1f && y in 0f..1f && zoom in 1f..4f) }
    fun drag(width:Int,height:Int,side:Float,dx:Float,dy:Float):CoverCrop {
        val scale=side*zoom/minOf(width,height)
        fun move(v:Float,delta:Float,extent:Float)=if(extent<=.01f) .5f else (v-delta/extent).coerceIn(0f,1f)
        return copy(x=move(x,dx,width*scale-side),y=move(y,dy,height*scale-side))
    }
}

internal fun RecordTrack.modelFavorites():Set<String> {
    val names=mutableSetOf<String>()
    for(review in reviews){
        val model=review.model_version?.takeIf{it.isNotBlank() && review.author=="model"}?:continue
        when(review.body.trim().substringAfterLast('\n').trim()){
            "#收藏" -> names.add(model)
            "#取消收藏" -> names.remove(model)
        }
    }
    return names
}

internal fun androidx.media3.common.Player.recordMode()=when {
    shuffleModeEnabled -> "shuffle"
    repeatMode==androidx.media3.common.Player.REPEAT_MODE_ALL -> "all"
    repeatMode==androidx.media3.common.Player.REPEAT_MODE_ONE -> "one"
    else -> "off"
}
internal fun androidx.media3.common.Player.cycleRecordMode(){
    val mode=recordMode()
    shuffleModeEnabled=mode=="off"
    repeatMode=when(mode){
        "shuffle" -> androidx.media3.common.Player.REPEAT_MODE_ALL
        "all" -> androidx.media3.common.Player.REPEAT_MODE_ONE
        else -> androidx.media3.common.Player.REPEAT_MODE_OFF
    }
}
