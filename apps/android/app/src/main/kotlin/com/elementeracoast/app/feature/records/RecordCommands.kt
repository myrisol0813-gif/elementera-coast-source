package com.elementeracoast.app.feature.records

import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.*

/** Called by the existing tool session or by the current response reader on IO.
 * Keep the controller connected while observing the service player itself.
 * A queued MediaController call is not confirmation of playback. */
internal class RecordCommands(private val app:Context) {
    private val store=RecordsStore(app)
    private fun <T> main(block:()->T):T {
        check(Looper.myLooper()!=Looper.getMainLooper())
        val task=FutureTask<T>{block()}
        Handler(Looper.getMainLooper()).post(task)
        return try{task.get(2,TimeUnit.SECONDS)}finally{task.cancel(false)}
    }
    fun execute(kind:String,input:JsonObject,model:String,active:()->Boolean):JsonObject {
        fun field(name:String)=input[name]?.jsonPrimitive?.contentOrNull
        fun valid()=check(!Thread.currentThread().isInterrupted&&active()){"本轮已失效"}
        valid()
        val rows=store.tracks()
        val action=field("action")
        val track=field("track_id")?.let{id->requireNotNull(rows.firstOrNull{it.id==id}){"曲目不存在"}}
        val playlist=field("playlist_id")?.let{id->requireNotNull(store.playlists().firstOrNull{it.id==id}){"歌单不存在"}}
        fun response(content:JsonObjectBuilder.()->Unit)=buildJsonObject{
            put("ok",true);put("source","android");content()
        }
        if(kind=="review"){
            require(model.isNotBlank()&&model.length<=200)
            valid()
            val review=store.addReview(requireNotNull(track).id,requireNotNull(field("body")),model)
            return response{put("saved",buildJsonObject{
                put("id",review.id);put("track_id",review.track_id);put("author",review.author)
                put("model_version",model);put("created_at",review.created_at)
            })}
        }
        if(kind=="read"){
            val q=field("query").orEmpty()
            require(q.length<=100)
            fun summary(t:RecordTrack)=buildJsonObject{
                put("id",t.id);put("title",t.title.take(200));put("artist",t.artist.take(200))
                put("version",t.version.take(160));put("duration_ms",t.duration_ms)
                put("available",t.uri.isNotBlank())
            }
            val items=when(action){
                "status"->return response{put("playback",main{LivePlayback.player?.let(::status)}?:buildJsonObject{put("state","idle")})}
                "search"->rows.filter{listOf(it.title,it.artist,it.version).any{s->s.contains(q,true)}}.take(7).map(::summary)
                "playlists"->playlist?.track_ids?.take(7)?.mapNotNull{id->rows.firstOrNull{it.id==id}?.let(::summary)}
                    ?:store.playlists().filter{it.name.contains(q,true)}.take(7).map{p->buildJsonObject{
                        put("id",p.id);put("name",p.name);put("count",p.track_ids.size)
                    }}
                "reviews"->requireNotNull(track).reviews.asReversed().filter{it.body.contains(q,true)}.take(7).map{r->
                    buildJsonObject{
                        put("id",r.id);put("track_id",r.track_id);put("author",r.author);put("model_version",r.model_version)
                        put("created_at",r.created_at);put("body",r.body.take(400));put("clipped",r.body.length>400)
                    }
                }
                else->throw IllegalArgumentException("未知查询")
            }
            valid()
            return response{put("items",JsonArray(items.take(6)));put("truncated",items.size>6)}
        }
        require(kind=="control"&&action in setOf("play","next","previous","pause","resume","seek"))
        val future=main{MediaController.Builder(app,SessionToken(app,ComponentName(app,RecordsService::class.java))).buildAsync()}
        try{
            future.get(4,TimeUnit.SECONDS)
            valid()
            val position=field("position_ms")?.toLongOrNull()
            val target=main{
                val p=requireNotNull(LivePlayback.player)
                when(action){
                    "play"->{
                        require((track==null)!=(playlist==null))
                        val requested=track?.id?:playlist?.track_ids?.firstOrNull()
                        val queue=(playlist?.track_ids?.map{id->rows.single{it.id==id}}?:rows).filter{it.uri.isNotBlank()}
                        val index=queue.indexOfFirst{it.id==requested}
                        require(index in queue.indices){"音频原件缺失或歌单为空，请重新定位"}
                        p.setMediaItems(queue.map(::recordItem),index,0);p.prepare();p.play()
                        queue[index].id
                    }
                    "previous","next"->{
                        val index=if(action=="next")p.nextMediaItemIndex else p.previousMediaItemIndex
                        require(index in 0 until p.mediaItemCount)
                        val id=p.getMediaItemAt(index).mediaId
                        p.seekToDefaultPosition(index);p.play();id
                    }
                    else->{
                        val id=requireNotNull(p.currentMediaItem).mediaId
                        when(action){
                            "pause"->p.pause()
                            "resume"->{
                                if(p.playbackState==Player.STATE_IDLE)p.prepare()
                                if(p.playbackState==Player.STATE_ENDED)p.seekTo(0)
                                p.play()
                            }
                            "seek"->{require(position!=null&&position in 0L..p.duration);p.seekTo(position)}
                        }
                        id
                    }
                }
            }
            repeat(40){
                valid()
                val observed=main{
                    val p=requireNotNull(LivePlayback.player)
                    check(p.playerError==null&&p.currentMediaItem?.mediaId==target)
                    val reached=when(action){
                        "pause"->!p.playWhenReady&&!p.isPlaying
                        "seek"->p.playbackState!=Player.STATE_BUFFERING&&kotlin.math.abs(p.currentPosition-requireNotNull(position))<500
                        else->p.isPlaying&&p.currentPosition>0
                    }
                    if(reached)status(p)else null
                }
                if(observed!=null)return response{put("confirmed",action);put("playback",observed)}
                Thread.sleep(80)
            }
            error("设备未确认目标状态")
        }finally{Handler(Looper.getMainLooper()).post{MediaController.releaseFuture(future)}}
    }
    private fun status(p:Player)=buildJsonObject{
        val item=p.currentMediaItem
        put("track_id",item?.mediaId);put("title",item?.mediaMetadata?.title?.toString()?.take(200))
        put("state",when{
            p.playerError!=null->"error"
            item==null->"idle"
            p.isPlaying->"playing"
            p.playbackState==Player.STATE_BUFFERING->"buffering"
            p.playbackState==Player.STATE_ENDED->"ended"
            else->"paused"
        })
        put("position_ms",p.currentPosition);put("duration_ms",p.duration.takeIf{it>0})
        put("captured_at_ms",System.currentTimeMillis())
        put("queue_index",p.currentMediaItemIndex);put("queue_size",p.mediaItemCount)
        put("shuffle",p.shuffleModeEnabled)
        put("repeat",when(p.repeatMode){Player.REPEAT_MODE_ALL->"all";Player.REPEAT_MODE_ONE->"one";else->"off"})
    }
}
