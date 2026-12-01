package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.RemoteCacheStore
import kotlinx.serialization.json.*

internal object ArchiveV2ChatLayout {
    const val MODULE="chat_layout"
    const val ID="owner"
    private fun JsonObject.s(k:String)=getValue(k).jsonPrimitive.content
    private fun rows(o:JsonObject,k:String)=o.getValue(k).jsonArray.map{it.jsonObject}
    private fun id(v:JsonElement?)=v is JsonPrimitive&&v.isString&&Regex("[A-Za-z0-9_.:-]{1,160}").matches(v.content)
    private fun name(v:JsonElement?)=v is JsonPrimitive&&v.isString&&v.content.let{it.length in 1..80&&it.trim()==it&&it.none{c->c=='\r'||c=='\n'||c=='\t'}}
    private fun stamp(v:JsonElement?)=v is JsonPrimitive&&!v.isString&&(v.longOrNull?:-1)>=0
    fun tombstones(store:LocalPersistence):Set<String>{
        val saved=store.get(LocalRikkaImport.KEY).takeIf{it.isNotBlank()}?.let{Json.parseToJsonElement(it).jsonArray.map{v->v.jsonPrimitive.content}.toSet()}.orEmpty()
        return saved+RemoteCacheStore(store,strictReads=true).conversations().filter{it.source=="rikkahub"&&it.deletedAt!=null}.mapNotNull{it.sourceWindowId}
    }
    fun capture(store:LocalPersistence):JsonObject{
        val live=RemoteCacheStore(store,strictReads=true).conversations().filter{it.roomType=="main"&&it.deletedAt==null}.map{it.id}.toSet()
        val p=LocalChatPartitions(store).archiveSnapshot()
        val q=store.get(LocalChatProjects.KEY).takeIf{it.isNotBlank()}?.let{Json.parseToJsonElement(it).jsonObject}?:buildJsonObject{put("projects",JsonArray(emptyList()));put("memberships",JsonArray(emptyList()))}
        val projects=rows(q,"projects").map{JsonObject(it+mapOf("instructions" to (it["instructions"]?:JsonPrimitive("")),"instruction_mode" to (it["instruction_mode"]?:JsonPrimitive("inherit"))))}
        val parts=rows(p,"partitions")
        return buildJsonObject{
            put("id",ID);put("partitions",JsonArray(parts));put("projects",JsonArray(projects))
            put("partition_memberships",JsonArray(rows(p,"memberships").filter{it.s("conversation_id") in live&&parts.any{a->a.s("id")==it.s("partition_id")}}))
            put("project_memberships",JsonArray(rows(q,"memberships").filter{it.s("conversation_id") in live&&projects.any{a->a.s("id")==it.s("project_id")}}))
            put("rikkahub_tombstones",JsonArray(tombstones(store).sorted().map(::JsonPrimitive)))
        }.also(::validate)
    }
    fun validate(v:JsonObject){
        require(v.keys==setOf("id","partitions","partition_memberships","projects","project_memberships","rikkahub_tombstones")&&v.s("id")==ID)
        require(v.toString().encodeToByteArray().size<=1700000){"聊天组织超过 1700000 UTF-8 字节。"}
        val p=mutableSetOf<String>();val q=mutableSetOf<String>();val c=mutableSetOf<String>()
        for(r in rows(v,"partitions"))require(r.keys==setOf("id","name","created_at")&&id(r["id"])&&name(r["name"])&&stamp(r["created_at"])&&p.add(r.s("id")))
        for(r in rows(v,"projects")){
            val instructions=r["instructions"] as? JsonPrimitive
            require(r.keys==setOf("id","name","created_at","updated_at","instructions","instruction_mode")&&id(r["id"])&&name(r["name"])&&stamp(r["created_at"])&&stamp(r["updated_at"])&&instructions!=null&&instructions.isString&&instructions.content.length<=12000&&r.s("instruction_mode") in setOf("inherit","project_only")&&(r.s("instruction_mode")!="project_only"||instructions.content.isNotBlank())&&q.add(r.s("id")))
        }
        for((key,field,ids) in listOf(Triple("partition_memberships","partition_id",p),Triple("project_memberships","project_id",q)))for(r in rows(v,key))require(r.keys==setOf("conversation_id",field)&&id(r["conversation_id"])&&r.s(field) in ids&&c.add(r.s("conversation_id")))
        val tomb=v.getValue("rikkahub_tombstones").jsonArray
        require(tomb.all(::id)&&tomb.distinct().size==tomb.size)
    }
    fun read(m:ArchiveV2Manifest,stage:ArchiveV2Stage,selection:Set<String>):JsonObject?{
        if(MODULE !in selection)return null
        val r=m.records.filter{it.module==MODULE}.single()
        require(r.id==ID&&r.dependencies.isEmpty()&&r.mediaObjects.isEmpty())
        val bytes=stage.verify(m.objects.single{it.objectSha256==r.recordObject},1800000).readBytes()
        val raw=Json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence=true)).jsonObject
        require(raw.keys==setOf("kind","data")&&raw.s("kind")==MODULE)
        return raw.getValue("data").jsonObject.also(::validate)
    }
    fun apply(value:JsonObject?,store:LocalPersistence,liveMain:Set<String>,liveSources:Set<String>,conflicts:Set<String>,write:Boolean):LocalRestoreCount{
        if(value==null)return LocalRestoreCount(0,0,0)
        validate(value);val old=capture(store);var ready=0;var existing=0
        fun combine(key:String,identity:String):List<JsonObject>{
            val result=rows(old,key).toMutableList()
            for(r in rows(value,key)){
                val found=result.firstOrNull{it.s(identity)==r.s(identity)}
                require(found==null||found==r){"目标聊天组织存在不同内容，不覆盖。"}
                if(found==null){result.add(r);ready++}else existing++
            }
            return result
        }
        val parts=combine("partitions","id");val projects=combine("projects","id")
        val pm=combine("partition_memberships","conversation_id");val qm=combine("project_memberships","conversation_id")
        val assigned=(rows(value,"partition_memberships")+rows(value,"project_memberships")).map{it.s("conversation_id")}
        require(assigned.all{it in liveMain}){"聊天组织缺少所属主聊天窗口；请同时恢复聊天。"}
        require(assigned.none{it in conflicts}){"聊天组织关联的原窗口存在内容冲突，不覆盖。"}
        require(pm.map{it.s("conversation_id")}.toSet().intersect(qm.map{it.s("conversation_id")}.toSet()).isEmpty()){"目标窗口归属冲突，不覆盖。"}
        val incoming=value.getValue("rikkahub_tombstones").jsonArray.map{it.jsonPrimitive.content}.toSet()
        require(incoming.intersect(liveSources).isEmpty()){"已删除迁入来源与目标现有窗口冲突。"}
        val prior=old.getValue("rikkahub_tombstones").jsonArray.map{it.jsonPrimitive.content}.toSet()
        ready+=(incoming-prior).size;existing+=(incoming intersect prior).size
        if(write){
            store.put(LocalChatPartitions.KEY,buildJsonObject{put("partitions",JsonArray(parts));put("memberships",JsonArray(pm))}.toString())
            store.put(LocalChatProjects.KEY,buildJsonObject{put("projects",JsonArray(projects));put("memberships",JsonArray(qm))}.toString())
            store.put(LocalRikkaImport.KEY,JsonArray((prior+incoming).sorted().map(::JsonPrimitive)).toString())
        }
        return LocalRestoreCount(ready,existing,0)
    }
}
