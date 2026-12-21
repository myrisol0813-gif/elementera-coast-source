package com.elementeracoast.app.feature.records

import android.content.Context
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import com.elementeracoast.app.core.local.*
import java.io.File
import java.io.InputStream
import java.util.UUID
import java.util.zip.ZipFile
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*

@Serializable internal data class RecordAsset(val hash:String,val mime:String,val crop:CoverCrop?=null)
@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
@Serializable internal data class ArchiveTrack(
    val id:String,val title:String,val artist:String,val version:String,val lyrics_kind:String,
    val lyrics:List<LyricLine>,val lyrics_text:String,val reviews:List<RecordReview>,
    val builtin:Boolean,val duration_ms:Long?,val cover:RecordAsset?,val audio:RecordAsset?,
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER) val favorite:Boolean=false
)
@Serializable internal data class RecordSettings(
    val queue:List<String>,val current:String?,val position_ms:Long,val volume:Float,
    val repeat:String,val shuffle:Boolean,val sidebar:Boolean,val seen:Boolean,val sky:String?=null
)
@Serializable internal data class ArchiveLibrary(
    val schema:Int,val tracks:List<ArchiveTrack>,val playlists:List<RecordPlaylist>,val settings:RecordSettings
)
@Serializable internal data class RecordEnvelope(val kind:String,val data:ArchiveLibrary)

internal class RecordArchive(private val context:Context){
    companion object {
        const val ID="device-records-v1"
        private const val MAX=3L*1024*1024*1024
        private val modes=listOf("off","one","all")
        private val key=Regex("[a-zA-Z0-9_.:-]{1,160}")
        private val json=Json{encodeDefaults=true}
        fun describe(input:InputStream):ArchiveV2Object {
            val hashes=mutableListOf<String>()
            var size=0L
            val b=ByteArray(ArchiveV2Chunks.CHUNK_BYTES)
            while(true){
                var used=0
                while(used<b.size){
                    val n=input.read(b,used,b.size-used)
                    if(n<0)break
                    require(n>0)
                    used+=n
                }
                if(used==0)break
                size+=used
                require(size<=MAX)
                hashes+=ArchiveV2Chunks.digest(if(used==b.size)b else b.copyOf(used))
            }
            return ArchiveV2Object(size,hashes,ArchiveV2Chunks.fingerprint(size,hashes))
        }
        fun validate(data:ArchiveLibrary){
            val ids=data.tracks.map{it.id}.toSet()
            require(data.schema==1&&ids.size==data.tracks.size&&ids.all(key::matches))
            fun queue(q:List<String>)=q.distinct().size==q.size&&ids.containsAll(q)
            val v=data.settings
            require(queue(v.queue)&&(v.current==null||v.current in v.queue)&&v.position_ms>=0&&v.volume in 0f..1f&&v.repeat in modes)
            require(data.playlists.distinctBy{it.id}.size==data.playlists.size)
            for(p in data.playlists)require(key.matches(p.id)&&p.name.isNotBlank()&&p.name.length<=100&&queue(p.track_ids))
            for(t in data.tracks){
                require(t.title.isNotBlank()&&t.title.length<=240&&t.artist.length<=200&&t.version.length<=100)
                require(t.lyrics_kind in setOf("plain","none","timed")&&(t.lyrics_kind=="timed")==t.lyrics.isNotEmpty()&&t.lyrics_text.length<=1000000)
                require(t.lyrics.all{it.at_ms>=0&&it.text.length<=100000}&&t.lyrics.zipWithNext().all{it.first.at_ms<=it.second.at_ms})
                require(t.reviews.distinctBy{it.id}.size==t.reviews.size)
                for(r in t.reviews){
                    require(key.matches(r.id)&&r.track_id==t.id&&r.author.length<=160&&r.body.length in 1..4000&&(r.model_version?.length?:0)<=200)
                    java.time.Instant.parse(r.created_at)
                }
                require(!t.builtin||t.audio==null)
                require(t.cover==null||t.cover.mime in setOf("image/png","image/jpeg","image/webp"))
                require(t.audio==null||Regex("audio/[a-zA-Z0-9.+_-]+|application/ogg").matches(t.audio.mime))
            }
        }
    }
    private val store=RecordsStore(context)
    private val root=File(context.filesDir,"records")
    private val prefs=store.preferences()
    private fun owned(name:String):File{
        require(Regex("[a-f0-9-]{36}").matches(name))
        return File(root,name)
    }
    private fun coverMime(file:File):String{
        val info=BitmapFactory.Options().apply{inJustDecodeBounds=true}
        BitmapFactory.decodeFile(file.path,info)
        require(file.length() in 1..8388608L&&info.outWidth>0&&info.outHeight>0&&info.outWidth.toLong()*info.outHeight<=24000000)
        return requireNotNull(info.outMimeType)
    }
    private fun audioMime(file:File):String{
        val probe=MediaMetadataRetriever()
        try{
            probe.setDataSource(file.path)
            require(probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO)=="yes")
            return when(val m=probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_MIMETYPE)){
                "audio/x-wav"->"audio/wav"
                "video/mp4"->"audio/mp4"
                else->m?.takeIf{it.startsWith("audio/")} ?:"audio/unknown"
            }
        }finally{probe.release()}
    }
    // Stream verified V2 objects; the temporary ZIP never includes a URI or a grant.
    fun append(source:File,m:ArchiveV2Manifest,output:File,includeAudio:Boolean):ArchiveV2Manifest {
        val objects=m.objects.associateBy{it.objectSha256}.toMutableMap()
        val media=linkedSetOf<String>()
        ArchiveV2ZipWriter(output.outputStream()).use{out->
            ZipFile(source).use{zip->
                for(d in m.objects)zip.getInputStream(zip.getEntry(ArchiveV2Chunks.path(d))).use{out.objectEntry(d,it)}
            }
            fun add(open:()->InputStream):String{
                val d=open().use(::describe)
                if(objects.put(d.objectSha256,d)==null)open().use{out.objectEntry(d,it)}
                return d.objectSha256
            }
            val tracks=store.tracks().map{t->
                val builtin=t.uri.startsWith("asset:")
                val cover=t.cover?.let{val file=owned(it);RecordAsset(add{file.inputStream()}.also{hash->media.add(hash)},coverMime(file),t.crop)}
                val audio=if(!includeAudio||builtin)null else {
                    require(t.uri.isNotBlank()){"音频缺失，请重新定位或取消附带原件"}
                    val uri=Uri.parse(t.uri)
                    val mime=if(uri.scheme=="file")audioMime(File(requireNotNull(uri.path))) else context.contentResolver.getType(uri)?:"audio/unknown"
                    val hash=add{requireNotNull(context.contentResolver.openInputStream(uri)){"请重新定位音频原件"}}
                    media.add(hash);RecordAsset(hash,mime)
                }
                ArchiveTrack(t.id,t.title,t.artist,t.version,t.lyrics_kind,t.lyrics,t.lyrics_text,t.reviews,builtin,t.duration_ms,cover,audio,t.favorite)
            }
            val q=store.savedQueue()
            val last=store.lastId()?.takeIf{it in q}
            val settings=RecordSettings(q,last?:q.firstOrNull(),if(last!=null)store.lastPosition() else 0L,prefs.getFloat("volume",1f),
                modes[prefs.getInt("repeat",0)],prefs.getBoolean("shuffle",false),store.sidebarVisible(),prefs.getBoolean("seen",false),store.sky().id)
            val library=ArchiveLibrary(1,tracks,store.playlists(),settings)
            validate(library)
            val data=json.encodeToString(RecordEnvelope("device_records",library)).encodeToByteArray()
            require(data.size<=16001000)
            val row=ArchiveV2Record("appearance",ID,add{data.inputStream()},media.toList(),emptyList())
            val result=m.copy(objects=objects.values.toList(),records=m.records+row,modules=m.modules.map{
                if(it.module=="appearance")it.copy(coverage="partial",count=it.count+1)else it
            })
            ArchiveV2Manifests.validate(result);out.finish(result)
            return result
        }
    }
    fun restore(m:ArchiveV2Manifest,stage:ArchiveV2Stage,commit:Boolean):JsonObject {
        require(m.applicationId==context.packageName)
        val row=m.records.single{it.module=="appearance"&&it.id==ID}
        require(row.dependencies.isEmpty())
        val objects=m.objects.associateBy{it.objectSha256}
        val file=stage.verify(objects.getValue(row.recordObject),16001000)
        val input=json.decodeFromString<RecordEnvelope>(file.readText())
        require(input.kind=="device_records")
        val library=input.data
        validate(library)
        val content=library.tracks.flatMap{listOfNotNull(it.cover,it.audio)}.map{it.hash}.toSet()
        require(content==row.mediaObjects.toSet())
        val originals=store.tracks()
        val tracks=originals.associateBy{it.id}.toMutableMap()
        val existingLists=store.playlists()
        val lists=existingLists.associateBy{it.id}.toMutableMap()
        val copies=mutableMapOf<String,File>()
        fun resolve(asset:RecordAsset,cover:Boolean,existing:String?):String {
            val original=stage.verify(objects.getValue(asset.hash),if(cover)8388608 else MAX)
            if(cover)require(coverMime(original)==asset.mime)else audioMime(original)
            if(!existing.isNullOrBlank()){
                val source=if(cover)owned(existing).inputStream() else requireNotNull(context.contentResolver.openInputStream(Uri.parse(existing)))
                require(source.use(::describe).objectSha256==asset.hash){"媒体冲突，未覆盖"}
                return existing
            }
            val name=UUID.randomUUID().toString()
            copies[name]=original
            return if(cover)name else Uri.fromFile(owned(name)).toString()
        }
        for(t in library.tracks){
            val previous=tracks[t.id]
            require((previous?.uri?.startsWith("asset:")==true)==t.builtin)
            val reviews=previous?.reviews.orEmpty().associateBy{it.id}.toMutableMap()
            for(r in t.reviews){require(reviews[r.id]?.let{it==r}!=false){"曲评冲突"};reviews[r.id]=r}
            val freshBuiltin=t.builtin&&store.pristine(t.id)
            if(previous!=null&&!freshBuiltin)require(previous.title==t.title&&previous.artist==t.artist&&previous.version==t.version&&
                previous.lyrics==t.lyrics&&previous.lyrics_text==t.lyrics_text&&previous.lyrics_kind==t.lyrics_kind){"曲目资料冲突，未覆盖"}
            val audio=t.audio?.let{resolve(it,false,previous?.uri)}?:previous?.uri.orEmpty()
            val cover=t.cover?.let{resolve(it,true,previous?.cover)}?:previous?.cover
            if(previous?.cover!=null && t.cover!=null)require((previous.crop?:CoverCrop())==(t.cover.crop?:CoverCrop())){"封面取景冲突，未覆盖"}
            tracks[t.id]=RecordTrack(t.id,t.title,audio,t.version,t.lyrics_kind,t.lyrics,t.lyrics_text,t.duration_ms,reviews.values.toList(),t.artist,cover,
                t.cover?.crop?:previous?.crop,t.favorite||previous?.favorite==true)
        }
        for(p in library.playlists){require(lists[p.id]?.let{it==p}!=false){"歌单冲突，未覆盖"};lists[p.id]=p}
        require(context.filesDir.usableSpace>copies.values.sumOf{it.length()}){"空间不足"}
        if(commit){
            val main=android.os.Handler(android.os.Looper.getMainLooper())
            val ready=java.util.concurrent.FutureTask<Boolean>{
                LivePlayback.player?.let{!it.playWhenReady&&!it.isPlaying}?:true
            }
            main.post(ready)
            require(ready.get(4,java.util.concurrent.TimeUnit.SECONDS)){"请先暂停播放，再恢复曲库"}
            require(root.isDirectory||root.mkdirs())
            val created=mutableListOf<File>()
            try{
                for((name,original) in copies){
                    val target=owned(name);require(target.createNewFile());created.add(target)
                    original.inputStream().use{source->target.outputStream().use{source.copyTo(it)}}
                }
                require(store.tracks()==originals&&store.playlists()==existingLists){"曲库已变化，请重新预览"}
                val v=library.settings
                check(prefs.edit().putString("tracks",json.encodeToString(tracks.values.toList())).putString("playlists",json.encodeToString(lists.values.toList()))
                    .putString("queue",json.encodeToString(v.queue)).putString("lastId",v.current).putLong("position",v.position_ms)
                    .putFloat("volume",v.volume).putInt("repeat",modes.indexOf(v.repeat)).putBoolean("shuffle",v.shuffle)
                    .putBoolean("sidebar",v.sidebar).putBoolean("seen",v.seen)
                    .apply { v.sky?.let{putString("sky",RecordSky.from(it).id)} }.commit())
                main.post{LivePlayback.reload?.invoke()}
            }catch(e:Exception){created.forEach{it.delete()};throw e}
        }
        return buildJsonObject{put("tracks",library.tracks.size);put("playlists",library.playlists.size);put("missing",tracks.values.count{it.uri.isBlank()})}
    }
}
