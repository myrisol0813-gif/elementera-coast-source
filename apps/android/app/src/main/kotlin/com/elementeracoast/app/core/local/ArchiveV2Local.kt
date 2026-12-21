package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.RemoteCacheStore
import java.io.File
import java.io.ByteArrayInputStream
import kotlinx.serialization.json.*

/** Local mode has only the four implemented V1 modules. Package them as
 * independent objects in V2, without reading provider/auth keys or inventing
 * storage for unavailable modules. Restoration uses the existing atomic store. */
internal object ArchiveV2Local {
    private val json=Json { ignoreUnknownKeys=false }
    private val modules=CoastTransferCodec.supportedModules
    val localModules=modules+ArchiveV2Knowledge.modules+setOf("attachments","appearance","rest_journal",ArchiveV2ChatLayout.MODULE)+LocalSideRecords.modules+LocalDogtalkStore.modules
    val cloudModules get()=ArchiveV2CloudToLocal.supportedModules+ArchiveV2Knowledge.modules+setOf("attachments","appearance","rest_journal",ArchiveV2ChatLayout.MODULE)+LocalSideRecords.modules+LocalDogtalkStore.modules
    private fun describe(bytes:ByteArray):ArchiveV2Object {
        val chunk=ArchiveV2Chunks.CHUNK_BYTES
        val hashes=(bytes.indices step chunk).map { ArchiveV2Chunks.digest(bytes.copyOfRange(it,minOf(it+chunk,bytes.size))) }
        return ArchiveV2Object(bytes.size.toLong(),hashes,ArchiveV2Chunks.fingerprint(bytes.size.toLong(),hashes))
    }
    fun export(store:LocalPersistence,applicationId:String,output:File,appearanceRoot:File?=null):ArchiveV2Manifest = store.readConsistent { stable -> exportStable(stable,applicationId,output,appearanceRoot) }
    private fun exportStable(store:LocalPersistence,applicationId:String,output:File,appearanceRoot:File?):ArchiveV2Manifest {
        require(!output.exists()&&output.parentFile?.isDirectory==true)
        require(RemoteCacheStore(store,strictReads=true).conversations().none{LocalReplyRunStore(store).active(it.id)}){"本机有窗口正在连续回复，请结束本组或恢复中断任务后重新导出。"}
        val payload=CoastTransferCodec.decode(LocalBackupArchive.encode(LocalBackupArchive.capture(store,applicationId)))
        val originals=LocalAttachmentStore(store)
        val attachmentRows=originals.entries()
        val metadata=attachmentRows.associate{it.metadata.getValue("id").jsonPrimitive.content to it.metadata}
        for(c in LocalBackupArchive.capture(store,applicationId).conversations)for(t in c.history.turns)for(v in t.user.variants+t.assistant.variantsByUserVariant.values.flatten())for(a in v.attachments)LocalAttachmentStore.checkReference(c.conversation.id,t.id,a,metadata)
        val dreamArchive=LocalDreamArchive(store)
        val detached=RemoteCacheStore(store,strictReads=true).conversations().filter{it.source=="saved_materials"}.map{it.id}.toSet()
        for(row in attachmentRows)if(row.metadata.getValue("id").jsonPrimitive.content.startsWith("att_dream_")&&row.metadata.getValue("conversation_id").jsonPrimitive.content !in detached)dreamArchive.validateMediaOrigin(dreamArchive.export(row.metadata.getValue("conversation_id").jsonPrimitive.content),row.metadata,"image")
        for(row in LocalSideRecords(store).rows().filter{it.kind=="voice"&&it.data["source"]==JsonPrimitive("dream_tide")&&it.data.getValue("conversation_id").jsonPrimitive.content !in detached})dreamArchive.validateMediaOrigin(dreamArchive.export(row.data.getValue("conversation_id").jsonPrimitive.content),row.data,"voice")
        for(row in LocalMemoryStore(store).snapshot().pockets.filter{it["deleted_at"]==JsonNull&&(it["source_type"]==JsonPrimitive("dream_tide")||it.getValue("id").jsonPrimitive.content.startsWith("pocket_dream_"))})dreamArchive.validateCandidateOrigin(dreamArchive.export(row.getValue("conversation_id").jsonPrimitive.content),row)
        val records=mutableListOf<ArchiveV2Record>();val objects=linkedMapOf<String,ArchiveV2Object>()
        try {
            ArchiveV2ZipWriter(output.outputStream()).use { writer->
                fun add(module:String,id:String,kind:String,data:JsonElement,media:List<String> = emptyList(),links:List<String>?=null):ArchiveV2Object {
                    require(data!=JsonNull)
                    val raw=buildJsonObject { put("kind",kind);put("data",data) }.toString().encodeToByteArray()
                    val d=describe(raw)
                    ByteArrayInputStream(raw).use { writer.objectEntry(d,it) }
                    val dependencies=links?:if(module in setOf("calendar","daily")+LocalMemoryStore.modules+LocalSoilStore.modules+setOf("tools","attachments"))data.jsonObject["conversation_id"]?.jsonPrimitive?.contentOrNull?.let { listOf("chat/"+it) }?:emptyList() else emptyList()
                    objects[d.objectSha256]=d;records.add(ArchiveV2Record(module,id,d.objectSha256,media,dependencies));return d
                }
                fun list(module:String,field:String,kind:String,id:(JsonObject)->String) {
                    for(row in payload.getValue(field).jsonArray.map { it.jsonObject })add(module,id(row),kind,row)
                }
                for(row in payload.getValue("conversations").jsonArray.map{it.jsonObject}){
                    val cid=row.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
                    val dream=LocalDreamArchive(store).export(cid)
                    add("chat",cid,"local_chat",if(dream==null)row else JsonObject(row+("dream_tide" to dream)))
                }
                add(ArchiveV2ChatLayout.MODULE,ArchiveV2ChatLayout.ID,ArchiveV2ChatLayout.MODULE,ArchiveV2ChatLayout.capture(store))
                list("calendar","calendar","local_calendar"){it.getValue("id").jsonPrimitive.content}
                list("daily","moments","local_moment"){"moment:"+it.getValue("id").jsonPrimitive.content}
                list("daily","diaries","local_diary"){"diary:"+it.getValue("id").jsonPrimitive.content}
                payload["profile"]?.takeIf { it!=JsonNull }?.let { add("model_profile","owner","local_model_profile",it) }
                payload["dailyProfile"]?.takeIf { it!=JsonNull }?.let { add("daily","profile","local_daily_profile",it) }
                ArchiveV2Knowledge.export(store).forEach{add(it.module,it.id,it.kind,it.data)}
                for(original in attachmentRows){
                    val bytes=originals.bytes(original);val d=describe(bytes)
                    ByteArrayInputStream(bytes).use{writer.objectEntry(d,it)}
                    objects[d.objectSha256]=d
                    add("attachments",original.metadata.getValue("id").jsonPrimitive.content,"attachment",original.metadata,listOf(d.objectSha256))
                }
                val dogtalk=LocalDogtalkStore(store).read()
                val bySnapshot=dogtalk.filter{it.module=="dogtalk_snapshots"}.associate{it.id to it.data}
                for(c in LocalBackupArchive.capture(store,applicationId).conversations)for(t in c.history.turns)for(v in t.user.variants+t.assistant.variantsByUserVariant.values.flatten())v.dogtalkSnapshotId?.takeIf{it.isNotBlank()}?.let{LocalDogtalkStore.checkReference(c.conversation.id,t.id,it,bySnapshot)}
                for(row in dogtalk)add(row.module,row.id,row.module,row.data,links=row.dependencies)
                for(row in LocalStickerLibrary(store).archiveRows())add("vault",LocalSideRecords.identity("vault_stickers",row),"vault_stickers",row,links=listOf("chat/"+row.getValue("conversation_id").jsonPrimitive.content,"attachments/"+row.getValue("attachment_id").jsonPrimitive.content))
                val side=LocalSideRecords(store)
                for(row in side.rows()){
                    val media=if(row.digest==null)emptyList()else{
                        val bytes=side.bytes(row);val d=describe(bytes)
                        ByteArrayInputStream(bytes).use{writer.objectEntry(d,it)};objects[d.objectSha256]=d
                        listOf(d.objectSha256)
                    }
                    add(row.module,row.id,row.kind,row.data,media,row.dependencies)
                }
                if(applicationId=="com.elementeracoast.source"){
                    LocalRestJournal(store).archive()?.let{value->ArchiveV2Journal.split(value){id,kind,data,links->add("rest_journal",id,kind,data,links=links)}}
                }
                if(appearanceRoot!=null){
                    val appearance=ArchiveV2Appearance.capture(store,appearanceRoot)
                    val media=appearance.originals.map{a->
                        val d=describe(a.bytes);ByteArrayInputStream(a.bytes).use{writer.objectEntry(d,it)}
                        objects[d.objectSha256]=d;d.objectSha256
                    }
                    add("appearance",ArchiveV2Appearance.ID,"appearance",appearance.data(),media)
                }
                val counts=records.groupingBy { it.module }.eachCount()
                val manifest=ArchiveV2Manifest("elementera-coast-archive",2,"local",applicationId,payload.getValue("exportedAt").jsonPrimitive.content,
                    ArchiveV2Manifests.modules.map { ArchiveV2Coverage(it,if(it in localModules&&(it!="appearance"||appearanceRoot!=null||counts[it]!=null)&&(it !in setOf("rest_journal")||applicationId=="com.elementeracoast.source"))"partial" else "unavailable",counts[it]?:0) },records,objects.values.toList())
                ArchiveV2Manifests.validate(manifest);writer.finish(manifest);return manifest
            }
        }catch(e:Throwable){output.delete();throw e}
    }
    private fun bundle(manifest:ArchiveV2Manifest,stage:ArchiveV2Stage,selection:Set<String>):ByteArray {
        ArchiveV2Manifests.validate(manifest)
        require(manifest.workspace=="local"&&selection.isNotEmpty()&&modules.containsAll(selection))
        require(selection.all { name->manifest.modules.any { it.module==name&&it.coverage!="unavailable" } })
        val byHash=manifest.objects.associateBy { it.objectSha256 }
        val chosen=manifest.records.filter { it.module in selection }
        require(chosen.sumOf { byHash.getValue(it.recordObject).size }<=CoastTransferCodec.MAX_BYTES){"当前本机恢复事务最多 64 MiB，未截断或写入。"}
        val chat=mutableListOf<JsonElement>();val calendar=mutableListOf<JsonElement>();val moments=mutableListOf<JsonElement>();val diaries=mutableListOf<JsonElement>()
        var profile:JsonElement=JsonNull;var daily:JsonElement=JsonNull
        fun id(v:JsonElement)=v.jsonObject.getValue("id").jsonPrimitive.content
        for(r in chosen){
            require(r.mediaObjects.isEmpty()&&(r.module in setOf("calendar","daily")||r.dependencies.isEmpty()))
            val d=byHash.getValue(r.recordObject)
            val raw=stage.verify(d,CoastTransferCodec.MAX_BYTES.toLong()).readBytes().decodeToString(throwOnInvalidSequence=true)
            val value=json.parseToJsonElement(raw).jsonObject
            require(value.keys==setOf("kind","data"))
            val data=value.getValue("data");require(data is JsonObject)
            val kind=value.getValue("kind").jsonPrimitive.content
            if(kind in setOf("local_calendar","local_moment","local_diary")){
                val parent=data["conversation_id"]?.jsonPrimitive?.contentOrNull
                require(r.dependencies==if(parent==null)emptyList() else listOf("chat/"+parent))
            }else require(r.dependencies.isEmpty())
            when(kind){
                "local_chat"->{require(r.module=="chat"&&id(data.getValue("conversation"))==r.id);chat.add(JsonObject(data.filterKeys{it!="dream_tide"}))}
                "local_calendar"->{
                    require(r.module=="calendar"&&id(data)==r.id)
                    calendar.add(data)
                }
                "local_moment"->{require(r.module=="daily"&&"moment:"+id(data)==r.id);moments.add(data)}
                "local_diary"->{require(r.module=="daily"&&"diary:"+id(data)==r.id);diaries.add(data)}
                "local_daily_profile"->{require(r.module=="daily"&&r.id=="profile"&&daily==JsonNull);daily=data}
                "local_model_profile"->{require(r.module=="model_profile"&&r.id=="owner"&&profile==JsonNull);profile=data}
                else->error("目标本机暂不支持此归档记录，未写入。")
            }
        }
        return CoastTransferCodec.encode(buildJsonObject {
            put("applicationId",manifest.applicationId);put("workspace","local");put("exportedAt",manifest.exportedAt)
            put("includedModules",JsonArray(selection.sorted().map(::JsonPrimitive)))
            put("conversations",JsonArray(chat));put("calendar",JsonArray(calendar));put("moments",JsonArray(moments));put("diaries",JsonArray(diaries));put("profile",profile);put("dailyProfile",daily)
        })
    }
    fun restore(manifest:ArchiveV2Manifest,stage:ArchiveV2Stage,selection:Set<String>,applicationId:String,store:LocalPersistence,confirm:Boolean,appearanceRoot:File?=null):LocalRestorePreview {
        require(manifest.workspace!="backend"||"daily" !in selection||manifest.applicationId==applicationId){"日常云端原始记录暂需同版本恢复；本机便携归档仍可跨版本。"}
        ArchiveV2Manifests.validate(manifest)
        require(selection.isNotEmpty()&&(if(manifest.workspace=="local")localModules else cloudModules).containsAll(selection))
        require(selection.all { name->manifest.modules.any { it.module==name&&it.coverage!="unavailable" } })
        val objects=manifest.objects.associateBy{it.objectSha256}
        require(manifest.records.filter{it.module in selection}.sumOf{objects.getValue(it.recordObject).size}<=CoastTransferCodec.MAX_BYTES){"本机恢复事务最多64 MiB。"}
        val dreams=if("chat" in selection)manifest.records.filter{it.module=="chat"}.mapNotNull{r->
            val raw=Json.parseToJsonElement(stage.verify(objects.getValue(r.recordObject),CoastTransferCodec.MAX_BYTES.toLong()).readBytes().decodeToString(throwOnInvalidSequence=true)).jsonObject
            val data=raw.getValue("data").jsonObject
            data["dream_tide"]?.takeIf{it!=JsonNull}?.let{
                require(data.getValue("conversation").jsonObject.getValue("room_type").jsonPrimitive.content=="main")
                r.id to it.jsonObject
            }
        }else emptyList()
        val extra=selection.intersect(ArchiveV2Knowledge.modules)
        val base=selection-extra-setOf("attachments","appearance","rest_journal",ArchiveV2ChatLayout.MODULE)-LocalSideRecords.modules-LocalDogtalkStore.modules
        val layout=ArchiveV2ChatLayout.read(manifest,stage,selection)
        val incomingChatRows=if("chat" in selection)manifest.records.filter{it.module=="chat"}.map{r->
            val raw=Json.parseToJsonElement(stage.verify(objects.getValue(r.recordObject),CoastTransferCodec.MAX_BYTES.toLong()).readBytes().decodeToString(throwOnInvalidSequence=true)).jsonObject
            raw.getValue("data").jsonObject.getValue("conversation").jsonObject
        }else emptyList()
        val dogtalk=ArchiveV2Dogtalk.read(manifest,stage,selection,applicationId)
        val snapshots=dogtalk.filter{it.module=="dogtalk_snapshots"}.associate{it.id to it.data}
        val journal=if("rest_journal" in selection){require(manifest.applicationId==applicationId&&applicationId=="com.elementeracoast.source");ArchiveV2Journal.read(manifest,stage)}else null
        val appearance=ArchiveV2Appearance.read(manifest,stage,selection)
        require(appearance==null||appearanceRoot!=null){"外观恢复缺少设备文件目录。"}
        val stickerRecords=if("vault" in selection)manifest.records.filter{it.module=="vault"&&it.id.startsWith("vault_stickers:")}else emptyList()
        val stickers=stickerRecords.map{r->
            val raw=Json.parseToJsonElement(stage.verify(objects.getValue(r.recordObject),1800000).readBytes().decodeToString(throwOnInvalidSequence=true)).jsonObject
            require(raw.keys==setOf("kind","data")&&raw.getValue("kind").jsonPrimitive.content=="vault_stickers"&&r.mediaObjects.isEmpty())
            val row=raw.getValue("data").jsonObject
            require(r.id==LocalSideRecords.identity("vault_stickers",row)&&r.dependencies.toSet()==setOf("chat/"+row.getValue("conversation_id").jsonPrimitive.content,"attachments/"+row.getValue("attachment_id").jsonPrimitive.content))
            row
        }
        val side=ArchiveV2SideRecords.read(manifest,stage,selection,applicationId)
        val attachments=ArchiveV2Attachments.read(manifest,stage,selection)
        val attachmentMeta=attachments.associate{it.metadata.getValue("id").jsonPrimitive.content to it.metadata}
        val rows=ArchiveV2Knowledge.read(manifest,stage,extra,applicationId)
        val bytes=if(base.isEmpty())null else if(manifest.workspace=="backend")ArchiveV2CloudToLocal.convert(manifest,stage,base,selection) else bundle(manifest,stage,base)
        fun run(target:LocalPersistence,write:Boolean):LocalRestorePreview{
            val parents=bytes?.let{LocalTransferRestore.plannedParents(it,applicationId,base,target,attachmentMeta,snapshots)}
            val cache=RemoteCacheStore(target,strictReads=true)
            val existing=cache.conversations().map{it.id}.toSet()
            val detachedOwners=cache.conversations().filter{it.source=="saved_materials"}.map{it.id}.toSet()+incomingChatRows.filter{it["source"]==JsonPrimitive("saved_materials")}.map{it.getValue("id").jsonPrimitive.content}
            require(existing.none{LocalReplyRunStore(target).active(it)||LocalDreamLedger(target).active(it)}){"本机有窗口正在连续回复，请结束本组后再恢复归档。"}
            val histories=if(extra.any{it in LocalSoilStore.modules}||"attachments" in selection||selection.any{it in LocalSideRecords.modules||it in LocalDogtalkStore.modules})bytes?.let{LocalTransferRestore.plannedHistories(it,applicationId,base,target,attachmentMeta,snapshots)}?:existing.associateWith{requireNotNull(cache.history(it))} else emptyMap()
            val main=cache.conversations().filter{it.deletedAt==null&&it.roomType=="main"}.map{it.id}.toSet()+incomingChatRows.filter{it["room_type"]==JsonPrimitive("main")}.map{it.getValue("id").jsonPrimitive.content}
            val sources=cache.conversations().filter{it.deletedAt==null&&it.source=="rikkahub"}.mapNotNull{it.sourceWindowId}.toSet()+incomingChatRows.filter{it["source"]==JsonPrimitive("rikkahub")}.mapNotNull{it["source_window_id"]?.jsonPrimitive?.contentOrNull}
            val layoutCounts=if(layout!=null)mapOf(ArchiveV2ChatLayout.MODULE to ArchiveV2ChatLayout.apply(layout,target,main,sources,parents?.second.orEmpty(),write))else emptyMap()
            val report=bytes?.let{if(write)LocalTransferRestore.restoreStaged(it,applicationId,base,target,attachmentMeta,snapshots) else LocalTransferRestore.preview(it,applicationId,base,target,attachmentMeta,snapshots)}
            for((cid,value) in dreams){
                require(cid in (parents?.first?:existing)&&cid !in parents?.second.orEmpty()){"自主唤醒所属窗口存在冲突，未恢复。"}
                LocalDreamArchive(target).restore(cid,value,write)
            }
            val dreamArchive=LocalDreamArchive(target)
            val dreamByCid=dreams.toMap()
            for(item in attachments.filter{it.metadata.getValue("id").jsonPrimitive.content.startsWith("att_dream_")}){
                val cid=item.metadata.getValue("conversation_id").jsonPrimitive.content
                if(cid !in detachedOwners)dreamArchive.validateMediaOrigin(dreamByCid[cid]?:dreamArchive.export(cid),item.metadata,"image")
            }
            for(row in side.map{it.row}.filter{it.kind=="voice"&&it.data["source"]==JsonPrimitive("dream_tide")}){
                val cid=row.data.getValue("conversation_id").jsonPrimitive.content
                if(cid !in detachedOwners)dreamArchive.validateMediaOrigin(dreamByCid[cid]?:dreamArchive.export(cid),row.data,"voice")
            }
            for(row in rows.filter{it.module=="memory_pockets"&&(it.data["source_type"]==JsonPrimitive("dream_tide")||it.id.startsWith("pocket_dream_"))}){
                val cid=row.data.getValue("conversation_id").jsonPrimitive.content
                dreamArchive.validateCandidateOrigin(dreamByCid[cid]?:dreamArchive.export(cid),row.data)
            }
            val extras=ArchiveV2Knowledge.apply(rows,extra,target,write,parents?.first?:existing,parents?.second.orEmpty(),histories)
            val files=if("attachments" in selection)mapOf("attachments" to ArchiveV2Attachments.apply(attachments,target,histories,parents?.second.orEmpty(),write))else emptyMap()
            val sideCounts=if(selection.any{it in LocalSideRecords.modules}){
                val media=(LocalAttachmentStore(target).entries().map{it.metadata}+attachments.map{it.metadata}).distinctBy{it["id"]}
                val soil=(LocalSoilStore(target).read().history+rows.filter{it.kind=="thinking_soil_history"}.map{it.data}).distinctBy{it["conversation_id"] to it["assistant_message_id"]}
                val counts=ArchiveV2SideRecords.apply(side,selection,target,histories,parents?.second.orEmpty(),media,soil,write,detachedOwners)
                if("vault" in selection){
                    val stickerCount=LocalStickerLibrary(target).restoreRows(stickers,histories,parents?.second.orEmpty(),media,write)
                    val count=counts.getValue("vault")
                    counts+("vault" to count.copy(ready=count.ready+stickerCount.ready,existing=count.existing+stickerCount.existing))
                }else counts
            }else emptyMap()
            val dogtalkCounts=if(selection.any{it in LocalDogtalkStore.modules})ArchiveV2Dogtalk.apply(dogtalk,selection,target,histories,parents?.second.orEmpty(),write)else emptyMap()
            val appearanceCounts=if("appearance" in selection){
                val device=if(appearance!=null)ArchiveV2Appearance.apply(appearance,target,requireNotNull(appearanceRoot),write)else LocalRestoreCount(0,0,0)
                mapOf("appearance" to device)
            }else emptyMap()
            val journalCounts=if(journal!=null)mapOf("rest_journal" to LocalRestJournal(target).restoreArchive(journal,write))else emptyMap()
            return LocalRestorePreview(manifest.workspace,report?.counts.orEmpty()+extras+files+sideCounts+dogtalkCounts+appearanceCounts+layoutCounts+journalCounts,report?.unsupportedModules.orEmpty())
        }
        return if(confirm)store.atomic{run(it,true)}else store.readConsistent{run(it,false)}
    }
}
