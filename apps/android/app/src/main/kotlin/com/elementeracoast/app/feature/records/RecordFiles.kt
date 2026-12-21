package com.elementeracoast.app.feature.records

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import java.io.File
import java.util.UUID

internal class RecordFiles(private val app:Context,private val store:RecordsStore) {
    private val resolver=app.contentResolver
    private val root=File(app.filesDir,"records")
    private fun copy(uri:Uri,max:Long=Long.MAX_VALUE):File {
        check(root.isDirectory||root.mkdirs())
        val file=File(root,UUID.randomUUID().toString())
        try {
            requireNotNull(resolver.openInputStream(uri)).use{input->
                file.outputStream().use{out->
                    val buf=ByteArray(65536)
                    while(true){
                        val n=input.read(buf)
                        if(n<0)break
                        require(out.channel.position()+n<=max){"文件过大"}
                        out.write(buf,0,n)
                    }
                }
            }
            require(file.length()>0){"空文件"}
            return file
        }catch(e:Exception){file.delete();throw e}
    }
    private fun coverFile(name:String):File {
        require(name.matches(Regex("[a-f0-9-]{36}")))
        return File(root,name)
    }
    fun cover(t:RecordTrack):String? {
        val name=t.cover
        if(name==null)return null
        val file=coverFile(name)
        val info=BitmapFactory.Options().apply{inJustDecodeBounds=true}
        BitmapFactory.decodeFile(file.path,info)
        if(info.outMimeType !in setOf("image/jpeg","image/png","image/webp"))return null
        return "data:"+info.outMimeType+";base64,"+Base64.encodeToString(file.readBytes(),Base64.NO_WRAP)
    }
    fun readText(uri:Uri):String {
        val bytes=requireNotNull(resolver.openInputStream(uri)).use{input->
            val output=java.io.ByteArrayOutputStream()
            val buffer=ByteArray(8192)
            while(true){
                val n=input.read(buffer)
                if(n<0)break
                require(output.size()+n<=4000000){"请选择 4 MB 以内的歌词文本"}
                output.write(buffer,0,n)
            }
            output.toByteArray()
        }
        val utf16=bytes.size>=2&&setOf(bytes[0].toInt(),bytes[1].toInt())==setOf(-1,-2)
        val charset=if(utf16)Charsets.UTF_16 else Charsets.UTF_8
        val text=charset.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes)).toString()
            .removePrefix("\uFEFF").replace("\r\n","\n").replace('\r','\n')
        require(text.isNotBlank()&&text.length<=1000000&&'\u0000' !in text){"歌词文本无效或过长"}
        return text
    }
    // Only private UUID copies are owned. Never delete the document behind a URI.
    private fun discard(old:RecordTrack):Boolean {
        val remaining=store.tracks()
        val uri=Uri.parse(old.uri)
        if(uri.scheme=="content"&&remaining.none{it.uri==old.uri}){
            runCatching{resolver.releasePersistableUriPermission(uri,Intent.FLAG_GRANT_READ_URI_PERMISSION)}
        }
        val copy=uri.path?.let{File(it)}?.takeIf{uri.scheme=="file"&&it.parentFile==root}?.name
        val files=listOfNotNull(copy,old.cover).distinct().filter{it.matches(Regex("[a-f0-9-]{36}"))}
        return files.map{name->
            val file=File(root,name)
            remaining.any{it.cover==name||it.uri==Uri.fromFile(file).toString()}||!file.exists()||file.delete()
        }.all{it}
    }
    fun deleteTrack(id:String):Boolean = synchronized(store.preferences()){
        discard(store.removeImported(id))
    }
    fun preview(uri:Uri,edge:Int):android.graphics.Bitmap {
        val info=BitmapFactory.Options().apply{inJustDecodeBounds=true}
        resolver.openInputStream(uri)?.use{BitmapFactory.decodeStream(it,null,info)}
        require(info.outMimeType in setOf("image/jpeg","image/png","image/webp")&&info.outWidth>0&&info.outHeight>0&&info.outWidth.toLong()*info.outHeight<=24000000){"请选择有效 PNG、JPEG 或 WebP 封面"}
        val size=maxOf(info.outWidth,info.outHeight)
        if(android.os.Build.VERSION.SDK_INT>=28){
            val source=android.graphics.ImageDecoder.createSource(resolver,uri)
            return android.graphics.ImageDecoder.decodeBitmap(source){decoder,_,_->
                if(size>edge)decoder.setTargetSampleSize((size/edge).coerceAtLeast(1))
            }
        }
        val opts=BitmapFactory.Options().apply{inSampleSize=(size/edge).coerceAtLeast(1)}
        return requireNotNull(resolver.openInputStream(uri)?.use{BitmapFactory.decodeStream(it,null,opts)})
    }
    fun bitmap(name:String,edge:Int)=preview(Uri.fromFile(coverFile(name)),edge)
    fun setCover(id:String,uri:Uri,crop:CoverCrop=CoverCrop()){
        val file=copy(uri,8L*1024*1024)
        val before=store.tracks()
        try{
            val info=BitmapFactory.Options().apply{inJustDecodeBounds=true}
            BitmapFactory.decodeFile(file.path,info)
            require(info.outMimeType in setOf("image/jpeg","image/png","image/webp")&&info.outWidth>0&&info.outHeight>0&&info.outWidth.toLong()*info.outHeight<=24000000){"请选择有效 PNG、JPEG 或 WebP 封面"}
            store.update(id){it.copy(cover=file.name,crop=crop)}
        }catch(e:Exception){file.delete();throw e}
        before.firstOrNull{it.id==id}?.cover?.let{old->
            if(store.tracks().none{it.cover==old})coverFile(old).delete()
        }
    }
    fun importAudio(uri:Uri,reference:Boolean,replace:String?=null):RecordTrack {
        val existing=replace?.let{id->store.tracks().first{it.id==id}}
        require(existing?.uri?.startsWith("asset:")!=true)
        val name=resolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME),null,null,null)?.use{if(it.moveToFirst())it.getString(0) else null}?:"Audio"
        val meta=MediaMetadataRetriever()
        val details=try {
            meta.setDataSource(app,uri)
            val duration=meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
            require(duration!=null&&duration>0&&meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO)=="yes"){"无法读取音频"}
            Triple(meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)?.takeIf{it.isNotBlank()}?:name.substringBeforeLast('.'),meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST).orEmpty(),duration)
        }finally{meta.release()}
        val file=if(reference)null else copy(uri)
        val originalGrant=reference&&resolver.persistedUriPermissions.any{it.uri==uri&&it.isReadPermission}
        val path=file?.let{Uri.fromFile(it).toString()}?:uri.toString()
        val track=existing?.copy(uri=path,duration_ms=details.third)?:RecordTrack(UUID.randomUUID().toString(),details.first.take(200),path,artist=details.second.take(200),duration_ms=details.third)
        try {
            if(reference)resolver.takePersistableUriPermission(uri,Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if(existing==null)synchronized(store.preferences()){store.saveTracks(store.tracks()+track)}
            else store.update(existing.id){it.copy(uri=path,duration_ms=details.third)}
        }catch(e:Exception){
            file?.delete()
            if(reference&&!originalGrant)runCatching{resolver.releasePersistableUriPermission(uri,Intent.FLAG_GRANT_READ_URI_PERMISSION)}
            throw e
        }
        if(existing!=null)discard(existing)
        // Return the committed row rather than an earlier read of metadata.
        return store.tracks().single{it.id==track.id}
    }
}

