package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.RemoteCacheStore
import kotlinx.serialization.json.*
import java.util.UUID

internal class PartitionFailure(val status:Int,val type:String,override val message:String):RuntimeException(message)

internal class LocalChatPartitions(private val store:LocalPersistence) {
    companion object { const val KEY="local.chat.partitions.v1" }
    private fun fail(status:Int,type:String,message:String):Nothing=throw PartitionFailure(status,type,message)
    private fun validId(value:JsonElement?):String {
        val s=(value as? JsonPrimitive)?.takeIf{it.isString}?.contentOrNull.orEmpty()
        if(!Regex("[A-Za-z0-9_:.\\-]{1,160}").matches(s))fail(400,"invalid_partition_id","分区或窗口 ID 无效。")
        return s
    }
    private fun label(value:JsonElement?):String {
        val s=(value as? JsonPrimitive)?.takeIf{it.isString}?.contentOrNull?.trim().orEmpty()
        if(s.isEmpty()||s.length>80||s.any{it=='\r'||it=='\n'||it=='\t'})fail(400,"invalid_partition_name","分区名称须为 1–80 个字符，不含换行或制表符。")
        return s
    }
    private fun eligible(p:LocalPersistence)=RemoteCacheStore(p,strictReads=true).conversations().filter{it.roomType=="main"&&it.deletedAt==null}
    private fun row(id:String,name:String)=buildJsonObject{put("id",id);put("name",name);put("created_at",System.currentTimeMillis())}
    private fun membership(cid:String,pid:String)=buildJsonObject{put("conversation_id",cid);put("partition_id",pid)}
    private fun read(p:LocalPersistence):JsonObject {
        val raw=p.get(KEY)
        if(raw.isNotBlank())return Json.parseToJsonElement(raw).jsonObject
        val legacy=eligible(p).filter{it.source=="rikkahub"}
        return buildJsonObject{
            put("partitions",JsonArray(if(legacy.isEmpty())emptyList()else listOf(buildJsonObject{put("id","legacy-rikkahub");put("name","RikkaHub");put("created_at",0L)})))
            put("memberships",JsonArray(legacy.map{membership(it.id,"legacy-rikkahub")}))
        }
    }
    internal fun archiveSnapshot():JsonObject=read(store)
    private fun rows(v:JsonObject,key:String)=v.getValue(key).jsonArray.map{it.jsonObject}
    private fun JsonObject.s(key:String)=getValue(key).jsonPrimitive.content
    private fun pack(parts:List<JsonObject>,members:List<JsonObject>)=buildJsonObject{
        put("partitions",JsonArray(parts));put("memberships",JsonArray(members))
    }
    fun execute(method:String,suffix:String,body:JsonObject):JsonObject=store.atomic{p->
        val old=read(p)
        val parts=rows(old,"partitions").toMutableList()
        val ids=parts.map{it.s("id")}.toSet()
        val live=eligible(p).map{it.id}.toSet()
        val members=rows(old,"memberships").filter{it.s("conversation_id") in live&&it.s("partition_id") in ids}.toMutableList()
        val result=when {
            suffix.isEmpty()&&method=="GET"->pack(parts,members)
            suffix.isEmpty()&&method=="POST"->{
                val part=row(UUID.randomUUID().toString(),label(body["name"]))
                parts.add(part);buildJsonObject{put("partition",part)}
            }
            suffix=="/membership"&&method=="PUT"->{
                val cid=validId(body["conversation_id"])
                val all=RemoteCacheStore(p,strictReads=true).conversations()
                val c=all.firstOrNull{it.id==cid&&it.deletedAt==null}?:fail(404,"conversation_not_found","聊天窗口不存在。")
                if(c.roomType!="main")fail(400,"partition_room_type","副聊天室不属于普通聊天分区。")
                val dest=body["partition_id"]
                val pid=if(dest==JsonNull)null else validId(dest)
                if(pid!=null&&LocalChatProjects(p).isMember(cid))fail(409,"partition_project_member","请先将窗口移出项目。")
                if(pid!=null&&pid !in ids)fail(409,"partition_move_conflict","窗口或目标分区已不存在，请刷新后重试。")
                members.removeAll{it.s("conversation_id")==cid}
                if(pid!=null)members.add(membership(cid,pid))
                buildJsonObject{put("membership",buildJsonObject{put("conversation_id",cid);put("partition_id",pid?.let(::JsonPrimitive)?:JsonNull)})}
            }
            suffix.startsWith("/")&&suffix!="/membership"&&method in setOf("PATCH","DELETE")->{
                val pid=validId(JsonPrimitive(suffix.drop(1)))
                val index=parts.indexOfFirst{it.s("id")==pid}
                if(index<0)fail(404,"partition_not_found","分区不存在。")
                if(method=="PATCH"){
                    val next=JsonObject(parts[index]+("name" to JsonPrimitive(label(body["name"]))))
                    parts[index]=next;buildJsonObject{put("partition",next)}
                }else{
                    parts.removeAt(index);val moved=members.count{it.s("partition_id")==pid}
                    members.removeAll{it.s("partition_id")==pid}
                    buildJsonObject{put("id",pid);put("moved_to_main",moved)}
                }
            }
            else->fail(405,"method_not_allowed","分区请求方式不受支持。")
        }
        val next=pack(parts,members).toString()
        if(p.get(KEY)!=next)p.put(KEY,next)
        JsonObject(result+("ok" to JsonPrimitive(true)))
    }
    // Caller already owns the workspace transaction. Do not nest atomic writes.
    fun prepareImport(target:String?){
        val old=read(store)
        if(target!=null&&rows(old,"partitions").none{it.s("id")==target})fail(409,"partition_not_found","目标分区不存在。")
        if(store.get(KEY).isBlank())store.put(KEY,old.toString())
    }
    fun attachImported(cid:String,target:String?){
        val old=read(store);val parts=rows(old,"partitions")
        if(target!=null&&parts.none{it.s("id")==target})fail(409,"partition_not_found","目标分区不存在。")
        val members=rows(old,"memberships").filterNot{it.s("conversation_id")==cid}+(if(target==null)emptyList()else listOf(membership(cid,target)))
        store.put(KEY,pack(parts,members).toString())
    }
    fun removeConversation(id:String){
        val raw=store.get(KEY);if(raw.isBlank())return
        val old=Json.parseToJsonElement(raw).jsonObject
        store.put(KEY,pack(rows(old,"partitions"),rows(old,"memberships").filterNot{it.s("conversation_id")==id}).toString())
    }
}
