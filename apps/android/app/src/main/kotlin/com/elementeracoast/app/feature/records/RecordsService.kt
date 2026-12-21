package com.elementeracoast.app.feature.records

import android.app.PendingIntent
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.elementeracoast.app.MainActivity

class RecordsService : MediaSessionService() {
    private var session: MediaSession? = null
    private lateinit var player: ExoPlayer
    private lateinit var store: RecordsStore
    private val handler = Handler(Looper.getMainLooper())
    private val persist = object : Runnable {
        override fun run() {
            savePosition()
            if (player.isPlaying) handler.postDelayed(this, 15000)
        }
    }
    private fun savePosition() {
        player.currentMediaItem?.mediaId?.let { id -> store.savePlayback(id, player.currentPosition, (0 until player.mediaItemCount).map{player.getMediaItemAt(it).mediaId}) }
    }
    private fun saveModes() {
        store.preferences().edit().putBoolean("shuffle",player.shuffleModeEnabled)
            .putInt("repeat",player.repeatMode).putFloat("volume",player.volume).apply()
    }
    private val listener = object : Player.Listener {
        override fun onShuffleModeEnabledChanged(shuffleModeEnabled:Boolean)=saveModes()
        override fun onRepeatModeChanged(repeatMode:Int)=saveModes()
        override fun onVolumeChanged(volume:Float)=saveModes()
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            LivePlayback.playing.value=isPlaying
            handler.removeCallbacks(persist)
            savePosition()
            if (isPlaying) handler.postDelayed(persist, 15000)
        }
        override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
            savePosition()
        }
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            savePosition()
        }
        override fun onTimelineChanged(timeline: androidx.media3.common.Timeline, reason: Int) {
            if(reason==Player.TIMELINE_CHANGE_REASON_PLAYLIST_CHANGED)savePosition()
        }
    }
    override fun onCreate() {
        super.onCreate()
        store=RecordsStore(this)
        player=ExoPlayer.Builder(this).build().apply {
            setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),true)
            setHandleAudioBecomingNoisy(true)
            shuffleModeEnabled=store.preferences().getBoolean("shuffle",false)
            repeatMode=store.preferences().getInt("repeat",Player.REPEAT_MODE_OFF)
            volume=store.preferences().getFloat("volume",1f).coerceIn(0f,1f)
            val tracks=store.restoredQueue()
            val index=tracks.indexOfFirst{it.id==store.lastId()}
            if(tracks.isNotEmpty()) { setMediaItems(tracks.map(::recordItem),index.coerceAtLeast(0),if(index>=0)store.lastPosition() else 0); prepare() }
        }
        val activity=PendingIntent.getActivity(this,0,Intent(this,MainActivity::class.java),PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        session=MediaSession.Builder(this,player).setSessionActivity(activity).build()
        player.addListener(listener)
        LivePlayback.player=player
        LivePlayback.reload={
            if(!player.playWhenReady){
                val rows=store.restoredQueue()
                val index=rows.indexOfFirst{it.id==store.lastId()}
                val p=store.preferences()
                val shuffle=p.getBoolean("shuffle",false)
                val repeat=p.getInt("repeat",Player.REPEAT_MODE_OFF)
                val volume=p.getFloat("volume",1f)
                if(rows.isEmpty())player.clearMediaItems()
                else player.setMediaItems(rows.map(::recordItem),index.coerceAtLeast(0),if(index>=0)store.lastPosition() else 0L)
                player.shuffleModeEnabled=shuffle;player.repeatMode=repeat;player.volume=volume
                player.prepare()
            }
        }
        LivePlayback.read={
            if(Looper.myLooper()!=player.applicationLooper||player.playerError!=null)null
            else {
                val track=store.tracks().firstOrNull{it.id==player.currentMediaItem?.mediaId}
                val state=when {
                    player.playbackState==Player.STATE_ENDED -> "ended"
                    player.playbackState==Player.STATE_BUFFERING -> "buffering"
                    player.isPlaying -> "playing"
                    else -> "paused"
                }
                RecordsContract.projection(RecordsContract.snapshot(track,state,player.currentPosition,player.duration))
            }
        }
    }
    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session
    override fun onDestroy() {
        LivePlayback.playing.value=false
        LivePlayback.player=null
        LivePlayback.read=null;LivePlayback.reload=null
        handler.removeCallbacks(persist)
        savePosition()
        player.removeListener(listener)
        session?.release(); session=null
        player.release()
        super.onDestroy()
    }
}
internal fun recordItem(t: RecordTrack): MediaItem = MediaItem.Builder().setMediaId(t.id).setUri(t.uri).setMediaMetadata(MediaMetadata.Builder().setTitle(t.title).setArtist(t.artist).build()).build()
