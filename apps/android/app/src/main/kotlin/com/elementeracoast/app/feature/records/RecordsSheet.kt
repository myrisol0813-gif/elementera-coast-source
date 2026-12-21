package com.elementeracoast.app.feature.records

import android.content.ComponentName
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers

private data class PendingCover(val id:String,val uri:android.net.Uri,val bitmap:android.graphics.Bitmap)

@OptIn(ExperimentalMaterial3Api::class,ExperimentalFoundationApi::class)
@Composable internal fun RecordsSheet(onOpenDeck:()->Unit,initial:String="home",onClose: () -> Unit) {
    val context=LocalContext.current
    val store=remember{RecordsStore(context)}
    var sidebar by remember{mutableStateOf(store.sidebarVisible())}
    var tracks by remember{mutableStateOf(store.tracks())}
    var controller by remember{mutableStateOf<MediaController?>(null)}
    var snapshot by remember{mutableStateOf(RecordsContract.snapshot(null,"idle",0,-1))}
    var error by remember{mutableStateOf("")}
    var lyricText by remember{mutableStateOf("")}
    var lyricId by remember{mutableStateOf<String?>(null)}
    var reviewText by remember{mutableStateOf("")}
    var query by remember{mutableStateOf("")}
    var playlists by remember{mutableStateOf(store.playlists())}
    var playlistId by remember{mutableStateOf<String?>(null)}
    var playlistName by remember{mutableStateOf("")}
    var confirmDelete by remember{mutableStateOf(false)}
    fun editPlaylist(block:()->Unit){try{block();playlists=store.playlists();error=""}catch(e:Exception){error=e.message?:"歌单保存失败"}}
    val files=remember{RecordFiles(context.applicationContext,store)}
    val scope=rememberCoroutineScope()
    var reference by remember{mutableStateOf(false)}
    var locateReference by remember{mutableStateOf(false)}
    var busy by remember{mutableStateOf(false)}
    var queue by remember{mutableStateOf(emptyList<String>())}
    var shuffle by remember{mutableStateOf(false)}
    var repeatMode by remember{mutableIntStateOf(Player.REPEAT_MODE_OFF)}
    var volume by remember{mutableFloatStateOf(1f)}
    var line by remember{mutableStateOf("1")}
    var removeId by remember{mutableStateOf<String?>(null)}
    var deleteTrackId by remember{mutableStateOf<String?>(null)}
    val textFile=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()){uri->
        val id=lyricId
        if(id!=null&&uri!=null){
            busy=true
            scope.launch{
                try{
                    val text=withContext(Dispatchers.IO){files.readText(uri)}
                    if(lyricId==id){lyricText=text;line="1";error=""}
                }catch(e:Exception){error="无法读取，请选择 4 MB 以内的 UTF-8 或带字节序标记的 UTF-16 文本"}
                finally{busy=false}
            }
        }
    }
    fun importing(work:()->Unit){
        busy=true
        scope.launch{
            try{error="";withContext(Dispatchers.IO){work()}}
            catch(e:Exception){error=e.message?:"导入失败，请检查文件或重新定位"}
            finally{tracks=store.tracks();busy=false}
        }
    }
    val importer=rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()){uris->
        val link=reference
        importing{uris.forEach{files.importAudio(it,link)}}
    }
    var pending by remember{mutableStateOf<PendingCover?>(null)}
    val cover=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()){uri->
        val id=lyricId
        if(id!=null&&uri!=null)scope.launch{
            busy=true
            try{
                val image=withContext(Dispatchers.IO){files.preview(uri,2048)}
                if(lyricId==id){error="";pending=PendingCover(id,uri,image)}
            }catch(e:Exception){error=e.message?:"读取封面失败"}
            finally{busy=false}
        }
    }
    val locate=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()){uri->
        val old=tracks.find{it.id==lyricId}
        if(old!=null&&uri!=null){
            busy=true
            scope.launch{
                try{
                    val next=withContext(Dispatchers.IO){files.importAudio(uri,locateReference,old.id)}
                    controller?.let{c->
                        val index=(0 until c.mediaItemCount).firstOrNull{c.getMediaItemAt(it).mediaId==next.id}
                        if(index!=null){
                            val selected=c.currentMediaItemIndex==index
                            val position=if(selected)c.currentPosition.coerceIn(0L,next.duration_ms?:Long.MAX_VALUE) else 0L
                            if(selected)c.pause()
                            c.replaceMediaItem(index,recordItem(next))
                            if(selected){c.seekTo(index,position);c.prepare()}
                        }
                    }
                    error=""
                }catch(e:Exception){error=e.message?:"无法重新定位"}
                finally{tracks=store.tracks();busy=false}
            }
        }
    }
    DisposableEffect(store){
        val listener=android.content.SharedPreferences.OnSharedPreferenceChangeListener{_,key->
            if(key=="tracks")tracks=store.tracks()
        }
        store.preferences().registerOnSharedPreferenceChangeListener(listener)
        onDispose{store.preferences().unregisterOnSharedPreferenceChangeListener(listener)}
    }
    DisposableEffect(Unit){
        val future=MediaController.Builder(context,SessionToken(context,ComponentName(context,RecordsService::class.java))).buildAsync()
        var disposed=false
        future.addListener({if(!disposed)try{controller=future.get()}catch(e:Exception){error=e.message?:"播放器不可用"}},androidx.core.content.ContextCompat.getMainExecutor(context))
        onDispose{disposed=true;MediaController.releaseFuture(future)}
    }
    LaunchedEffect(controller,tracks){
        val c=controller?:return@LaunchedEffect
        while(true){
            val t=tracks.find{it.id==c.currentMediaItem?.mediaId}
            val state=when{c.playerError!=null->"error";t==null->"idle";c.playbackState==Player.STATE_ENDED->"ended";c.playbackState==Player.STATE_BUFFERING->"buffering";c.isPlaying->"playing";else->"paused"}
            snapshot=RecordsContract.snapshot(t,state,c.currentPosition,c.duration)
            queue=(0 until c.mediaItemCount).map{c.getMediaItemAt(it).mediaId}
            shuffle=c.shuffleModeEnabled;repeatMode=c.repeatMode;volume=c.volume
            delay(250)
        }
    }
    fun play(id:String,queue:List<RecordTrack> = tracks){
        val c=controller?:run{error="播放器未连接";return}
        val playable=queue.filter{it.uri.isNotBlank()}
        val i=playable.indexOfFirst{it.id==id};if(i<0){error="音频原件缺失，请重新定位";return}
        error=""
        c.setMediaItems(playable.map(::recordItem),i,0);c.prepare();c.play()
    }
    var page by remember{mutableStateOf(if(initial=="home")"home" else "full")}
    var sky by remember{mutableStateOf(store.sky())}
    val sleeve=sky.sleeve
    val accent=if(page=="full")sleeve.light else foam
    var showQueue by remember{mutableStateOf(initial=="queue")}
    var reviewId by remember{mutableStateOf<String?>(null)}
    var model by remember{mutableStateOf(false)}
    var adding by remember{mutableStateOf(false)}
    var settings by remember{mutableStateOf(false)}
    val current=tracks.find{it.id==snapshot.track_id}
    val list=playlists.firstOrNull{it.id==playlistId}
    val selected=tracks.find{it.id==lyricId}
    val mode=when{shuffle->"shuffle";repeatMode==Player.REPEAT_MODE_ALL->"all";repeatMode==Player.REPEAT_MODE_ONE->"one";else->"off"}
    val map=remember(tracks){tracks.associateBy{it.id}}
    fun edit(block:()->Unit){
        try{block();tracks=store.tracks();error=""}catch(e:Exception){error=e.message?:"保存失败"}
    }
    fun heart(t:RecordTrack)=edit{store.update(t.id){it.copy(favorite=!it.favorite)}}
    fun openList(p:RecordPlaylist){playlistId=p.id;playlistName=p.name;adding=false;page="list"}
    fun back(){
        error=""
        when{
            pending!=null->pending=null
            reviewId!=null->reviewId=null
            showQueue->{showQueue=false;if(initial=="queue")onClose()}
            page=="edit"->page="manage"
            page=="home"||initial!="home"->onClose()
            else->page="home"
        }
    }
    @Composable fun actions(t:RecordTrack) {
        RecordIcon(if(t.favorite)Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,if(t.favorite)"取消收藏" else "收藏"){heart(t)}
        RecordIcon(Icons.Rounded.ChatBubbleOutline,"曲评 · "+t.title){reviewId=t.id;reviewText=""}
    }
    @Composable fun controls()=PlaybackKeys(snapshot,controller,mode,accent,if(page=="full")sleeve.glow else fire){showQueue=true}
    @Composable fun heading(label:String,action:String,click:()->Unit){
        Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
            Text(label,Modifier.weight(1f),fontWeight=FontWeight.Bold,fontSize=19.sp)
            TextButton(onClick=click){Text(action)}
        }
    }
    @Composable fun top(){
        Surface(color=sea,contentColor=paper,shape=RoundedCornerShape(26.dp)){
            Column(Modifier.fillMaxWidth().padding(16.dp)){
                Row(verticalAlignment=Alignment.CenterVertically){
                    Box(Modifier.size(80.dp).clip(CircleShape)){
                        Disc(files,current,Modifier.fillMaxSize(),true)
                        // Keep the whole disc tappable.
                        Box(Modifier.matchParentSize().clickable(onClickLabel="打开全屏播放"){page="full"})
                    }
                    Column(Modifier.weight(1f).clickable{page="full"}.padding(start=14.dp)){
                        Text(when(snapshot.state){"playing"->"正在播放";"paused"->"已暂停";"ended"->"已播完";"buffering"->"缓冲中";"error"->"播放失败";else->"唱片机"},color=foam,fontSize=12.sp)
                        Text(current?.title?:"尚未选曲",Modifier.basicMarquee(iterations=Int.MAX_VALUE),fontSize=18.sp,fontWeight=FontWeight.Bold,maxLines=1)
                        Text(current?.artist.orEmpty(),fontSize=13.sp,color=paper.copy(.8f),maxLines=1,overflow=TextOverflow.Ellipsis)
                    }
                    RecordIcon(Icons.Rounded.Fullscreen,"全屏播放"){page="full"}
                }
                controls()
            }
        }
    }
    @Composable fun full(){
        BoxWithConstraints(Modifier.fillMaxSize()){
            val wide=maxWidth>maxHeight
            @Composable fun coverArt(modifier:Modifier){
                Box(modifier,contentAlignment=Alignment.Center){
                    Turntable(files,current,snapshot.state=="playing",sleeve)
                }
            }
            if(wide)Row(Modifier.fillMaxSize()){
                coverArt(Modifier.weight(1f).fillMaxHeight().padding(8.dp))
                RecordLyrics(current,snapshot,Modifier.weight(1f).fillMaxHeight(),accent)
            }else Column(Modifier.fillMaxSize()){
                coverArt(Modifier.weight(1.7f).fillMaxWidth().padding(vertical=8.dp))
                RecordLyrics(current,snapshot,Modifier.weight(1f).fillMaxWidth(),accent)
            }
        }
    }
    Dialog(onDismissRequest=::back,properties=DialogProperties(usePlatformDefaultWidth=false)){
        MaterialTheme(colorScheme=lightColorScheme(primary=sea,onPrimary=paper,surface=paper,onSurface=sea,onSurfaceVariant=muted,secondaryContainer=foam)){
            Surface(Modifier.fillMaxSize(),color=if(page=="full")sleeve.base else paper,contentColor=if(page=="full")paper else sea){
                if(page=="full")RecordBackdrop(sleeve)
                Column(Modifier.fillMaxSize().imePadding().padding(horizontal=14.dp)){
                    Row(Modifier.fillMaxWidth().heightIn(min=56.dp),verticalAlignment=Alignment.CenterVertically){
                        RecordIcon(Icons.Rounded.ArrowBack,"返回",onClick=::back)
                        Column(Modifier.weight(1f),horizontalAlignment=Alignment.CenterHorizontally){
                            Text(when(page){
                                "full"->current?.title?:"尚未选曲"
                                "manage"->"歌曲管理"
                                "edit"->"曲目信息"
                                "list"->"编辑歌单"
                                else->"唱片机"
                            },Modifier.basicMarquee(iterations=Int.MAX_VALUE),fontSize=18.sp,fontWeight=FontWeight.Bold,maxLines=1)
                            if(page=="full")Text(current?.artist.orEmpty(),fontSize=12.sp,color=accent,maxLines=1)
                        }
                        if(page=="home")RecordIcon(Icons.Rounded.Tune,"唱片机设置"){settings=true}
                        else if(page=="full"&&current!=null)RecordIcon(if(current.favorite)Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                            if(current.favorite)"取消收藏" else "收藏"){heart(current)}
                        else Spacer(Modifier.width(48.dp))
                    }
                    if(busy)LinearProgressIndicator(Modifier.fillMaxWidth())
                    if(error.isNotBlank()||snapshot.state=="error")Text(error.ifBlank{"音频无法播放，请检查原件"},color=if(page=="full")fire else Color(0xffa93d22))
                    when(page){
                        "full"->{
                            Box(Modifier.weight(1f)){full()}
                            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.Center){
                                current?.let{t->TextButton(onClick={reviewId=t.id;reviewText=""}){
                                    Icon(Icons.Rounded.ChatBubbleOutline,null,tint=accent)
                                    Text("  曲评  "+t.reviews.size,color=accent)
                                }}
                                SkyMenu(sky){sky=it;store.setSky(it)}
                            }
                            controls()
                            Spacer(Modifier.height(16.dp))
                        }
                        "home"->{
                            val fav=remember(tracks,model){tracks.filter{if(model)it.modelFavorites().isNotEmpty() else it.favorite}}
                            LazyColumn(Modifier.fillMaxSize(),contentPadding=PaddingValues(bottom=24.dp)){
                                item{top()}
                                item{heading("歌单","新建歌单"){editPlaylist{openList(store.savePlaylist(null,"新歌单",emptyList()))}}}
                                if(playlists.isEmpty())item{Text("把常听的歌放在一起。",color=muted,fontSize=14.sp)}
                                items(playlists,key={it.id}){p->
                                    Row(Modifier.fillMaxWidth().clickable{openList(p)}.padding(vertical=4.dp),verticalAlignment=Alignment.CenterVertically){
                                        Icon(Icons.Rounded.LibraryMusic,null,Modifier.padding(horizontal=10.dp),tint=muted)
                                        Column(Modifier.weight(1f)){
                                            Text(p.name,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
                                            Text("${p.track_ids.size} 首",fontSize=12.sp,color=muted)
                                        }
                                        RecordIcon(Icons.Rounded.PlayCircle,"播放歌单 · "+p.name,p.track_ids.isNotEmpty()){
                                            play(p.track_ids.first(),p.track_ids.mapNotNull{map[it]})
                                        }
                                    }
                                }
                                item{
                                    Row(Modifier.fillMaxWidth().padding(top=12.dp),verticalAlignment=Alignment.CenterVertically){
                                        Text("收藏",Modifier.weight(1f),fontWeight=FontWeight.Bold,fontSize=19.sp)
                                        FilterChip(!model,{model=false},{Text("我的")})
                                        Spacer(Modifier.width(6.dp))
                                        FilterChip(model,{model=true},{Text("模型")})
                                    }
                                }
                                if(fav.isEmpty())item{Text(if(model)"模型在曲评末行写下 #收藏 后，歌曲会出现在这里。" else "轻点歌曲旁的爱心收藏。",color=muted,fontSize=14.sp)}
                                items(fav){t->
                                    SongRow(files,t,t.id==current?.id,{play(t.id,fav)}){actions(t)}
                                    if(model)Text(t.modelFavorites().joinToString(" · "),fontSize=12.sp,color=muted)
                                }
                                item{
                                    Spacer(Modifier.height(18.dp))
                                    Surface(onClick={page="manage"},color=shell,shape=RoundedCornerShape(18.dp)){
                                        Row(Modifier.fillMaxWidth().padding(16.dp),verticalAlignment=Alignment.CenterVertically){
                                            Icon(Icons.Rounded.AudioFile,null)
                                            Text("歌曲管理",Modifier.weight(1f).padding(horizontal=12.dp),fontWeight=FontWeight.Bold)
                                            Text("${tracks.size} 首",color=muted)
                                            Icon(Icons.Rounded.ChevronRight,null)
                                        }
                                    }
                                }
                            }
                        }
                        "manage"->{
                            val results=remember(tracks,query){tracks.filter{t->t.title.contains(query,true)||t.artist.contains(query,true)||t.reviews.any{it.body.contains(query,true)}}}
                            Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                                Button(onClick={reference=false;importer.launch(arrayOf("audio/*"))},enabled=!busy){Text("导入歌曲")}
                                TextButton(onClick={reference=true;importer.launch(arrayOf("audio/*"))},enabled=!busy){Text("引用原件")}
                            }
                            RecordField(query,"搜索歌名、艺人或曲评"){query=it}
                            LazyColumn(Modifier.weight(1f)){
                                if(results.isEmpty())item{Text("没有匹配的歌曲",Modifier.padding(18.dp))}
                                items(results,key={it.id}){t->
                                    SongRow(files,t,t.id==current?.id,{play(t.id,results)}){
                                        actions(t)
                                        RecordIcon(Icons.Rounded.Edit,"编辑 · "+t.title){
                                            lyricId=t.id;lyricText=RecordsContract.editable(t);line="1";page="edit"
                                        }
                                    }
                                }
                            }
                        }
                        "list"->if(list!=null){
                            val songs=list.track_ids.mapNotNull{map[it]}
                            RecordField(playlistName,"歌单名称"){playlistName=it.take(100)}
                            Row{
                                TextButton(onClick={editPlaylist{store.savePlaylist(list.id,playlistName,list.track_ids)}}){Text("保存名称")}
                                TextButton(onClick={adding=!adding}){Text(if(adding)"完成添加" else "添加歌曲")}
                                RecordIcon(Icons.Rounded.DeleteOutline,"删除歌单"){confirmDelete=true}
                            }
                            LazyColumn(Modifier.weight(1f)){
                                itemsIndexed(if(adding)tracks else songs,key={_,t->t.id}){i,t->
                                    SongRow(files,t,t.id==current?.id,{play(t.id,if(adding)tracks else songs)}){
                                        if(adding){
                                            val included=t.id in list.track_ids
                                            RecordIcon(if(included)Icons.Rounded.Check else Icons.Rounded.Add,"加入歌单",!included){
                                                editPlaylist{store.savePlaylist(list.id,list.name,list.track_ids+t.id)}
                                            }
                                        }else{
                                            fun move(delta:Int)=editPlaylist{
                                                val ids=list.track_ids.toMutableList();java.util.Collections.swap(ids,i,i+delta)
                                                store.savePlaylist(list.id,list.name,ids)
                                            }
                                            RecordIcon(Icons.Rounded.ArrowUpward,"上移",i>0){move(-1)}
                                            RecordIcon(Icons.Rounded.ArrowDownward,"下移",i<songs.lastIndex){move(1)}
                                            RecordIcon(Icons.Rounded.RemoveCircleOutline,"从歌单移除"){removeId=t.id}
                                        }
                                    }
                                }
                            }
                        }
                        "edit"->if(selected!=null)key(selected.id){
                            val t=selected
                            var title by remember{mutableStateOf(t.title)}
                            var artist by remember{mutableStateOf(t.artist)}
                            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(bottom=24.dp),verticalArrangement=Arrangement.spacedBy(10.dp)){
                                Row(verticalAlignment=Alignment.CenterVertically){
                                    Disc(files,t,Modifier.size(76.dp),true)
                                    TextButton(enabled=!busy,onClick={cover.launch(arrayOf("image/jpeg","image/png","image/webp"))}){Text(if(t.cover==null)"上传封面" else "更换封面")}
                                    RecordIcon(Icons.Rounded.PlayCircle,"播放此曲"){play(t.id)}
                                }
                                RecordField(title,"曲名"){title=it.take(200)}
                                RecordField(artist,"艺人"){artist=it.take(200)}
                                Button(enabled=title.isNotBlank()&&(title.trim()!=t.title||artist.trim()!=t.artist),onClick={edit{
                                    store.update(t.id){it.copy(title=title.trim(),artist=artist.trim())}
                                    val row=store.tracks().first{it.id==t.id}
                                    val i=queue.indexOf(t.id)
                                    if(i>=0)controller?.replaceMediaItem(i,recordItem(row))
                                }}){Text("保存信息")}
                                heading("歌词","导入 LRC / TXT"){textFile.launch(arrayOf("*/*"))}
                                RecordField(lyricText,"歌词或纯文本",false){lyricText=it}
                                RecordField(line,"要打点的行号"){line=it.filter(Char::isDigit).take(6)}
                                TextButton(enabled=current?.id==t.id&&(snapshot.duration_ms?:0)>0,onClick={edit{
                                    val index=(line.toIntOrNull()?:0)-1
                                    lyricText=RecordsContract.stampLine(lyricText,index,requireNotNull(controller).currentPosition)
                                    line=(index+2).toString()
                                }}){Text("本行对齐当前时间 · "+recordTime(if(current?.id==t.id)snapshot.position_ms else null))}
                                Button(enabled=!busy&&lyricText!=remember(t){RecordsContract.editable(t)},onClick={edit{store.saveLyrics(t.id,lyricText)}}){Text("保存歌词")}
                                if(!t.uri.startsWith("asset:")){
                                    Text(if(t.uri.isBlank())"原件缺失，请重新定位" else if(t.uri.startsWith("content:"))"引用原件" else "本机副本",color=muted)
                                    TextButton(enabled=!busy,onClick={locateReference=false;locate.launch(arrayOf("audio/*"))}){Text("重新定位 · 保存副本")}
                                    TextButton(enabled=!busy,onClick={locateReference=true;locate.launch(arrayOf("audio/*"))}){Text("重新定位 · 引用原件")}
                                    TextButton(enabled=!busy,onClick={deleteTrackId=t.id}){Text("删除曲目",color=Color(0xffa93d22))}
                                }
                            }
                        }
                    }
                    if(page in listOf("edit","manage","list")){
                        Surface(color=sea,contentColor=paper,shape=RoundedCornerShape(18.dp)){
                            Column(Modifier.padding(horizontal=12.dp,vertical=6.dp)){controls()}
                        }
                    }
                }
            }
            val frame=pending
            if(frame!=null)Dialog(onDismissRequest={pending=null}){
                Surface(shape=RoundedCornerShape(24.dp),modifier=Modifier.fillMaxWidth().heightIn(max=540.dp)){
                    CoverEditor(frame.bitmap,{crop->pending=null;importing{files.setCover(frame.id,frame.uri,crop)}},{pending=null})
                }
            }
            if(settings)AlertDialog(onDismissRequest={settings=false},title={Text("唱片机设置")},text={
                Column{
                    Row(verticalAlignment=Alignment.CenterVertically){
                        Text("侧栏显示",Modifier.weight(1f))
                        Switch(sidebar,{sidebar=it;store.setSidebarVisible(it)})
                    }
                    Text("音量")
                    Slider(volume,{controller?.volume=it;volume=it})
                    TextButton(onClick={settings=false;onOpenDeck()}){Text("打开光碟机")}
                }
            },confirmButton={TextButton(onClick={settings=false}){Text("完成")}})
            if(showQueue)ModalBottomSheet(onDismissRequest={back()},containerColor=paper){
                Column(Modifier.padding(horizontal=16.dp).navigationBarsPadding()){
                    heading("当前播放 · "+queue.size,"收起",::back)
                    val queueState=rememberLazyListState()
                    LaunchedEffect(showQueue,queue.isEmpty()){queueState.scrollToItem(queue.indexOf(current?.id).coerceAtLeast(0))}
                    LazyColumn(Modifier.fillMaxWidth().heightIn(max=440.dp),state=queueState){
                        items(queue,key={it}){id->map[id]?.let{t->
                            SongRow(files,t,current?.id==id,{
                                val i=queue.indexOf(id)
                                controller?.let{if(i>=0){it.seekToDefaultPosition(i);it.prepare();it.play()}}
                            }){
                                RecordIcon(Icons.Rounded.ChatBubbleOutline,"曲评 · "+t.title){reviewId=id;reviewText=""}
                                RecordIcon(Icons.Rounded.RemoveCircleOutline,"移出队列",current?.id!=id){controller?.removeMediaItem(queue.indexOf(id))}
                            }
                        }}
                    }
                }
            }
            reviewId?.let{map[it]}?.let{t->
                AlertDialog(onDismissRequest={reviewId=null},title={Text(t.title,maxLines=2,overflow=TextOverflow.Ellipsis)},text={
                    Column(Modifier.verticalScroll(rememberScrollState())){
                        RecordField(reviewText,"写曲评",false){reviewText=it.take(4000)}
                        TextButton(onClick={edit{store.addReview(t.id,reviewText);reviewText=""}},enabled=reviewText.isNotBlank()){Text("保存曲评")}
                        if(t.reviews.isEmpty())Text("还没有曲评",color=muted)
                        for(r in t.reviews.asReversed()){
                            Text((r.model_version?:if(r.author=="owner")"我" else r.author)+" · "+r.created_at.take(10),color=muted,fontSize=12.sp)
                            Text(r.body,Modifier.padding(bottom=14.dp))
                        }
                    }
                },confirmButton={TextButton(onClick={reviewId=null}){Text("收起")}})
            }
        }
    }
    deleteTrackId?.let{id->
        AlertDialog(onDismissRequest={deleteTrackId=null},title={Text("删除这首本地曲目？")},
            text={Text("将移除本机副本或引用、封面、歌词、曲评和歌单中的关联。外部原文件会保留。")},
            confirmButton={TextButton(onClick={
                deleteTrackId=null
                try{
                    val cleared=files.deleteTrack(id)
                    LivePlayback.player?.let{player->
                        if(player.currentMediaItem?.mediaId==id)player.pause()
                        for(i in player.mediaItemCount-1 downTo 0){
                            if(player.getMediaItemAt(i).mediaId==id)player.removeMediaItem(i)
                        }
                    }
                    if(lyricId==id){lyricId=null;page="manage";lyricText="";reviewText=""}
                    error=if(cleared)"" else "曲目已移除，部分本地文件未能清理"
                }catch(e:Exception){error=e.message?:"删除失败"}
                finally{tracks=store.tracks();playlists=store.playlists()}
            }){Text("删除")}},dismissButton={TextButton(onClick={deleteTrackId=null}){Text("取消")}})
    }
    removeId?.let{id->
        AlertDialog(onDismissRequest={removeId=null},title={Text("从歌单移除这首歌？")},text={Text("保留曲库原件与当前队列。")},
            confirmButton={TextButton(onClick={
                playlists.find{it.id==playlistId}?.let{p->editPlaylist{store.savePlaylist(p.id,p.name,p.track_ids.filterNot{it==id})}}
                removeId=null
            }){Text("移除")}},dismissButton={TextButton(onClick={removeId=null}){Text("取消")}})
    }
    if(confirmDelete)AlertDialog(onDismissRequest={confirmDelete=false},title={Text("删除歌单？")},text={Text("曲目和曲评将保留。")},confirmButton={TextButton(onClick={editPlaylist{store.deletePlaylist(requireNotNull(playlistId));playlistId=null;page="home"};confirmDelete=false}){Text("删除")}},dismissButton={TextButton(onClick={confirmDelete=false}){Text("取消")}})
}
