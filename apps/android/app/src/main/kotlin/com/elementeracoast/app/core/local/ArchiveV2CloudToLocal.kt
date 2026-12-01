package com.elementeracoast.app.core.local

import kotlinx.serialization.json.*
import java.time.Instant

/** Only cloud rows that the current local store can represent without loss.
 * A related media/soil/collection row must not silently disappear. */
internal object ArchiveV2CloudToLocal {
    val supportedModules=setOf("chat","calendar","model_profile","daily")
    private fun JsonObject.string(key:String)=getValue(key).jsonPrimitive.content
    private fun iso(v:JsonElement):JsonElement=if(v==JsonNull)JsonNull else JsonPrimitive(Instant.ofEpochMilli(v.jsonPrimitive.long).toString())
    private fun verifyKeys(v:JsonObject,keys:Set<String>){require(v.keys==keys){"云端记录字段不兼容，未恢复。"}}
    fun convert(manifest:ArchiveV2Manifest,stage:ArchiveV2Stage,selection:Set<String>,allSelected:Set<String> = selection):ByteArray {
        ArchiveV2Manifests.validate(manifest)
        require(manifest.workspace=="backend"&&manifest.applicationId in setOf("com.elementeracoast.app","com.elementeracoast.source")&&selection.isNotEmpty()&&supportedModules.containsAll(selection))
        require(selection.all { k->manifest.modules.any { it.module==k&&it.coverage!="unavailable" } })
        val objects=manifest.objects.associateBy { it.objectSha256 }
        val chosen=manifest.records.filter { it.module in selection }
        require(chosen.sumOf { objects.getValue(it.recordObject).size }<=CoastTransferCodec.MAX_BYTES)
        val chats=mutableListOf<JsonElement>();val calendar=mutableListOf<JsonElement>()
        var profile:JsonElement=JsonNull
        val dailyRows=mutableListOf<ArchiveV2Daily.Row>()
        for(r in chosen){
            require(r.mediaObjects.isEmpty()&&(r.module in setOf("calendar","daily")||r.dependencies.isEmpty())){"此记录关联目标本机暂不能恢复的资料。"}
            if(r.module=="chat")require(manifest.records.none { it.module !in allSelected&&"chat/"+r.id in it.dependencies }){"聊天关联的归档模块未全部选择；请同时选择关联资料，或取消聊天。"}
            val d=objects.getValue(r.recordObject)
            val raw=Json.parseToJsonElement(stage.verify(d,CoastTransferCodec.MAX_BYTES.toLong()).readBytes().decodeToString(throwOnInvalidSequence=true)).jsonObject
            verifyKeys(raw,setOf("kind","data"));require(r.module=="daily"||raw.string("kind")==r.module)
            val data=raw.getValue("data").jsonObject
            when(r.module){
                "daily"->dailyRows.add(ArchiveV2Daily.Row(r,raw.string("kind"),data))
                "chat"->{
                    verifyKeys(JsonObject(data.filterKeys{it!="dream_tide"}),setOf("conversation","history_json","history_updated_at"))
                    val c=data.getValue("conversation").jsonObject
                    verifyKeys(c,setOf("id","title","room_type","created_at","updated_at","deleted_at","title_manual","title_generated_at","title_model_id","source","source_window_id"))
                    require(c.string("id")==r.id&&c["deleted_at"]==JsonNull)
                    val fields=c.toMutableMap()
                    for(k in listOf("created_at","updated_at","title_generated_at"))fields[k]=iso(c.getValue(k))
                    val flag=c.getValue("title_manual").jsonPrimitive.int
                    require(flag in 0..1);fields["title_manual"]=JsonPrimitive(flag==1)
                    val h=Json.parseToJsonElement(data.string("history_json")).jsonObject
                    require(h["conversation_id"]==null||h["conversation_id"]==JsonNull||h.string("conversation_id")==r.id)
                    val historyTime=Instant.parse(h.string("updated_at")).toEpochMilli()
                    val storageTime=data.getValue("history_updated_at").jsonPrimitive.long
                    require(storageTime>=0&&"archive_storage_updated_at" !in h){"历史存储时间无效。"}
                    val historyFields=h+("conversation_id" to JsonPrimitive(r.id))
                    val preserved=if(storageTime==historyTime)historyFields else historyFields+("archive_storage_updated_at" to JsonPrimitive(storageTime))
                    chats.add(buildJsonObject { put("conversation",JsonObject(fields));put("history",JsonObject(preserved)) })
                }
                "model_profile"->{
                    verifyKeys(data,setOf("id","assistant_avatar_dataurl","current_chat_model","current_image_model","model_box_json","updated_at"))
                    require(r.id=="owner"&&data.string("id")=="owner"&&profile==JsonNull)
                    val box=Json.parseToJsonElement(data.string("model_box_json")).jsonObject
                    verifyKeys(box,setOf("chat","free","image"))
                    require(box.values.all { it is JsonArray && it.size<=60 && it.all { v->v is JsonPrimitive&&v.isString&&v.content.length<=180 } })
                    val stamp=data.getValue("updated_at").jsonPrimitive.long
                    require(stamp>=0)
                    profile=buildJsonObject {
                        for(k in listOf("assistant_avatar_dataurl","current_chat_model","current_image_model")){
                            val value=data.getValue(k)
                            require(value==JsonNull||value is JsonPrimitive&&value.isString)
                            put(k,if(value==JsonNull)JsonPrimitive("") else value)
                        }
                        put("model_box",box);put("updated_at",stamp)
                    }
                }
                "calendar"->{
                    verifyKeys(data,setOf("id","day","kind","title","body","recurrence","author","source","conversation_id","source_turn_id","tool_call_id","model_label","created_at","updated_at","anniversary_start_day","anniversary_mode","anniversary_target_days","anniversary_pinned"))
                    require(data.string("id")==r.id)
                    val parent=data["conversation_id"]?.jsonPrimitive?.contentOrNull
                    require(r.dependencies==if(parent==null)emptyList() else listOf("chat/"+parent)){"日历来源与归档依赖不一致。"}
                    require(parent!=null||data["source_turn_id"]==JsonNull)
                    require(data.string("author") in setOf("owner","assistant"))
                    val pin=data.getValue("anniversary_pinned").jsonPrimitive.int;require(pin in 0..1)
                    val row=buildJsonObject {
                        for(k in listOf("id","day","kind","title","body","recurrence","author","source","created_at","updated_at"))put(k,data.getValue(k))
                        for(k in listOf("model_label","tool_call_id","conversation_id","source_turn_id"))data.getValue(k).takeIf { it!=JsonNull }?.let { put(k,it) }
                        // Keep explicit no-chat-turn provenance for independent activity.
                        if(data["source_turn_id"]==JsonNull&&data["source"] in setOf(JsonPrimitive("chat_tool"),JsonPrimitive("coast_chat"))&&
                            data["tool_call_id"]?.jsonPrimitive?.contentOrNull.orEmpty().startsWith("dream:"))put("source_turn_id",JsonNull)
                        put("occurrence_day",data.getValue("day"))
                        if(data["anniversary_mode"]!=JsonNull)putJsonObject("anniversary"){
                            put("startDay",data.getValue("anniversary_start_day"));put("mode",data.getValue("anniversary_mode"));put("targetDays",data.getValue("anniversary_target_days"));put("pinned",pin==1)
                        }else require(data["anniversary_start_day"]==JsonNull&&data["anniversary_target_days"]==JsonNull&&pin==0)
                    }
                    calendar.add(row)
                }
            }
        }
        val daily=ArchiveV2Daily.convert(dailyRows)
        return CoastTransferCodec.encode(buildJsonObject {
            put("applicationId",manifest.applicationId);put("workspace","backend");put("exportedAt",manifest.exportedAt)
            put("includedModules",JsonArray(selection.sorted().map(::JsonPrimitive)))
            put("conversations",JsonArray(chats));put("calendar",JsonArray(calendar));put("moments",daily.moments);put("diaries",daily.diaries);put("profile",profile);put("dailyProfile",daily.profile)
        })
    }
}
