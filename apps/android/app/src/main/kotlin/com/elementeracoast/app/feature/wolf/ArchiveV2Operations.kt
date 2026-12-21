package com.elementeracoast.app.feature.wolf

import com.elementeracoast.app.BuildConfig
import com.elementeracoast.app.feature.records.RecordArchive
import com.elementeracoast.app.core.local.*
import com.elementeracoast.app.core.network.CoastApiClient
import android.content.Context
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

/** Explicit target selection; never fall through from local mode to remote. */
internal class ArchiveV2Operations(private val api:CoastApiClient, private val context:Context, private val local:Boolean) {
    private val root=File(context.cacheDir,"coast-v2-work")
    private fun folder():File {
        require(root.isDirectory||root.mkdirs())
        return File(root,UUID.randomUUID().toString()).also { require(it.mkdir()) }
    }
    var includeAudio=false
    suspend fun restoreMusic(input:Imported,confirm:Boolean):JsonObject=withContext(Dispatchers.IO){
        RecordArchive(context).restore(input.manifest,input.stage,confirm)
    }
    suspend fun export(progress:(Int,Long)->Unit):Pair<File,ArchiveV2Manifest> = withContext(Dispatchers.IO) {
        val dir=folder();val file=File(dir,"archive.zip")
        try {
            val manifest=if(local) {
                require(NativeWorkspace.isLocal)
                ArchiveV2Local.export(NativeWorkspace.persistence(context),BuildConfig.APPLICATION_ID,file,context.filesDir)
            }else {
                require(!NativeWorkspace.isLocal)
                ArchiveV2NativeCollector.collectCloud(api,file,BuildConfig.APPLICATION_ID,progress,ArchiveV2Appearance.basic(SharedPreferencesLocalPersistence(context)))
            }
            val complete=File(dir,"complete.zip")
            val archive=RecordArchive(context).append(file,manifest,complete,includeAudio)
            file.delete()
            complete to archive
        }catch(e:Throwable){dir.deleteRecursively();throw e}
    }
    class Imported(val directory:File,val manifest:ArchiveV2Manifest,val stage:ArchiveV2Stage) {
        fun close(){directory.deleteRecursively()}
    }
    suspend fun open(uri:android.net.Uri):Imported=withContext(Dispatchers.IO) {
        val dir=folder();val file=File(dir,"import.zip")
        try{
            context.contentResolver.openInputStream(uri)?.use { input->
                file.outputStream().use { out->
                    val b=ByteArray(65536);var total=0L
                    while(true){val n=input.read(b);if(n<0)break;total+=n
                        require(total<=3L*1024*1024*1024+16L*1024*1024){"归档超过当前读取上限。"}
                        out.write(b,0,n)}
                }
            }?:error("无法读取归档。")
            val stage=ArchiveV2Stage(dir,"verified")
            val m=ArchiveV2ZipReader.stage(file,stage);file.delete()
            Imported(dir,m,stage)
        }catch(e:Throwable){dir.deleteRecursively();throw e}
    }
    fun localModules(m:ArchiveV2Manifest):Set<String> =
        if(local) m.modules.filter { it.coverage!="unavailable" && it.module in (if(m.workspace=="local")ArchiveV2Local.localModules else ArchiveV2Local.cloudModules) && (it.module!="appearance"||m.records.any{r->r.module=="appearance"&&r.id==ArchiveV2Appearance.ID&&m.workspace=="local"}) && (it.module!="daily"||m.workspace=="local"||m.applicationId==BuildConfig.APPLICATION_ID) && (it.module !in setOf("rest_journal","custom_instructions","memory_entries","memory_pockets","user_portrait","self_portrait","thinking_soil","thinking_soil_history","tools","vault","dogtalk_records","dogtalk_snapshots")||m.applicationId==BuildConfig.APPLICATION_ID) }.map { it.module }.toSet() else emptySet()
    suspend fun localRestore(input:Imported,modules:Set<String>,confirm:Boolean):JsonObject=withContext(Dispatchers.IO){
        require(local&&NativeWorkspace.isLocal)
        require(modules.all{it in localModules(input.manifest)})
        val report=ArchiveV2Local.restore(input.manifest,input.stage,modules,BuildConfig.APPLICATION_ID,NativeWorkspace.persistence(context),confirm,context.filesDir)
        buildJsonObject{
            put("committed",confirm)
            report.counts.forEach { (key,value)->putJsonObject(key){put("ready",value.ready);put("existing",value.existing);put("conflicts",value.conflicts);if(value.archivedOnly>0)put("archived_only",value.archivedOnly);if(value.conflictFields.isNotEmpty())putJsonObject("conflict_fields"){value.conflictFields.forEach{(field,count)->put(field,count)}}} }
        }
    }
    fun cloudChats(m:ArchiveV2Manifest):List<String> =
        if(!local&&m.workspace=="backend"&&m.applicationId==BuildConfig.APPLICATION_ID) m.records.filter { it.module=="chat" }.map { it.id } else emptyList()
    data class Choice(val kind:String,val id:String,val title:String,val fromLocal:Boolean=false,val grouped:Boolean=false,val blocked:String?=null){
        val key get()=kind+":"+id
    }
    suspend fun cloudChoices(input:Imported):List<Choice> = withContext(Dispatchers.IO) {
        if(local||input.manifest.workspace !in setOf("backend","local"))return@withContext emptyList()
        val m=input.manifest;val objects=m.objects.associateBy { it.objectSha256 }
        buildList {
            for(r in m.records){
                if(r.module in setOf("notebook","rest_furniture","rest_journal","appearance"))continue
                if(r.module=="chat_layout"){if(r.id=="owner")add(Choice("chat_layout",r.id,"聊天组织 · 请先恢复所属聊天窗口",m.workspace=="local"));continue}
                if(r.module=="appearance")continue
                if(m.workspace=="local"&&((r.module !in ArchiveV2Local.localModules||r.module in setOf("attachments","appearance"))||r.module in setOf("custom_instructions","memory_entries","memory_pockets","user_portrait","self_portrait","thinking_soil","thinking_soil_history","tools","vault","dogtalk_records","dogtalk_snapshots")&&m.applicationId!=BuildConfig.APPLICATION_ID))continue
                if(m.workspace=="backend"&&!(r.module=="chat"&&m.applicationId==BuildConfig.APPLICATION_ID)&&!(r.module=="library"&&r.id.startsWith("library_books:"))&&r.module !in setOf("calendar","worldbook","model_profile")&&!(m.applicationId==BuildConfig.APPLICATION_ID&&r.module in setOf("memory_entries","memory_pockets","user_portrait","self_portrait","daily","vault","custom_instructions","thinking_soil","thinking_soil_history","tools","dogtalk_records")))continue
                val d=objects.getValue(r.recordObject)
                if(d.size>1800000){add(Choice(r.module,r.id,r.module+" · "+r.id,blocked="记录超过当前云端恢复容量，请保留原归档"));continue}
                val value=Json.parseToJsonElement(input.stage.verify(d,1800000).readText()).jsonObject
                val kind=value.getValue("kind").jsonPrimitive.content
                val data=value.getValue("data").jsonObject
                if(r.module=="dogtalk_records"&&kind==r.module&&data["conversation_id"]==JsonNull&&m.applicationId==BuildConfig.APPLICATION_ID)add(Choice(r.module,r.id,"房间狗话 · "+data["room_scope"]?.jsonPrimitive?.content,m.workspace=="local"))
                if(m.workspace=="local"){
                    if(r.module=="library"&&kind=="library_books")add(Choice("book",data.getValue("id").jsonPrimitive.content,data.getValue("title").jsonPrimitive.content,true))
                    if(r.module=="vault"&&kind in setOf("vault_treasures","vault_media_labels"))add(Choice("vault",r.id,(data["display_name"]?.jsonPrimitive?.contentOrNull?:data["excerpt"]?.jsonPrimitive?.contentOrNull?:"收藏").take(80),true))
                    val kinds=mapOf("local_chat" to "chat","local_calendar" to "calendar","local_moment" to "daily","local_diary" to "daily","local_daily_profile" to "daily","local_model_profile" to "model_profile","worldbook" to "worldbook","custom_instructions" to "custom_instructions","memory_entries" to "memory_entries","memory_pockets" to "memory_pockets","user_portrait" to "user_portrait","self_portrait" to "self_portrait","thinking_soil" to "thinking_soil","thinking_soil_history" to "thinking_soil_history","tools" to "tools")
                    if(kinds[kind]==r.module){val grouped=r.module=="chat"&&m.records.any{it.module in setOf("attachments","voice","dogtalk_records","dogtalk_snapshots","thinking_soil","thinking_soil_history")&&"chat/"+r.id in it.dependencies};if(grouped&&m.applicationId!=BuildConfig.APPLICATION_ID)continue;val title=((data["conversation"] as? JsonObject)?.get("title")?.jsonPrimitive?.contentOrNull?:data["title"]?.jsonPrimitive?.contentOrNull?:data["text"]?.jsonPrimitive?.contentOrNull?:when(r.module){"user_portrait"->"用户画像及历史";"self_portrait"->"自我画像及历史";else->r.module}).take(100);add(Choice(r.module,r.id,title,true,grouped))}
                    continue
                }
                if(r.module=="chat"&&kind=="chat"){
                    val c=data.getValue("conversation").jsonObject
                    if(c.getValue("id").jsonPrimitive.content==r.id)add(Choice("chat",r.id,c.getValue("title").jsonPrimitive.content))
                }else if(r.module=="library"&&kind=="library_books"){
                    val id=data.getValue("id").jsonPrimitive.content
                    val identity="library_books:"+ArchiveV2Chunks.digest(JsonArray(listOf(JsonPrimitive(id))).toString().encodeToByteArray())
                    if(r.id==identity&&Regex("[A-Za-z0-9_.:-]{1,160}").matches(id))add(Choice("book",id,data.getValue("title").jsonPrimitive.content))
                }else if(r.module in setOf("calendar","worldbook","model_profile","memory_entries","memory_pockets","user_portrait","self_portrait","custom_instructions","thinking_soil","thinking_soil_history","tools")&&kind==r.module){
                    add(Choice(r.module,r.id,data["title"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?:when(r.module){"custom_instructions"->"自定义指令";"user_portrait"->"用户画像及历史";"self_portrait"->"自我画像及历史";"memory_pockets"->"待确认候选";"memory_entries"->"记忆";else->"模型资料"}))
                }else if(m.applicationId==BuildConfig.APPLICATION_ID&&r.module=="daily"&&kind in setOf("daily_moments","daily_diaries","daily_profile")){
                    val title=if(kind=="daily_profile")"日常资料" else (data["date"]?.jsonPrimitive?.contentOrNull.orEmpty()+" · "+data["text"]?.jsonPrimitive?.contentOrNull.orEmpty()).take(80)
                    add(Choice("daily",r.id,title))
                }else if(m.applicationId==BuildConfig.APPLICATION_ID&&r.module=="vault"&&kind in setOf("vault_treasures","vault_media_labels")){
                    val title=(data["display_name"]?.jsonPrimitive?.contentOrNull?:data["excerpt"]?.jsonPrimitive?.contentOrNull?:data["source_id"]?.jsonPrimitive?.contentOrNull?:"收藏").take(80)
                    add(Choice("vault",r.id,title))
                }
            }
            if(ArchiveV2Appearance.readDeviceBasic(m,input.stage)!=null)add(Choice("appearance",ArchiveV2Appearance.DEVICE_ID,"仅当前设备基本设置（不上传）"))
        }
    }
    suspend fun restoreDeviceBasic(input:Imported,confirm:Boolean):JsonObject=withContext(Dispatchers.IO){
        require(!local&&!NativeWorkspace.isLocal)
        val values=requireNotNull(ArchiveV2Appearance.readDeviceBasic(input.manifest,input.stage))
        val report=ArchiveV2Appearance.applyBasic(values,SharedPreferencesLocalPersistence(context),confirm)
        buildJsonObject{put("scope","device_basic_settings");put("ready",report.ready);put("existing",report.existing);put("conflicts",report.conflicts);put("committed",confirm)}
    }
    suspend fun cloudManifest(input:Imported,choice:Choice):ArchiveV2Manifest {
        require(!local&&choice.blocked==null)
        val selected=ArchiveV2Manifests.forRestore(input.manifest,choice.kind,choice.id)
        val advertised=api.archiveV2Capabilities().getValue("manifest_modules").jsonArray.map{it.jsonPrimitive.content}
        return ArchiveV2Manifests.forCloud(selected,advertised)
    }
    suspend fun acquireSession(input:Imported,choice:Choice):Pair<String,Boolean> {
        require(!local && choice.blocked==null)
        val manifest=cloudManifest(input,choice)
        val kind=when(choice.kind){"book"->"book";"chat"->"chat";else->"record"}
        val id=if(kind=="record")choice.kind+"/"+choice.id else choice.id
        val caps=api.archiveV2RestoreCapacity(manifest,kind,id)
        require(caps["within_known_limits"]?.jsonPrimitive?.booleanOrNull==true){
            val labels=mapOf("group_records" to "关联记录数量","group_bytes" to "恢复原件总量","record_bytes" to "单条记录大小","request_bytes" to "恢复请求大小","missing_root" to "缺少主记录","missing_group_dependency" to "缺少关联记录")
            "当前目标暂不能完整恢复："+caps["blockers"]?.jsonArray.orEmpty().joinToString("；"){b->
                val v=b.jsonObject;val code=v["code"]?.jsonPrimitive?.contentOrNull
                (labels[code]?:"容量限制")+(v["maximum"]?.let{" "+v["actual"]+" / 上限 "+it}?:"")
            }+"。原始归档请保留，尚未上传。"
        }
        val session=api.archiveV2AcquireSession(manifest).getValue("session").jsonObject
        return session.getValue("id").jsonPrimitive.content to (session["resumed"]?.jsonPrimitive?.booleanOrNull==true)
    }
    suspend fun verifyCloud(input:Imported,session:String,choice:Choice,progress:(Int,Int)->Unit) {
        require(!local)
        val manifest=cloudManifest(input,choice)
        val objects=manifest.objects.associateBy{it.objectSha256}
        var report=api.archiveV2Verification(session,manifest)
        while(report["all_objects_verified"]?.jsonPrimitive?.booleanOrNull!=true){
            val limits=report.getValue("limits").jsonObject
            val maxObjects=limits.getValue("objects_per_batch").jsonPrimitive.int
            val maxBytes=limits.getValue("bytes_per_batch").jsonPrimitive.long
            require(maxObjects in 1..100 && maxBytes>0)
            val batch=mutableListOf<String>();var bytes=0L
            for(h in report.getValue("pending_objects").jsonArray){
                val hash=h.jsonPrimitive.content;val size=objects.getValue(hash).size
                if(batch.isNotEmpty()&&(batch.size>=maxObjects||size>maxBytes-bytes))break
                batch.add(hash);bytes+=size
            }
            require(batch.isNotEmpty()){"原件校验未能继续"}
            val prior=report.getValue("verified_objects").jsonPrimitive.int
            report=api.archiveV2Verification(session,manifest,batch)
            val count=report.getValue("verified_objects").jsonPrimitive.int
            require(count>prior){"原件校验进度未确认，请重试"}
            progress(count,report.getValue("total_objects").jsonPrimitive.int)
        }
    }
    suspend fun upload(input:Imported,session:String,choice:Choice,progress:(Int)->Unit):JsonObject {
        require(!local)
        return ArchiveV2NativeCollector.upload(api,session,cloudManifest(input,choice),input.stage,progress)
    }
    suspend fun cloudRestore(input:Imported,session:String,choice:Choice,confirm:Boolean):JsonObject {
        require(!local&&choice.blocked==null&&choice in cloudChoices(input))
        return if(choice.kind=="book")api.archiveV2RestoreBook(session,cloudManifest(input,choice),choice.id,confirm)
            else if(choice.kind=="chat"&&(!choice.fromLocal||choice.grouped))api.archiveV2RestoreChat(session,cloudManifest(input,choice),choice.id,confirm)
            else api.archiveV2RestoreRecord(session,cloudManifest(input,choice),choice.kind,choice.id,confirm)
    }
    suspend fun cancelSession(session:String){require(!local);api.archiveV2CancelSession(session)}
}
