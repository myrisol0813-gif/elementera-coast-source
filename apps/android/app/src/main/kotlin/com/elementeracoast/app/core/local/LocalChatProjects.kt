package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.*
import kotlinx.serialization.json.*
import java.time.Instant
import java.util.UUID

/** Project membership is independent of conversation identity and normal partitions. */
internal class LocalChatProjects(private val store:LocalPersistence){
    companion object{const val KEY="local.chat.projects.v1"}
    private fun fail(type:String,message:String,status:Int=400):Nothing=throw PartitionFailure(status,type,message)
    private fun id(v:JsonElement?):String{
        val s=(v as? JsonPrimitive)?.takeIf{it.isString}?.contentOrNull.orEmpty()
        if(!Regex("[A-Za-z0-9_.:-]{1,160}").matches(s))fail("invalid_project_id","项目或窗口 ID 无效。")
        return s
    }
    private fun label(v:JsonElement?):String{
        val s=(v as? JsonPrimitive)?.takeIf{it.isString}?.contentOrNull?.trim().orEmpty()
        if(s.length !in 1..80||s.any{it=='\r'||it=='\n'||it=='\t'})fail("invalid_project_name","项目名称须为 1–80 个字符，不含换行或制表符。")
        return s
    }
    private fun pack(projects:List<JsonObject>,members:List<JsonObject>)=buildJsonObject{put("projects",JsonArray(projects));put("memberships",JsonArray(members))}
    private fun read(p:LocalPersistence):JsonObject=p.get(KEY).takeIf{it.isNotBlank()}?.let{Json.parseToJsonElement(it).jsonObject}?:pack(emptyList(),emptyList())
    private fun rows(o:JsonObject,k:String)=o.getValue(k).jsonArray.map{it.jsonObject}
    private fun JsonObject.s(k:String)=getValue(k).jsonPrimitive.content
    private fun member(cid:String,pid:String)=buildJsonObject{put("conversation_id",cid);put("project_id",pid)}
    fun isMember(cid:String):Boolean=rows(read(store),"memberships").any{it.s("conversation_id")==cid}
    data class Settings(val id:String,val name:String,val instructions:String,val mode:String)
    private fun settings(row:JsonObject)=Settings(row.s("id"),row.s("name"),row["instructions"]?.jsonPrimitive?.contentOrNull.orEmpty(),if(row["instruction_mode"]?.jsonPrimitive?.contentOrNull=="project_only")"project_only" else "inherit")
    private fun wire(s:Settings)=buildJsonObject{put("project_id",s.id);put("name",s.name);put("instructions",s.instructions);put("instruction_mode",s.mode)}
    fun context(cid:String):Settings?{
        if(cid.isBlank()||RemoteCacheStore(store,strictReads=true).conversations().none{it.id==cid&&it.roomType=="main"&&it.deletedAt==null})return null
        val old=read(store);val pid=rows(old,"memberships").firstOrNull{it.s("conversation_id")==cid}?.s("project_id")?:return null
        return rows(old,"projects").firstOrNull{it.s("id")==pid}?.let(::settings)
    }
    // Only called from the owning workspace transaction.
    fun removeConversation(cid:String){
        if(store.get(KEY).isBlank())return
        val old=read(store);store.put(KEY,pack(rows(old,"projects"),rows(old,"memberships").filterNot{it.s("conversation_id")==cid}).toString())
    }
    fun execute(method:String,suffix:String,body:JsonObject):JsonObject=store.atomic{p->
        val cache=RemoteCacheStore(p,strictReads=true);val old=read(p)
        val projects=rows(old,"projects").toMutableList()
        val ids=projects.map{it.s("id")}.toSet()
        val live=cache.conversations().filter{it.deletedAt==null&&it.roomType=="main"}.map{it.id}.toSet()
        val members=rows(old,"memberships").filter{it.s("conversation_id") in live&&it.s("project_id") in ids}.toMutableList()
        val now=System.currentTimeMillis()
        val result=when{
            suffix.isEmpty()&&method=="GET"->pack(projects.map{JsonObject(it.filterKeys{k->k !in setOf("instructions","instruction_mode")})},members)
            suffix.isEmpty()&&method=="POST"->{
                val row=buildJsonObject{put("id",UUID.randomUUID().toString());put("name",label(body["name"]));put("created_at",now);put("updated_at",now)}
                projects.add(row);buildJsonObject{put("project",row)}
            }
            suffix=="/membership"&&method=="PUT"->{
                val cid=id(body["conversation_id"]);val c=cache.conversations().firstOrNull{it.id==cid&&it.deletedAt==null}?:fail("conversation_not_found","窗口不存在。",404)
                if(c.roomType!="main")fail("project_room_type","副聊天室不能移入项目。")
                val pid=if(body["project_id"]==JsonNull)null else id(body["project_id"])
                if(pid!=null&&pid !in ids)fail("project_move_conflict","项目不存在，请刷新。",409)
                members.removeAll{it.s("conversation_id")==cid}
                if(pid!=null){
                    LocalChatPartitions(p).prepareImport(null)
                    LocalChatPartitions(p).removeConversation(cid)
                    members.add(member(cid,pid))
                }
                buildJsonObject{put("membership",buildJsonObject{put("conversation_id",cid);put("project_id",pid?.let(::JsonPrimitive)?:JsonNull)})}
            }
            suffix=="/conversation"&&method=="POST"->{
                val pid=id(body["project_id"])
                if(pid !in ids)fail("project_not_found","项目不存在。",404)
                val cid=UUID.randomUUID().toString();val stamp=Instant.ofEpochMilli(now).toString()
                val conversation=RemoteConversation(cid,"新聊天","main",stamp,stamp)
                cache.putHistory(cid,RemoteHistory(updatedAt=stamp,conversationId=cid));cache.putConversations(listOf(conversation)+cache.conversations())
                members.add(member(cid,pid))
                buildJsonObject{put("conversation",Json.encodeToJsonElement(RemoteConversation.serializer(),conversation))}
            }
            suffix.endsWith("/settings")&&method in setOf("GET","PUT")->{
                val pid=id(JsonPrimitive(suffix.removePrefix("/").removeSuffix("/settings")));val index=projects.indexOfFirst{it.s("id")==pid}
                if(index<0)fail("project_not_found","项目不存在。",404)
                if(method=="PUT"){
                    val instructions=(body["instructions"] as? JsonPrimitive)?.takeIf{it.isString}?.contentOrNull
                    val mode=(body["instruction_mode"] as? JsonPrimitive)?.contentOrNull
                    if(instructions==null||instructions.length>12000)fail("invalid_project_instructions","项目自定义最多 12000 字符。",413)
                    if(mode !in setOf("inherit","project_only"))fail("invalid_project_instruction_mode","项目自定义模式无效。")
                    if(mode=="project_only"&&instructions.isBlank())fail("empty_project_instructions","仅项目模式需要非空指令。")
                    projects[index]=JsonObject(projects[index]+mapOf("instructions" to JsonPrimitive(instructions),"instruction_mode" to JsonPrimitive(mode!!)))
                }
                buildJsonObject{put("settings",wire(settings(projects[index])))}
            }
            suffix.startsWith("/")&&suffix !in setOf("/membership","/conversation")&&method in setOf("PATCH","DELETE")->{
                val pid=id(JsonPrimitive(suffix.drop(1)));val index=projects.indexOfFirst{it.s("id")==pid}
                if(index<0)fail("project_not_found","项目不存在。",404)
                if(method=="PATCH"){
                    val row=JsonObject(projects[index]+mapOf("name" to JsonPrimitive(label(body["name"])),"updated_at" to JsonPrimitive(now)))
                    projects[index]=row;buildJsonObject{put("project",row)}
                }else{
                    projects.removeAt(index);val moved=members.count{it.s("project_id")==pid};members.removeAll{it.s("project_id")==pid}
                    buildJsonObject{put("id",pid);put("moved_to_main",moved)}
                }
            }
            else->fail("method_not_allowed","项目请求方式不受支持。",405)
        }
        val next=pack(projects,members).toString();if(p.get(KEY)!=next)p.put(KEY,next)
        JsonObject(result+("ok" to JsonPrimitive(true)))
    }
}
