package com.elementeracoast.app.feature.shell

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.util.Base64
import java.util.zip.ZipFile
import java.util.zip.CRC32
import java.security.MessageDigest

internal object RikkaBackupReader {
    private const val MAX=128L*1024*1024
    private fun check(ok:Boolean,message:String){require(ok){message}}
    private fun str(o:JsonObject,k:String)=(o[k] as? JsonPrimitive)?.contentOrNull
    private fun id(s:String?)=s!=null&&Regex("[A-Za-z0-9_.:-]{1,120}").matches(s)
    private fun digest(b:ByteArray)=MessageDigest.getInstance("SHA-256").digest(b).joinToString(""){"%02x".format(it.toInt() and 255)}
    private fun copy(input:InputStream,out:OutputStream,limit:Long):Long {
        val buffer=ByteArray(65536);var count=0L
        while(true){val n=input.read(buffer);if(n<0)break;count+=n;check(count<=limit,"文件超过安全上限。");out.write(buffer,0,n)}
        return count
    }
    suspend fun read(context:Context,uri:Uri):List<JsonObject> = withContext(Dispatchers.IO){
        val dir=File(context.cacheDir,"rikka-import-"+java.util.UUID.randomUUID());check(dir.mkdir(),"无法创建私有临时目录。")
        try{
            val source=File(dir,"source")
            context.contentResolver.openInputStream(uri)?.use{input->source.outputStream().use{copy(input,it,MAX)}}?:error("无法读取所选文件。")
            val header=ByteArray(4);val count=source.inputStream().use{it.read(header)}
            val windows=if(count==4&&header[0]==80.toByte()&&header[1]==75.toByte()&&header[2]==3.toByte()&&header[3]==4.toByte())readZip(source,dir)
            else{
                val root=Json.parseToJsonElement(source.readText(Charsets.UTF_8)).jsonObject
                check(str(root,"kind")=="coast-rikkahub-chat-import-v1","请选择 RikkaHub 原始 ZIP 或兼容 JSON。")
                root.getValue("conversations").jsonArray.map{it.jsonObject}
            }
            check(windows.size in 1..1000,"单批须有 1–1000 个窗口。");windows
        }finally{dir.deleteRecursively()}
    }
    private fun readZip(source:File,dir:File):List<JsonObject> = ZipFile(source).use{zip->
        val entries=zip.entries().asSequence().toList()
        check(entries.size<=10000&&entries.map{it.name}.distinct().size==entries.size,"ZIP 目录重复或超限。")
        var total=0L
        for(e in entries){
            check(e.name.length in 1..1000&&!e.name.startsWith("/")&&!e.name.contains('\\')&&!e.name.contains('\u0000')&&".." !in e.name.split('/'),"ZIP 路径不安全。")
            check(e.size in 0..MAX&&e.method in setOf(0,8),"ZIP 条目压缩格式或长度不支持。")
            total+=e.size;check(total<=MAX,"ZIP 解压总大小超过 128 MiB。")
        }
        val by=entries.associateBy{it.name}
        fun extract(name:String,file:File):Boolean{
            val e=by[name]?:return false
            check(!e.isDirectory,"数据库条目不是文件。")
            val crc=CRC32()
            val length=zip.getInputStream(e).use{input->file.outputStream().use{out->copy(input,java.util.zip.CheckedOutputStream(out,crc),e.size)}}
            check(length==e.size&&crc.value==e.crc,"ZIP 原件 CRC 或长度校验失败。")
            return true
        }
        val dbFile=File(dir,"rikka_hub.db")
        check(extract("rikka_hub.db",dbFile),"没有找到 RikkaHub 数据库。")
        val wal=File(dir,"rikka_hub.db-wal")
        if(!extract("rikka_hub-wal",wal))extract("rikka_hub.db-wal",wal)
        // SQLite reads a private copy and its committed WAL. No settings.json or SHM is extracted.
        val db=SQLiteDatabase.openDatabase(dbFile.absolutePath,null,SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS)
        db.use{
            db.rawQuery("PRAGMA quick_check",null).use{c->check(c.moveToFirst()&&c.getString(0)=="ok","SQLite 数据库完整性校验失败。")}
            data class Window(val id:String,val title:String,val created:Long,val updated:Long,val nodes:String)
            val windows=mutableListOf<Window>()
            db.rawQuery("SELECT id,title,create_at,update_at,nodes FROM ConversationEntity",null).use{c->while(c.moveToNext()){
                val key=c.getString(0);check(id(key),"窗口 ID 无效。")
                windows.add(Window(key,c.getString(1)?:"未命名窗口",c.getLong(2),c.getLong(3),c.getString(4)?:"[]"))
                check(windows.size<=1000,"窗口数量超限。")
            }}
            var mediaBytes=0L
            windows.map{w->
                val messages=mutableListOf<JsonObject>();val attachments=mutableListOf<JsonObject>();val warnings=mutableListOf<String>();val errors=mutableListOf<String>()
                val seen=mutableSetOf<String>();val positions=mutableSetOf<Int>();var alternatives=0;var nontext=0;var empty=0;var nodes=0
                db.rawQuery("SELECT node_index,messages,select_index FROM message_node WHERE conversation_id=? ORDER BY node_index",arrayOf(w.id)).use{c->while(c.moveToNext()){
                    nodes++;check(nodes<=1200,"单窗消息节点超过 1200。");check(positions.add(c.getInt(0)),"消息节点排序重复。")
                    val choices=Json.parseToJsonElement(c.getString(1)).jsonArray;val chosen=c.getInt(2)
                    check(chosen in choices.indices,"消息版本选择无效。");alternatives+=choices.size-1
                    val m=choices[chosen].jsonObject;val mid=str(m,"id");check(id(mid)&&seen.add(mid!!),"消息 ID 无效或重复。")
                    val role=str(m,"role");if(role !in setOf("user","assistant")){errors.add("存在不支持的消息角色");continue}
                    val parts=m.getValue("parts").jsonArray.map{it.jsonObject}
                    val body=parts.filter{str(it,"type")=="text"}.joinToString(""){str(it,"text")?:error("正文类型无效。")}
                    val refs=mutableListOf<JsonObject>()
                    for((i,part) in parts.withIndex()){
                        val type=str(part,"type")
                        if(type=="text")continue
                        if(type in setOf("reasoning","tool","tool_call","tool_result")){nontext++;continue}
                        if(type!="image"){errors.add("当前不支持的部件："+type);continue}
                        val name=str(part,"url").orEmpty().substringAfterLast('/')
                        val mime=when(name.substringAfterLast('.').lowercase()){ "png"->"image/png";"jpg","jpeg"->"image/jpeg";"webp"->"image/webp";"gif"->"image/gif";"avif"->"image/avif";else->null }
                        val matches=entries.filter{it.name.startsWith("upload/")&&it.name.substringAfterLast('/')==name}
                        if(mime==null||matches.size!=1||matches[0].size !in 1L..8L*1024*1024){errors.add("缺失、不支持或超过 8 MiB 的图片原件");continue}
                        val entry=matches.single();mediaBytes+=entry.size;check(mediaBytes<=MAX,"引用附件总量超限。")
                        val out=java.io.ByteArrayOutputStream();zip.getInputStream(entry).use{copy(it,out,entry.size)}
                        val bytes=out.toByteArray();val crc=CRC32().apply{update(bytes)}
                        check(bytes.size.toLong()==entry.size&&crc.value==entry.crc,"附件 CRC 校验失败。")
                        val aid="r_"+mid+"_"+i
                        attachments.add(buildJsonObject{put("id",aid);put("name",name);put("mime_type",mime);put("byte_length",bytes.size);put("sha256",digest(bytes));put("data_base64",Base64.getEncoder().encodeToString(bytes))})
                        refs.add(buildJsonObject{put("id",aid);put("name",name);put("mime_type",mime)})
                    }
                    if(body.isBlank()&&refs.isEmpty()){empty++;continue}
                    messages.add(buildJsonObject{put("id",mid!!);put("role",role!!);put("content",body);put("created_at",str(m,"createdAt")?.let(::JsonPrimitive)?:JsonNull);str(m,"modelId")?.let{put("model_id",it)};if(refs.isNotEmpty())put("attachments",JsonArray(refs))})
                }}
                if(nodes==0&&Json.parseToJsonElement(w.nodes).jsonArray.isNotEmpty())errors.add("旧版内嵌消息格式暂不支持")
                if(alternatives>0)warnings.add("未选中历史回复版本 "+alternatives+" 个，保留原 ZIP")
                if(nontext>0)warnings.add("思考或工具部件 "+nontext+" 个，保留原 ZIP")
                if(empty>0)warnings.add("无可迁入正文或附件的节点 "+empty+" 个")
                buildJsonObject{put("source_window_id",w.id);put("title",w.title);put("source_created_at_ms",w.created);put("source_updated_at_ms",w.updated);put("messages",JsonArray(messages));put("attachments",JsonArray(attachments));put("conversion_warnings",JsonArray(warnings.map(::JsonPrimitive)));put("conversion_errors",JsonArray(errors.distinct().map(::JsonPrimitive)))}
            }
        }
    }
    fun resolve(window:JsonObject,offset:String):JsonObject{
        val zone=runCatching{ZoneOffset.of(offset)}.getOrNull()?:return window
        if(!Regex("Z|[+-](?:0[0-9]|1[0-4]):[0-5][0-9]").matches(offset)||kotlin.math.abs(zone.totalSeconds)>14*3600)return window
        val messages=(window["messages"] as? JsonArray)?:return window
        return JsonObject(window+("messages" to JsonArray(messages.map{v->
            val m=v as? JsonObject?:return@map v;val t=str(m,"created_at")?:str(m,"createdAt")
            if(t!=null&&runCatching{LocalDateTime.parse(t)}.isSuccess)JsonObject(m+("created_at" to JsonPrimitive(t+offset)))else m
        })))
    }
    fun issues(window:JsonObject):List<String>{
        val errors=mutableListOf<String>()
        (window["conversion_errors"] as? JsonArray)?.forEach{errors.add(it.jsonPrimitive.content)}
        val messages=window["messages"] as? JsonArray
        if(messages==null||messages.size !in 1..1200)return errors+"消息数量无效"
        var turns=0;var pending=false
        for(v in messages){
            val m=v as? JsonObject?:return errors+"消息格式无效"
            val role=str(m,"role");if(role=="user"){turns++;pending=true}else if(role=="assistant"){if(!pending)turns++;pending=false}else errors.add("未知角色")
            val t=str(m,"created_at")?:str(m,"createdAt")
            if(t.isNullOrBlank())errors.add("有缺失的消息时间")
            else if(runCatching{LocalDateTime.parse(t)}.isSuccess)errors.add("部分消息缺少时区，请先确认原始时区")
            else if(runCatching{OffsetDateTime.parse(t)}.isFailure)errors.add("有无法解析的消息时间")
        }
        if(turns>=400)errors.add("达到 400 轮窗口容量")
        if(window.toString().encodeToByteArray().size>14*1024*1024)errors.add("单窗请求超过 14 MiB")
        return errors.distinct()
    }
}
