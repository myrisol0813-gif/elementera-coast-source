package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.*
import kotlinx.serialization.json.*
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Base64
import java.util.UUID

/** Import into the same local canonical history and binary store used by chat. */
internal class LocalRikkaImport(private val store:LocalPersistence) {
    companion object { const val KEY="local.rikkahub.source-tombstones.v1" }
    private fun fail(type:String,message:String,status:Int=400):Nothing=throw PartitionFailure(status,type,message)
    private fun str(o:JsonObject,k:String):String?=(o[k] as? JsonPrimitive)?.takeIf{it.isString}?.contentOrNull
    private fun id(v:String?):String=v?.takeIf{Regex("[A-Za-z0-9_.:-]{1,160}").matches(it)}?:fail("invalid_rikkahub_import","来源、消息或附件 ID 无效。")
    private fun obj(v:JsonElement?):JsonObject=v as? JsonObject?:fail("invalid_rikkahub_import","记录不是对象。")
    private fun arr(v:JsonElement?,max:Int):List<JsonElement>{
        if(v==null)return emptyList()
        val a=v as? JsonArray?:fail("invalid_rikkahub_import","记录不是数组。")
        if(a.size>max)fail("rikkahub_import_limit","记录数量超过上限。",413)
        return a
    }
    private fun time(s:String?):String{
        if(s==null||runCatching{OffsetDateTime.parse(s)}.isFailure)fail("invalid_rikkahub_timestamp","消息时间缺失或没有有效时区。")
        return s
    }
    private fun uuid()=UUID.randomUUID().toString()
    private data class Original(val name:String,val mime:String,val bytes:ByteArray,val hash:String)
    private data class Message(val id:String,val role:String,val body:String,val timestamp:String,val model:String?,val refs:List<String>)
    fun deletedSource(c:RemoteConversation){
        if(c.source!="rikkahub"||c.sourceWindowId==null)return
        val old=tombstones(store)
        store.put(KEY,JsonArray((old+c.sourceWindowId).sorted().map(::JsonPrimitive)).toString())
    }
    private fun tombstones(p:LocalPersistence):Set<String>{
        val raw=p.get(KEY)
        return if(raw.isBlank())emptySet()else Json.parseToJsonElement(raw).jsonArray.map{it.jsonPrimitive.content}.toSet()
    }
    fun importWindow(input:JsonObject):JsonObject=store.atomic{p->
        val source=id(str(input,"source_window_id")?:str(input,"sourceWindowId"))
        val cache=RemoteCacheStore(p,strictReads=true)
        val existing=cache.conversations().firstOrNull{it.source=="rikkahub"&&it.sourceWindowId==source}
        if(existing!=null||source in tombstones(p))return@atomic buildJsonObject{
            put("status","skipped");put("reason",if(existing==null||existing.deletedAt!=null)"source_deleted" else "source_exists")
            put("source_window_id",source);put("message_count",0);put("attachment_count",0)
        }
        val title=str(input,"title")?:"未命名窗口"
        if(title.length>200||title.any{it=='\r'||it=='\n'||it=='\u0000'})fail("invalid_rikkahub_title","窗口标题无效或超过 200 字符。")
        val target=input["partition_id"]?.takeUnless{it==JsonNull}?.let{id((it as? JsonPrimitive)?.takeIf{v->v.isString}?.contentOrNull)}
        val partitions=LocalChatPartitions(p)
        // Initialize migration before inserting the new source conversation.
        partitions.prepareImport(target)
        val seen=mutableSetOf<String>();val references=mutableSetOf<String>();var refCount=0
        val messages=arr(input["messages"],1200).map{v->
            val m=obj(v);val mid=id(str(m,"id"));val role=str(m,"role");val text=str(m,"content")
            if(!seen.add(mid)||role !in setOf("user","assistant")||text==null)fail("invalid_rikkahub_message","消息 ID 重复或角色、正文无效。")
            val refs=arr(m["attachments"],12).map{id(str(obj(it),"id"))}
            if(refs.distinct().size!=refs.size)fail("duplicate_rikkahub_ref","同条消息重复引用附件。")
            if(text.isBlank()&&refs.isEmpty())fail("empty_rikkahub_message","存在空消息。")
            refCount+=refs.size;references.addAll(refs)
            val model=str(m,"model_id")?:str(m,"modelId")
            if(model!=null&&model.length>180)fail("invalid_rikkahub_model","模型标识超过 180 字符。")
            Message(mid,role!!,text,time(str(m,"created_at")?:str(m,"createdAt")),model,refs)
        }
        if(messages.isEmpty()||refCount>40)fail("rikkahub_import_limit","每窗口须有 1–1200 条消息，附件引用最多 40。",413)
        val originals=linkedMapOf<String,Original>()
        for(v in arr(input["attachments"],40)){
            val a=obj(v);val aid=id(str(a,"id"));val raw=str(a,"data_base64")?:str(a,"dataBase64")?:""
            if(aid in originals||aid !in references||raw.isEmpty()||raw.length%4!=0||raw.length>16*1024*1024)fail("invalid_rikkahub_attachment","附件重复、无归属或过大。")
            val bytes=try{Base64.getDecoder().decode(raw)}catch(e:IllegalArgumentException){fail("invalid_rikkahub_attachment","附件 Base64 无效。")}
            if(bytes.isEmpty()||bytes.size.toLong()>LocalAttachmentStore.MAX_BYTES)fail("rikkahub_attachment_limit","本机单个附件最多 8 MiB。",413)
            val size=a["byte_length"]?:a["byteLength"]
            if(size!=null&&(size as? JsonPrimitive)?.longOrNull!=bytes.size.toLong())fail("rikkahub_attachment_length","附件长度校验失败。")
            val digest=ArchiveV2Chunks.digest(bytes)
            val supplied=str(a,"sha256");if(!supplied.isNullOrEmpty()&&!supplied.equals(digest,true))fail("rikkahub_attachment_hash","附件 SHA-256 校验失败。")
            val name=str(a,"name")?:str(a,"filename")?:"附件"
            val mime=(str(a,"mime_type")?:str(a,"mimeType")?:"application/octet-stream").lowercase(java.util.Locale.ROOT)
            if(name.length !in 1..180||name.any{it=='\r'||it=='\n'||it=='\u0000'}||mime.length>120||!Regex("[a-z0-9.+-]+/[a-z0-9.+-]+").matches(mime))fail("invalid_rikkahub_attachment","附件名称或类型无效。")
            originals[aid]=Original(name,mime,bytes,digest)
        }
        if(references!=originals.keys)fail("rikkahub_attachment_missing","缺少附件原件，整窗未写入。")
        if(messages.sumOf{m->m.refs.sumOf{originals.getValue(it).bytes.size.toLong()}}>14L*1024*1024)fail("rikkahub_import_limit","整窗附件超过安全写入容量。",413)
        val cid=uuid();val turns=mutableListOf<RemoteTurn>();val files=LocalAttachmentStore(p)
        val stamp=System.currentTimeMillis()
        for(m in messages){
            val pending=turns.lastOrNull()
            val pair=m.role=="assistant"&&pending!=null&&pending.user.variants.isNotEmpty()&&pending.assistant.variantsByUserVariant.values.all{it.isEmpty()}
            val tid=if(pair)pending!!.id else uuid()
            val attachments=m.refs.map{ref->
                val a=originals.getValue(ref);val aid=uuid();val kind=if(a.mime in setOf("image/png","image/jpeg","image/webp"))"image" else "file"
                val metadata=buildJsonObject{put("id",aid);put("conversation_id",cid);put("turn_id",tid);put("kind",kind);put("name",a.name);put("mime",a.mime);put("size",a.bytes.size);put("created_at",stamp);put("updated_at",stamp)}
                files.publish(LocalAttachmentStore.Original(metadata,a.hash),a.bytes)
                RemoteAttachment(aid,kind,a.name,a.mime,a.bytes.size.toLong(),"chat-attachment:"+aid,Instant.ofEpochMilli(stamp).toString())
            }
            val variant=RemoteVariant(id=m.id,content=m.body,createdAt=m.timestamp,modelId=m.model?.takeIf{it.isNotEmpty()},messageSource="rikkahub",attachments=attachments)
            if(m.role=="user")turns.add(RemoteTurn(tid,user=RemoteUserBranch(0,listOf(variant)),assistant=RemoteAssistantBranches(mapOf("0" to 0),mapOf("0" to emptyList()))))
            else{
                val assistant=RemoteAssistantBranches(mapOf("0" to 0),mapOf("0" to listOf(variant)))
                if(pair)turns[turns.lastIndex]=pending!!.copy(assistant=assistant)else turns.add(RemoteTurn(tid,assistant=assistant))
            }
            if(turns.size>=400)fail("rikkahub_turn_limit","迁入须少于 400 轮，为续聊保留空间。",413)
        }
        val state=RemoteHistory(updatedAt=messages.last().timestamp,turns=turns,conversationId=cid)
        if(Json.encodeToString(RemoteHistory.serializer(),state).encodeToByteArray().size>1500000)fail("rikkahub_state_limit","窗口状态超过 1500000 UTF-8 字节。",413)
        fun clock(key:String,fallback:String)=input[key]?.jsonPrimitive?.longOrNull?.takeIf{it>0}?.let{Instant.ofEpochMilli(it).toString()}?:fallback
        val c=RemoteConversation(cid,title.ifBlank{"未命名窗口"},"main",clock("source_created_at_ms",messages.first().timestamp),clock("source_updated_at_ms",messages.last().timestamp),source="rikkahub",sourceWindowId=source,titleManual=true)
        cache.putHistory(cid,state);cache.putConversations(listOf(c)+cache.conversations())
        files.linkHistory(cid,state);partitions.attachImported(cid,target)
        buildJsonObject{put("status","imported");put("conversation_id",cid);put("source","rikkahub");put("source_window_id",source);put("message_count",messages.size);put("turn_count",turns.size);put("attachment_count",refCount);put("partition_id",target?.let(::JsonPrimitive)?:JsonNull)}
    }
}
