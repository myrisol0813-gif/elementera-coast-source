package com.elementeracoast.app.feature.shell

import android.annotation.SuppressLint
import android.net.Uri
import android.content.ComponentName
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.elementeracoast.app.feature.records.RecordsService
import com.elementeracoast.app.feature.records.RecordsStore
import com.elementeracoast.app.feature.records.RecordsContract
import com.elementeracoast.app.feature.records.recordItem
import com.elementeracoast.app.feature.records.RecordsSheet
import com.elementeracoast.app.feature.records.recordMode
import com.elementeracoast.app.feature.records.cycleRecordMode
import kotlinx.coroutines.delay
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import com.elementeracoast.app.core.model.RoomType
import kotlinx.coroutines.launch

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun OrbitSheet(selection: String, onSelection: (String) -> Unit, onDismiss: () -> Unit, onRoom: (RoomType) -> Unit) {
    val context = LocalContext.current
    val store = remember { RecordsStore(context) }
    var overlay by remember { mutableStateOf<String?>(null) }
    var music by remember { mutableStateOf(false) }
    var controller by remember { mutableStateOf<MediaController?>(null) }
    var connectionError by remember { mutableStateOf("") }
    if(music) DisposableEffect(Unit) {
        val future = MediaController.Builder(context, SessionToken(context, ComponentName(context, RecordsService::class.java))).buildAsync()
        var disposed = false
        future.addListener({
            if (!disposed) try { controller = future.get() } catch (e: Exception) { connectionError = e.message ?: "播放器不可用" }
        }, ContextCompat.getMainExecutor(context))
        onDispose { disposed = true; controller = null; MediaController.releaseFuture(future) }
    }
    val progress = remember { Animatable(0f) }
    val scope = rememberCoroutineScope()
    var player by remember { mutableStateOf<WebView?>(null) }
    var closing by remember { mutableStateOf(false) }
    LaunchedEffect(player, music, controller, connectionError) {
        val view = player ?: return@LaunchedEffect
        if(!music)return@LaunchedEffect
        val tracks = store.tracks()

        var printed:String?=null
        val files=com.elementeracoast.app.feature.records.RecordFiles(context.applicationContext,store)
        while (true) {
            val c = controller
            val t = tracks.find { it.id == c?.currentMediaItem?.mediaId }
            var detail="null"
            if(printed!=t?.id){
                // One local lyric payload on track change. No paths, reviews or file handles.
                if(t!=null)detail=Json.encodeToString(t.copy(uri="",cover=null,reviews=emptyList(),favorite=false))
                printed=t?.id
                val cover=kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO){t?.let{runCatching{files.cover(it)}.getOrNull()}}
                if(c?.currentMediaItem?.mediaId==printed)view.evaluateJavascript("window.orbitRecords?.printDisc("+Json.encodeToString(cover)+","+Json.encodeToString(t?.crop)+")",null)
            }
            val state = when {
                connectionError.isNotEmpty() || c?.playerError != null -> "error"
                c == null || t == null -> "idle"
                c.playbackState == Player.STATE_ENDED -> "ended"
                c.playbackState == Player.STATE_BUFFERING -> "buffering"
                c.isPlaying -> "playing"
                else -> "paused"
            }
            val snapshot = RecordsContract.snapshot(t, state, c?.currentPosition ?: -1L, c?.duration ?: -1L)
            view.evaluateJavascript("window.orbitRecords?.update(" + Json.encodeToString(snapshot) + "," + detail + "," + Json.encodeToString(connectionError.ifEmpty { c?.playerError?.message.orEmpty() }) + "," + (c!=null) + "," + Json.encodeToString(c?.recordMode()) + ")", null)
            delay(350)
        }
    }
    val musicCommand = rememberUpdatedState<(Uri) -> Unit> { uri ->
        val action=uri.lastPathSegment
        if(action=="music"){connectionError="";music=true}
        else if(action=="music-back"){music=false}
        else {
            val c = controller
            if (c != null) try {
                val tracks = store.tracks().filter{it.uri.isNotBlank()}
                fun select(id: String) {
                    val i = tracks.indexOfFirst { it.id == id }
                    if (i >= 0) { c.setMediaItems(tracks.map(::recordItem), i, 0); c.prepare(); c.play() }else connectionError="原件缺失，请在唱片机重新定位"
                }
                when (action) {
                    "record-play" -> if (c.playWhenReady&&c.playbackState!=Player.STATE_ENDED) c.pause() else if (c.currentMediaItem != null) {
                        if (c.playbackState == Player.STATE_IDLE) c.prepare()
                        if (c.playbackState == Player.STATE_ENDED) c.seekTo(0)
                        c.play()
                    } else tracks.firstOrNull()?.let { select(it.id) }
                    "record-prev" -> c.seekToPreviousMediaItem()
                    "record-next" -> c.seekToNextMediaItem()
                    "record-seek" -> uri.getQueryParameter("ms")?.toLongOrNull()?.let { if (c.duration > 0) c.seekTo(it.coerceIn(0L,c.duration)) }
                    "record-mode" -> c.cycleRecordMode()
                    "record-full" -> overlay="full"
                    "record-queue" -> overlay="queue"
                }
            } catch(e:Exception){connectionError=e.message?:"播放操作失败"}
        }
    }
    LaunchedEffect(Unit) { progress.animateTo(1f, tween(190)) }
    val finish = rememberUpdatedState<(RoomType?) -> Unit> { room ->
        if (!closing) {
            closing = true
            player?.evaluateJavascript("document.querySelector('.ec-mount').dataset.orbitSelection") { encoded ->
                encoded.trim('"').takeIf { it.matches(Regex("[0-2],[0-5],[0-4]")) }?.let(onSelection)
            }
            if (room != null) onRoom(room)
            scope.launch {
                progress.animateTo(0f, tween(145))
                onDismiss()
            }
        }
    }
    Dialog(onDismissRequest = { finish.value(null) }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        AndroidView(
            modifier = Modifier.fillMaxSize().graphicsLayer {
                alpha = progress.value
                // Keep WebView accessibility and hit-test coordinates stable
                // while the dialog fades in.
            },
            factory = { context ->
                WebView(context).apply {
                    player = this
                    setBackgroundColor(android.graphics.Color.TRANSPARENT)
                    settings.javaScriptEnabled = true
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    settings.blockNetworkLoads = true
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val uri: Uri = request.url
                            if (request.isForMainFrame && uri.scheme == "orbit" && uri.host == "deck") {
                                val action = uri.lastPathSegment
                                if (action == "music" || action == "music-back" || action?.startsWith("record-") == true) musicCommand.value(uri)
                                else if (action == "close") finish.value(null)
                                else RoomType.entries.firstOrNull { it.wireValue == action }?.let { finish.value(it) }
                            }
                            return true
                        }
                    }
                    fun asset(name: String) = context.assets.open("orbit/" + name).bufferedReader().use { it.readText() }
                    val html = asset("deck.html").replace("/*DECK_CSS*/", asset("coast-deck.css"))
                        .replace("/*MOTION_CSS*/", asset("coast-motion.css"))
                        .replace("/*DECK_JS*/", asset("coast-deck.js"))
                        .replace("data-orbit-selection=\"0,0,0\"", "data-orbit-selection=\"" + selection + "\"")
                    loadDataWithBaseURL("https://appassets.androidplatform.net/orbit/", html, "text/html", "UTF-8", null)
                }
            },
            onRelease = { it.destroy() },
            update = {}
        )
    }
    overlay?.let { start ->
        RecordsSheet(onOpenDeck={overlay=null},initial=start){overlay=null}
    }
}
