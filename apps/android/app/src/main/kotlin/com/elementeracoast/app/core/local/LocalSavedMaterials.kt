package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.*
import kotlinx.serialization.json.*
import java.time.Instant
import java.util.UUID

/** Runs inside the same local transaction as the original window deletion. */
internal fun retainSavedMaterials(store:LocalPersistence,source:RemoteConversation){
    val cid=source.id
    val side=LocalSideRecords(store);val rows=side.rows()
    fun JsonObject.value(k:String)=this[k]?.jsonPrimitive?.contentOrNull
    val treasures=rows.filter{it.kind=="vault_treasures"&&it.data.value("conversation_id")==cid}
    val stickers=LocalStickerLibrary(store)
    val originals=LocalAttachmentStore(store)
    val kept=treasures.filter{it.data.value("kind") in setOf("image","file")}.mapNotNull{it.data.value("source_id")}.toSet()+
        stickers.listOwner().filter{it.conversationId==cid}.map{it.attachmentId}+
        originals.entries().filter{it.metadata.value("conversation_id")==cid&&it.metadata.value("id")?.startsWith("att_dream_")==true&&it.metadata["turn_id"]==JsonNull}.mapNotNull{it.metadata.value("id")}
    val memory=LocalMemoryStore(store);val old=memory.snapshot()
    val scoped=old.entries.filter{it.value("conversation_id")==cid}
    val historical=old.pockets.filter{it.value("conversation_id")==cid&&it["deleted_at"]!=JsonNull}
    val independentVoice=rows.any{it.kind=="voice"&&it.data.value("conversation_id")==cid&&it.data.value("source")=="dream_tide"&&it.data["turn_id"]==JsonNull}
    val owner="saved-materials:"+UUID.randomUUID()
    if(treasures.isNotEmpty()||kept.isNotEmpty()||scoped.isNotEmpty()||historical.isNotEmpty()||independentVoice){
        val cache=RemoteCacheStore(store,strictReads=true);val now=Instant.now().toString()
        val c=RemoteConversation(owner,"独立珍藏（原聊天已删除）","main",now,now,source="saved_materials",sourceWindowId=cid,titleManual=true)
        cache.putConversations(cache.conversations()+c)
        cache.putHistory(owner,RemoteHistory(conversationId=owner,updatedAt=now))
        originals.moveSavedOriginals(cid,owner,kept)
        stickers.moveSavedOriginals(cid,owner)
    }
    side.removeConversation(cid,owner,kept)
    fun detached(r:JsonObject)=JsonObject(r+("conversation_id" to JsonPrimitive(owner)))
    memory.write(old.copy(entries=old.entries.map{if(it in scoped)detached(it) else it},
        pockets=old.pockets.mapNotNull{if(it.value("conversation_id")!=cid)it else if(it in historical)detached(it) else null}))
    val calendar=LocalCalendarStore(store)
    calendar.restoreSnapshot(JsonArray(calendar.snapshot().map{v->val row=v.jsonObject;if(row.value("conversation_id")==cid)JsonObject(row-setOf("conversation_id","source_turn_id"))else row}))
}


internal fun retainedFiles(store:LocalPersistence,cid:String):Set<String>{
    fun JsonObject.field(k:String)=this[k]?.jsonPrimitive?.contentOrNull
    return LocalSideRecords(store).rows().filter{it.kind=="vault_treasures"&&it.data.field("conversation_id")==cid&&
        it.data.field("kind") in setOf("file","image")}.mapNotNull{it.data.field("source_id")}.toSet()+
        LocalStickerLibrary(store).listOwner().filter{it.conversationId==cid}.map{it.attachmentId}
}

// Called exclusively in the same atomic deletion as the revision-checked history.
internal fun removeMessageRecords(store:LocalPersistence,cid:String,old:RemoteHistory,next:RemoteHistory){
    fun RemoteHistory.variants()=turns.flatMap{it.user.variants+it.assistant.variantsByUserVariant.values.flatten()}
    fun List<RemoteVariant>.files()=flatMap{v->v.attachments.map{it.id}}.toSet()
    val before=old.variants();val after=next.variants()
    val messages=before.map{it.id}.toSet()-after.map{it.id}.toSet()
    val turns=old.turns.map{it.id}.toSet()-next.turns.map{it.id}.toSet()
    val dropped=before.files()-after.files()
    val keep=retainedFiles(store,cid)
    val originals=LocalAttachmentStore(store)
    originals.removeReferences(cid,dropped,keep,turns)
    LocalSideRecords(store).removeReferences(cid,dropped-keep,messages,turns,after.flatMap{it.voiceIds}.toSet())
    messages.forEach{store.remove("local.echo.$cid.$it")}
    LocalReplyRunStore(store).removeSettled(cid,turns)
}
