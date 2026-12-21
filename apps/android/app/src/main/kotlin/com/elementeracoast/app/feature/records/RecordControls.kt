package com.elementeracoast.app.feature.records

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.Alignment
import androidx.compose.ui.BiasAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.media3.common.Player
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.Locale

internal val sea=Color(0xff183743)
internal val foam=Color(0xffb2ecda)
internal val fire=Color(0xffff9466)
internal val paper=Color(0xfffaf6ec)
internal val muted=Color(0xff516d72)
internal val shell=Color(0xffebe9dc)

internal data class Sleeve(val top:Color,val base:Color,val glow:Color,val light:Color)
internal val RecordSky.sleeve get()=when(this){
    RecordSky.Rose->Sleeve(Color(0xff783e52),Color(0xff351f32),Color(0xffffc49e),Color(0xffffe4d5))
    RecordSky.Amber->Sleeve(Color(0xff844734),Color(0xff291923),Color(0xffffb460),Color(0xffffe4bc))
    RecordSky.Lunar->Sleeve(Color(0xff544369),Color(0xff201c39),Color(0xffc4afff),Color(0xffede0ff))
    RecordSky.Night->Sleeve(Color(0xff283f69),Color(0xff10172e),Color(0xff86ccff),Color(0xffd2edff))
}
@Composable internal fun RecordBackdrop(colors:Sleeve){
    Canvas(Modifier.fillMaxSize()){
        drawRect(Brush.linearGradient(listOf(colors.top,colors.base),end=Offset(size.width*.55f,size.height*.84f)))
        fun glow(x:Float,y:Float,c:Color,r:Float){
            drawRect(Brush.radialGradient(listOf(c,c.copy(alpha=0f)),Offset(size.width*x,size.height*y),size.maxDimension*r))
        }
        glow(.42f,.31f,colors.glow.copy(alpha=.27f),.44f)
        glow(.96f,.87f,colors.top.copy(alpha=.55f),.47f)
        for(i in 0..27){
            val x=(13+i*37)%100/100f
            if(x<.19f||x>.81f)drawCircle(paper.copy(alpha=.35f+.16f*(i%3)),(.6f+.35f*(i%3)).dp.toPx(),Offset(x*size.width,(11+i*23)%58/100f*size.height))
        }
    }
}

@Composable internal fun SkyMenu(current:RecordSky,pick:(RecordSky)->Unit){
    var open by remember{mutableStateOf(false)}
    Box{
        TextButton(onClick={open=true}){Text("背景",color=current.sleeve.light)}
        DropdownMenu(expanded=open,onDismissRequest={open=false}){
            RecordSky.values().forEach{sky->
                val c=sky.sleeve
                DropdownMenuItem(text={Text(sky.title)},leadingIcon={
                    Box(Modifier.size(28.dp).clip(CircleShape).background(Brush.linearGradient(listOf(c.glow,c.top,c.base))))
                },trailingIcon={if(current==sky)Icon(Icons.Rounded.Check,"当前背景")},onClick={pick(sky);open=false})
            }
        }
    }
}

@Composable internal fun Turntable(files:RecordFiles,track:RecordTrack?,playing:Boolean,colors:Sleeve){
    val angle=remember(track?.id){mutableFloatStateOf(0f)}
    LaunchedEffect(playing,track?.id){
        if(!playing || !android.animation.ValueAnimator.areAnimatorsEnabled())return@LaunchedEffect
        var last=withFrameNanos{it}
        while(true)withFrameNanos{now->
            angle.floatValue=(angle.floatValue+(now-last).coerceAtMost(100_000_000L)*360f/24_000_000_000f)%360f
            last=now
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize(),contentAlignment=Alignment.Center){
        val diameter=minOf(maxWidth,maxHeight,410.dp)*.96f
        Box(Modifier.size(diameter).clip(CircleShape)
            .background(Brush.sweepGradient(listOf(colors.base,colors.light.copy(.46f),colors.top,colors.light.copy(.36f),colors.base)))
            .border(1.dp,paper.copy(.23f),CircleShape).padding(5.dp)
            .border(1.dp,paper.copy(.44f),CircleShape).padding(6.dp)){
            Disc(files,track,Modifier.fillMaxSize().graphicsLayer{rotationZ=angle.floatValue},true,colors.base)
        }
    }
}

internal fun recordTime(ms:Long?)=if(ms==null||ms<0L)"–:––" else
    String.format(Locale.ROOT,"%d:%02d",ms/60000,ms/1000%60)

@Composable internal fun RecordIcon(icon:ImageVector,label:String,enabled:Boolean=true,onClick:()->Unit){
    IconButton(enabled=enabled,onClick=onClick){Icon(icon,label,Modifier.size(25.dp))}
}

@Composable internal fun RecordField(text:String,label:String,single:Boolean=true,change:(String)->Unit){
    TextField(text,change,Modifier.fillMaxWidth(),label={Text(label)},singleLine=single,
        minLines=if(single)1 else 4,maxLines=if(single)1 else 10,shape=RoundedCornerShape(16.dp),
        colors=TextFieldDefaults.colors(focusedContainerColor=shell,unfocusedContainerColor=shell,
            focusedTextColor=sea,unfocusedTextColor=sea,focusedLabelColor=sea,unfocusedLabelColor=muted,
            focusedIndicatorColor=Color.Transparent,unfocusedIndicatorColor=Color.Transparent,cursorColor=sea))
}

@Composable internal fun RecordImage(bitmap:android.graphics.Bitmap,crop:CoverCrop) {
    Box(Modifier.fillMaxSize().clip(androidx.compose.ui.graphics.RectangleShape)){
        Image(bitmap.asImageBitmap(),null,Modifier.fillMaxSize().graphicsLayer{
            transformOrigin=TransformOrigin(crop.x,crop.y)
            scaleX=crop.zoom;scaleY=crop.zoom
        },alignment=BiasAlignment(crop.x*2-1,crop.y*2-1),contentScale=ContentScale.Crop,filterQuality=FilterQuality.High)
    }
}

@Composable internal fun CoverEditor(bitmap:android.graphics.Bitmap,submit:(CoverCrop)->Unit,cancel:()->Unit){
    var crop by remember(bitmap){mutableStateOf(CoverCrop())}
    Column(Modifier.fillMaxWidth().padding(16.dp),horizontalAlignment=Alignment.CenterHorizontally){
        Text("拖动图片选择封面",fontWeight=FontWeight.Bold,fontSize=18.sp)
        Spacer(Modifier.height(16.dp))
        Box(Modifier.weight(1f).fillMaxWidth(),contentAlignment=Alignment.Center){
            Box(Modifier.aspectRatio(1f).border(2.dp,foam).semantics{contentDescription="封面取景框"}
                .pointerInput(bitmap){detectDragGestures{change,delta->
                    change.consume()
                    crop=crop.drag(bitmap.width,bitmap.height,size.width.toFloat(),delta.x,delta.y)
                }}){
                RecordImage(bitmap,crop)
                Box(Modifier.fillMaxSize().border(2.dp,foam))
            }
        }
        Row(verticalAlignment=Alignment.CenterVertically){
            Icon(Icons.Rounded.ZoomOut,null)
            Slider(crop.zoom,{crop=crop.copy(zoom=it)},Modifier.weight(1f).semantics{contentDescription="缩放封面"},valueRange=1f..4f)
            Icon(Icons.Rounded.ZoomIn,null)
        }
        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween){
            TextButton(onClick=cancel){Text("取消")}
            Button(onClick={submit(crop)}){Text("确认封面")}
        }
    }
}

@Composable internal fun Disc(files:RecordFiles,track:RecordTrack?,modifier:Modifier,large:Boolean=false,hub:Color=sea){
    val name=track?.cover
    val bitmap by produceState<android.graphics.Bitmap?>(null,name,large){
        value=null
        if(name!=null)value=withContext(Dispatchers.IO){runCatching{files.bitmap(name,if(large)2048 else 192)}.getOrNull()}
    }
    val silver=Brush.sweepGradient(listOf(Color(0xffa9c8c9),paper,Color(0xffbcd7d7),Color(0xffffdfbc),foam,Color(0xffa9c8c9)))
    Box(modifier.clip(CircleShape).background(silver).border(1.dp,Color.White.copy(alpha=.5f),CircleShape),contentAlignment=Alignment.Center){
        val art=bitmap
        if(art!=null)RecordImage(art,track?.crop?:CoverCrop())
        Box(Modifier.fillMaxWidth(.15f).aspectRatio(1f).clip(CircleShape).background(hub).border(2.dp,paper.copy(.8f),CircleShape))
    }
}

@Composable internal fun SongRow(files:RecordFiles,t:RecordTrack,current:Boolean,play:()->Unit,actions:@Composable RowScope.()->Unit){
    Row(Modifier.fillMaxWidth().heightIn(min=66.dp).clip(RoundedCornerShape(14.dp))
        .background(if(current)foam.copy(.36f)else Color.Transparent),verticalAlignment=Alignment.CenterVertically){
        Row(Modifier.weight(1f).clickable(onClick=play).padding(8.dp),verticalAlignment=Alignment.CenterVertically){
            Disc(files,t,Modifier.size(44.dp))
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)){
                Text(t.title,maxLines=1,overflow=TextOverflow.Ellipsis,fontWeight=FontWeight.SemiBold,fontSize=15.sp)
                Text(listOf(t.artist,if(t.uri.isBlank())"原件缺失" else recordTime(t.duration_ms)).filter{it.isNotBlank()}.joinToString(" · "),
                    color=muted,maxLines=1,overflow=TextOverflow.Ellipsis,fontSize=12.sp)
            }
        }
        actions()
    }
}

@Composable internal fun RecordLyrics(t:RecordTrack?,s:PlaybackSnapshot,modifier:Modifier,foam:Color=Color(0xffb2ecda)){
    key(t?.id,t?.lyrics_kind){
        if(t==null || t.lyrics_kind!="timed"){
            Box(modifier,contentAlignment=Alignment.Center){
                Text(t?.lyrics_text?.takeIf{it.isNotBlank()}?:if(t?.id=="daisy-bell-electronic-v1")"纯音乐" else "未上传歌词",
                    Modifier.verticalScroll(rememberScrollState()).padding(8.dp),textAlign=TextAlign.Center,color=foam,lineHeight=28.sp)
            }
        }else BoxWithConstraints(modifier){
            val list=rememberLazyListState()
            val index=t.lyrics.indexOfLast{it.at_ms<=(s.position_ms?:0L)}
            LaunchedEffect(index){if(index>=0)list.animateScrollToItem(index)}
            LazyColumn(Modifier.fillMaxSize(),state=list,contentPadding=PaddingValues(vertical=(maxHeight/2-18.dp).coerceAtLeast(0.dp))){
                itemsIndexed(t.lyrics){i,row->
                    Text(row.text,Modifier.fillMaxWidth().padding(vertical=6.dp),textAlign=TextAlign.Center,
                        color=if(i==index)foam else paper.copy(.65f),fontWeight=if(i==index)FontWeight.Bold else FontWeight.Normal,
                        fontSize=if(i==index)18.sp else 15.sp,lineHeight=24.sp)
                }
            }
        }
    }
}

@Composable internal fun PlaybackKeys(s:PlaybackSnapshot,c:Player?,mode:String,foam:Color=Color(0xffb2ecda),fire:Color=Color(0xffff9466),openQueue:()->Unit){
    val duration=s.duration_ms?:0L
    var dragging by remember(s.track_id){mutableStateOf<Long?>(null)}
    val position=(dragging?:s.position_ms?:0).coerceIn(0,duration.coerceAtLeast(0))
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
        Text(recordTime(position),fontSize=11.sp,color=foam)
        Slider(position.toFloat(),{dragging=it.toLong()},Modifier.weight(1f).semantics{contentDescription="播放进度"},
            enabled=c!=null&&duration>0,valueRange=0f..duration.coerceAtLeast(1).toFloat(),
            onValueChangeFinished={dragging?.let{c?.seekTo(it)};dragging=null},
            colors=SliderDefaults.colors(thumbColor=fire,activeTrackColor=fire,inactiveTrackColor=muted))
        Text(recordTime(s.duration_ms),fontSize=11.sp,color=foam)
    }
    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically){
        val (icon,label)=when(mode){
            "shuffle"->Icons.Rounded.Shuffle to "随机播放"
            "one"->Icons.Rounded.RepeatOne to "单曲循环"
            "all"->Icons.Rounded.Repeat to "列表循环"
            else->Icons.Rounded.FormatListNumbered to "顺序播放"
        }
        RecordIcon(icon,label,c!=null){c?.cycleRecordMode()}
        RecordIcon(Icons.Rounded.SkipPrevious,"上一首",c?.hasPreviousMediaItem()==true){c?.seekToPreviousMediaItem()}
        val active=s.state=="playing"||s.state=="buffering"&&c?.playWhenReady==true
        FilledIconButton(modifier=Modifier.size(56.dp),enabled=c?.currentMediaItem!=null,colors=IconButtonDefaults.filledIconButtonColors(containerColor=fire,contentColor=sea),
            onClick={c?.let{
                if(active)it.pause() else {
                    if(it.playbackState==Player.STATE_IDLE)it.prepare()
                    if(it.playbackState==Player.STATE_ENDED)it.seekTo(0L)
                    it.play()
                }
            }}){
            Icon(if(active)Icons.Rounded.Pause else Icons.Rounded.PlayArrow,if(active)"暂停" else "播放",Modifier.size(32.dp))
        }
        RecordIcon(Icons.Rounded.SkipNext,"下一首",c?.hasNextMediaItem()==true){c?.seekToNextMediaItem()}
        RecordIcon(Icons.Rounded.QueueMusic,"当前播放",onClick=openQueue)
    }
}
