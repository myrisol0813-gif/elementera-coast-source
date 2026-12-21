package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.*
import com.elementeracoast.app.BuildConfig
import java.time.Instant
import java.util.UUID
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.*
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer

/**
 * In-process implementation of the shared Native data contract.
 * No server, socket, cookie, or cloud fallback. Unsupported operations fail explicitly.
 * The existing repositories, chat branching and UI remain the same.
 */
class LocalCoastTransport(private val store: LocalPersistence,
    private val web:LocalIndependentWeb?=null,
    private val voice:LocalVoiceProvider?=null,
    private val providerCatalog: () -> RemoteModelCatalogResponse = { RemoteModelCatalogResponse(ok = true) }
) : Interceptor {
    internal var dreamCanArm:((String)->Boolean)?=null
    internal var dreamChanged:(()->Unit)?=null
    internal var dreamPlan:com.elementeracoast.app.feature.chatgpt.NativeDreamPlanRoute?=null
    internal var imageConfig:(String)->LocalProviderConfig?={null}
    private val cache = RemoteCacheStore(store)
    private val calendar = LocalCalendarStore(store)
    private val knowledge = LocalKnowledgeStore(store,web,voice)
    private val memory = LocalMemoryStore(store)
    private val portraits = LocalPortraitStore(store)
    private val soil = LocalSoilStore(store)
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }
    private val toolSessions=linkedMapOf<String,LocalToolSession>()
    private val media = "application/json; charset=utf-8".toMediaType()

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        // Never proceed to a real network, even for an unexpected host.
        return try {
            if (request.url.host != HOST) failure(request, 403, "local_boundary", "本机模式禁止连接前端服务器。")
            else if(request.url.encodedPath=="/api/chat/native-tool"&&request.method=="POST") executeNativeTool(request){!chain.call().isCanceled()}
            else if(request.url.encodedPath=="/api/voice/clips"&&request.method=="POST") {
                val provider=voice?:throw VoiceFailure("voice_not_configured","请在模型箱配置本机语音。",503)
                val clip=generateLocalManualVoice(store,provider,body(request))
                response(request,201,buildJsonObject{put("ok",true);put("clip",clip)})
            }
            else if(request.url.encodedPath=="/api/chat/image-generate"&&request.method=="POST") response(request,201,runLocalManualImageGeneration(store,imageConfig(cache.profile()?.currentImageModel.orEmpty()),body(request)))
            else synchronized(this){route(request)}
        } catch (_: HistoryConflict) {
            failure(request,409,"history_changed","聊天记录已变化，本次没有覆盖已保存的记录。")
        } catch (error: ManualImageFailure) {
            failure(request,error.status,error.type,error.message)
        } catch (error: VoiceFailure) {
            failure(request,error.status,error.type,error.message)
        } catch (error: PartitionFailure) {
            failure(request,error.status,error.type,error.message)
        } catch (error: LocalCalendarError) {
            failure(request, error.status, error.type, error.message.orEmpty())
        } catch (error: LocalToolFailure) {
            failure(request,409,error.code,error.message.orEmpty())
        } catch (error: IllegalArgumentException) {
            failure(request, 400, "local_validation", error.message?.take(240) ?: "本机资料未通过校验。")
        } catch (_: Exception) {
            failure(request, 500, "local_storage_error", "本机读写失败，原始资料未自动转发到服务器。")
        }
    }

    private fun executeNativeTool(r:Request,active:()->Boolean):Response {
            val b=body(r)
            val request=json.decodeFromJsonElement(RemoteChatRequest.serializer(),b)
            val session=synchronized(this){toolSessions[request.conversationId+":"+request.messageId]}
                ?:return failure(r,403,"local_tool_session_missing","本轮没有已授权的本机工具会话。")
            val call=b.getValue("tool_call").jsonObject
            val fn=call.getValue("function").jsonObject
            val result=session.executeWhileActive(call.str("id").orEmpty(),fn.str("name").orEmpty(),fn.str("arguments").orEmpty(),active)
            val privateContinuation=if(fn.str("name")=="image_generate"&&result.ok)session.takePrivateContinuation()else emptyList()
            return response(r,200,element(RemoteNativeToolResult.serializer(),result.copy(privateContinuation=privateContinuation)).jsonObject)
    }

    fun uploadAttachment(cid:String,name:String,mime:String,bytes:ByteArray):RemoteAttachment=synchronized(this){
        require(conversationExists(cid)){"附件所属窗口不存在。"}
        store.atomic{LocalAttachmentStore(it).upload(cid,name,mime,bytes)}
    }
    internal fun importLocalBook(payload:JsonObject):JsonObject=synchronized(this){store.atomic{LocalSideRecords(it).importBook(payload)}}
    private fun now() = Instant.now().toString()
    private fun id() = UUID.randomUUID().toString()
    private fun body(request: Request): JsonObject {
        val buffer = Buffer()
        request.body?.writeTo(buffer)
        val raw = buffer.readUtf8()
        return if (raw.isBlank()) JsonObject(emptyMap()) else json.parseToJsonElement(raw).jsonObject
    }
    private fun JsonObject.str(key: String): String? = (get(key) as? JsonPrimitive)?.contentOrNull
    private fun <T> element(serializer: KSerializer<T>, value: T) = json.encodeToJsonElement(serializer, value)
    private fun response(request: Request, code: Int, payload: JsonObject): Response = Response.Builder()
        .request(request).protocol(Protocol.HTTP_1_1).code(code)
        .message(if (code in 200..299) "OK" else "Local workspace")
        .body(payload.toString().toResponseBody(media)).build()
    private fun ok(request: Request, vararg entries: Pair<String, JsonElement>): Response =
        response(request, 200, JsonObject(mapOf("ok" to JsonPrimitive(true)) + entries.toMap()))
    private fun failure(request: Request, code: Int, type: String, message: String) =
        response(request, code, buildJsonObject {
            put("ok", false)
            putJsonObject("error") { put("type", type); put("message", message) }
        })
    private fun unsupported(request: Request) =
        failure(request, 501, "local_not_implemented", "该功能尚未接入本机执行层；不会回退到在线前端。")
    private fun missing(request: Request) = failure(request, 404, "local_not_found", "本机记录不存在。")
    private fun <T> array(serializer: KSerializer<T>, values: List<T>) =
        JsonArray(values.map { element(serializer, it) })
    private fun conversationExists(id: String) = cache.conversations().any { it.id == id }

    private class HistoryConflict: RuntimeException()

    private fun route(r: Request): Response {
        val path = r.url.encodedPath
        val method = r.method
        if (path == "/api/chat/dream-tide" || path == "/api/chat/dream-tide/notes" || path == "/api/chat/dream-tide/activity" || path == "/api/chat/dream-tide/reply" || path == "/api/chat/dream-tide/arrival") {
            val b=if(method=="POST")body(r)else JsonObject(emptyMap())
            val cid=if(method=="POST")b.str("conversation_id").orEmpty()else r.url.queryParameter("conversation_id").orEmpty()
            if(cache.conversations().none{it.id==cid&&it.roomType=="main"&&it.source=="coast"&&it.deletedAt==null})return missing(r)
            if(method=="GET"&&path=="/api/chat/dream-tide/arrival"){
                val latest=cache.history(cid)?.turns?.lastOrNull{it.turnType=="dream_tide"}?.id
                return ok(r,"turn_id" to (latest?.let(::JsonPrimitive)?:JsonNull))
            }
            val ledger=LocalDreamLedger(store)
            val previous=ledger.settings(cid)
            val ready=BuildConfig.LOCAL_DREAM_EXECUTION_ENABLED&&dreamCanArm!=null
            fun payload(settings:DreamSettings)=element(DreamSettingsResponse.serializer(),DreamSettingsResponse(ok=true,settings=settings,executionAvailable=ready,schedulerConfigured=ready,planExecutionAvailable=ready&&dreamPlan!=null,planStatus=if(settings.modelId?.startsWith("chatgpt-plan:")==true)dreamPlan?.status(cid,settings.grantRevision(),settings.modelId)else null,planRequestLimit=dreamPlan?.requestLimit(cid,settings.grantRevision(),settings.modelId),schedule=ledger.scheduleView(cid))).jsonObject
            if(method=="GET"){
                if(path=="/api/chat/dream-tide")return response(r,200,payload(previous))
                val offset=r.url.queryParameter("offset")?.toIntOrNull()?:0
                require(offset>=0)
                if(path=="/api/chat/dream-tide/notes")return response(r,200,LocalDreamArchive(store).notes(cid,offset))
                if(path=="/api/chat/dream-tide/activity"){
                    val mediaId=r.url.queryParameter("media_id")
                    require(mediaId==null||mediaId.matches(Regex("(att|voice)_dream_[A-Za-z0-9_.:-]{1,149}")))
                    return response(r,200,LocalDreamArchive(store).activity(cid,offset,mediaId))
                }
            }
            if(method=="POST"&&path=="/api/chat/dream-tide/reply"){
                if(!LocalDreamArchive(store).reply(cid,b.str("claim_id").orEmpty(),b.str("reply_id").orEmpty(),b.str("body").orEmpty()))
                    return failure(r,409,"dream_reply_conflict","自主手记不存在或回复身份冲突。")
                return ok(r)
            }
            if(method!="POST"||path!="/api/chat/dream-tide")return unsupported(r)
            val request=json.decodeFromJsonElement(DreamSettingsRequest.serializer(),b)
            if(!b.containsKey("revision")||request.revision!=previous.revision)return failure(r,409,"dream_tide_conflict","设置已改变，请刷新。")
            val isPlan=request.modelId?.startsWith("chatgpt-plan:")==true
            val planArm=isPlan&&request.action=="arm"
            if(isPlan&&request.action=="save"&&previous.enabled&&dreamPlan?.requestLimit(cid,previous.grantRevision(),previous.modelId)?.let{it!=request.planRequestLimit}==true)return failure(r,409,"dream_reauthorization_required","修改套餐请求次数须重新授权。")
            val saved=if(planArm){
                val route=dreamPlan
                if(!ready||route==null||!request.confirmExecution||!request.confirmPlanSoftBudget||request.planRequestLimit !in 1..2147483646)return failure(r,409,"dream_plan_not_available","套餐自主唤醒未开放，或缺少独立软预算确认。")
                val lease=LocalDreamRuntime.acquire()?:return failure(r,409,"dream_tide_busy","当前有活动或聊天正在执行。")
                try{
                    val nextRevision=UUID.randomUUID().toString()
                    if(ledger.settings(cid).revision!=request.revision)return failure(r,409,"dream_tide_conflict","设置已改变，请刷新。")
                    val granted=try{kotlinx.coroutines.runBlocking{route.grant(cid,nextRevision,request.modelId.orEmpty(),true,request.planRequestLimit)}}catch(_:Exception){false}
                    if(!granted)return failure(r,409,"dream_plan_grant_unavailable","当前账号或模型未获授权，请重新连接套餐并刷新模型目录。")
                    ledger.configure(cid,request,true,planRevision=nextRevision)?:run{route.revoke(cid);return failure(r,409,"dream_tide_conflict","设置已变化，未授权。")}
                }finally{lease.close()}
            }else{
                val mayArm=ready&&request.confirmExecution&&request.modelId?.let{dreamCanArm?.invoke(it)}==true
                if(request.action=="arm"&&!mayArm)return failure(r,409,"dream_tide_not_available","本机自主唤醒尚未开放，或所选供应商不可用。")
                (ledger.configure(cid,request,mayArm)?:return failure(r,409,"dream_tide_conflict","设置已变化或活动尚未结束。")).also{if(!it.enabled||!isPlan)dreamPlan?.revoke(cid)}
            }
            dreamChanged?.invoke()
            return response(r,200,payload(saved))
        }
        if(path=="/api/rikkahub/import"){
            if(method!="POST")return failure(r,405,"method_not_allowed","仅支持 POST。")
            if((r.body?.contentLength()?:0)>14*1024*1024)return failure(r,413,"rikkahub_import_limit","单窗请求超过 14 MiB。")
            val result=LocalRikkaImport(store).importWindow(body(r))
            return response(r,if(result["status"]==JsonPrimitive("imported"))201 else 200,buildJsonObject{put("ok",true);put("import",result)})
        }
        if(path=="/api/chat/projects"||path.startsWith("/api/chat/projects/")){
            val payload=if(method=="GET"||method=="DELETE")JsonObject(emptyMap())else{
                if((r.body?.contentLength()?:0)>(if(path.endsWith("/settings"))80L else 16L)*1024)return failure(r,400,"invalid_project_request","项目请求超过大小限制。")
                body(r)
            }
            return response(r,if(method=="POST")201 else 200,LocalChatProjects(store).execute(method,path.removePrefix("/api/chat/projects"),payload))
        }
        if(path=="/api/chat/partitions"||path.startsWith("/api/chat/partitions/")){
            val payload=if(method=="GET"||method=="DELETE")JsonObject(emptyMap())else{
                if((r.body?.contentLength()?:0)>16*1024)return failure(r,400,"invalid_partition_request","分区请求超过 16 KiB。")
                body(r)
            }
            return response(r,if(method=="POST"&&path=="/api/chat/partitions")201 else 200,LocalChatPartitions(store).execute(method,path.removePrefix("/api/chat/partitions"),payload))
        }
        if (path == "/api/chat/conversations") {
            if (method == "GET") return ok(r, "conversations" to array(RemoteConversation.serializer(), cache.conversations().filter{it.source!="saved_materials"}))
            if (method == "POST") {
                val b = body(r)
                val room = b.str("room_type").orEmpty().takeIf { it in setOf("main", "radio", "lighthouse") } ?: "main"
                val c = RemoteConversation(id(), b.str("title").orEmpty().trim().ifBlank { "新聊天" }, room, now(), now())
                cache.putHistory(c.id, RemoteHistory(conversationId = c.id, updatedAt = c.updatedAt ?: now()))
                cache.putConversations(listOf(c) + cache.conversations())
                return ok(r, "conversation" to element(RemoteConversation.serializer(), c))
            }
        }
        if (path.startsWith("/api/chat/conversations/")) {
            val cid = r.url.pathSegments.last()
            val all = cache.conversations()
            val current = all.firstOrNull { it.id == cid } ?: return missing(r)
            if (method == "PATCH") {
                val next = current.copy(title = body(r).str("title").orEmpty().trim().ifBlank { "新聊天" }, updatedAt = now())
                cache.putConversations(all.map { if (it.id == cid) next else it })
                return ok(r, "conversation" to element(RemoteConversation.serializer(), next))
            }
            if (method == "DELETE") {
                if(current.source=="saved_materials")return failure(r,409,"saved_materials","独立珍藏请从对应资料入口管理。")
                if(LocalReplyRunStore(store).active(cid)||LocalDreamLedger(store).active(cid))return failure(r,409,"generation_active","当前窗口正在执行活动。")
                store.atomicDelete{staged->
                    require(!LocalReplyRunStore(staged).active(cid)&&!LocalDreamLedger(staged).active(cid)){"窗口正在自主唤醒。"}
                    retainSavedMaterials(staged,current)
                    LocalDogtalkStore(staged).deleteConversation(cid)
                    LocalDreamArchive(staged).remove(cid)
                    val c=RemoteCacheStore(staged,strictReads=true)
                    val history=c.history(cid)
                    LocalReplyRunStore(staged).removeConversation(cid,history)
                    history?.turns.orEmpty().flatMap{it.user.variants+it.assistant.variantsByUserVariant.values.flatten()}.forEach{staged.remove("local.echo."+cid+"."+it.id)}
                    staged.remove("remote.cache.memory-pockets."+cid+".v1")
                    c.putConversations(c.conversations().filterNot{it.id==cid});c.removeHistory(cid)
                    LocalRikkaImport(staged).deletedSource(current)
                    LocalChatProjects(staged).removeConversation(cid)
                    LocalChatPartitions(staged).removeConversation(cid)
                    LocalAttachmentStore(staged).deleteConversation(cid)
                    val s=LocalSoilStore(staged);val old=s.read()
                    s.write(LocalSoilStore.Rows(old.current.filterNot{it["conversation_id"]?.jsonPrimitive?.content==cid},old.history.filterNot{it["conversation_id"]?.jsonPrimitive?.content==cid}))
                    val audit=LocalToolAudit(staged);audit.write(audit.read().filterNot{it["conversation_id"]?.jsonPrimitive?.content==cid})
                }
                toolSessions.keys.removeAll{it.startsWith(cid+":")}
                return ok(r)
            }
        }
        if (path == "/api/chat/history") {
            val cid = r.url.queryParameter("conversation_id").orEmpty()
            if (!conversationExists(cid)) return missing(r)
            if (method == "GET") {
                LocalReplyRunStore(store).recover(cid)
                val h=store.readConsistent{s->val c=RemoteCacheStore(s,strictReads=true);val old=c.history(cid)?:RemoteHistory(conversationId=cid)
                    if(LocalReplyRunStore(s).active(cid)||LocalDreamLedger(s).active(cid))old else {val next=LocalImageRecovery.recover(old);if(next!=old){c.putHistory(cid,next);requireNotNull(c.history(cid))}else old}}
                return ok(r,"source" to JsonPrimitive("local"),"history" to element(RemoteHistory.serializer(),LocalHistoryRevision.receipt(h)))
            }
            if (method == "PUT") {
                if(cache.conversations().any{it.id==cid&&it.source=="saved_materials"})return failure(r,409,"saved_materials","独立珍藏不能写入聊天记录。")
                val input=json.decodeFromJsonElement(RemoteHistory.serializer(),body(r))
                val h=store.readConsistent{s->
                    val c=RemoteCacheStore(s,strictReads=true)
                    val old=c.history(cid)?:RemoteHistory(conversationId=cid)
                    require(!LocalReplyRunStore(s).active(cid)&&!LocalDreamLedger(s).active(cid)){"当前窗口正在执行活动。"}
                    val base=r.header("X-Coast-Base-Revision")
                    if(base!=null&&base!=LocalHistoryRevision.fingerprint(old))throw HistoryConflict()
                    val deletion=r.header("X-Coast-Delete-Revision")
                    if(deletion!=null&&deletion!=old.updatedAt)throw HistoryConflict()
                    val allowWakeDelete=deletion!=null
                    for(t in old.turns.filter{it.turnType=="dream_tide"}){
                        val next=input.turns.firstOrNull{it.id==t.id}
                        require(if(next==null)allowWakeDelete else next.turnType=="dream_tide"&&next.wakeActivityId==t.wakeActivityId&&t.assistant.variantsByUserVariant["0"].orEmpty().all{v->next.assistant.variantsByUserVariant["0"].orEmpty().any{it.id==v.id&&it.content==v.content&&it.generationSource==v.generationSource&&it.attachments==v.attachments&&it.voiceIds==v.voiceIds}}){"历史中有新到的自主消息，请刷新。"}
                    }
                    LocalReplyRunStore.protect(old,input,r.header("X-Coast-Delete-Revision"))
                    val next=LocalImageRecovery.protect(old,input,r.header("X-Coast-Delete-Revision")).copy(conversationId=cid,updatedAt=now(),historyRevision=null)
                    val originals=LocalAttachmentStore(s)
                    if(deletion!=null)s.atomicDelete{staged->
                        LocalAttachmentStore(staged).linkHistory(cid,next)
                        removeMessageRecords(staged,cid,old,next)
                        RemoteCacheStore(staged,strictReads=true).putHistory(cid,next)
                    }
                    else if(originals.needsHistoryLink(cid,next))s.atomic{staged->LocalAttachmentStore(staged).linkHistory(cid,next);RemoteCacheStore(staged).putHistory(cid,next)}
                    else{originals.linkHistory(cid,next);c.putHistory(cid,next)}
                    requireNotNull(c.history(cid)).also{saved->runCatching{LocalRestJournal(s).observe(cid,saved)}}
                }
                return ok(r,"source" to JsonPrimitive("local"),"history" to element(RemoteHistory.serializer(),LocalHistoryRevision.receipt(h)))
            }
        }
        if(path.startsWith("/api/chat/attachments/")&&r.url.pathSegments.size==4){
            val cid=r.url.queryParameter("conversation_id").orEmpty()
            if(!conversationExists(cid))return missing(r)
            val id=r.url.pathSegments.last();val originals=LocalAttachmentStore(store)
            val original=originals.entries().firstOrNull{it.metadata["id"]?.jsonPrimitive?.content==id&&it.metadata["conversation_id"]?.jsonPrimitive?.content==cid}?:return missing(r)
            if(method=="DELETE"){
                val used=cache.history(cid)?.turns.orEmpty().any{t->(t.user.variants+t.assistant.variantsByUserVariant.values.flatten()).any{v->v.attachments.any{it.id==id}}}
                require(!used){"原件仍被历史消息引用，不能删除。"}
                store.atomicDelete{
                    require(original.metadata["turn_id"]==JsonNull&&!id.startsWith("att_dream_")&&id !in retainedFiles(it,cid)){"原件仍有归属。"}
                    LocalAttachmentStore(it).remove(cid,id)
                }
                return ok(r)
            }
            if(method!="GET")return unsupported(r)
            val bytes=originals.bytes(original)
            return Response.Builder().request(r).protocol(Protocol.HTTP_1_1).code(200).message("OK").body(bytes.toResponseBody(original.metadata.getValue("mime").jsonPrimitive.content.toMediaType())).build()
        }
        if(path=="/api/dogtalk"){
            if(method=="GET")return ok(r,"dogtalk" to LocalDogtalkStore(store).public(r.url.queryParameter("room_scope").orEmpty(),r.url.queryParameter("conversation_id")))
            if(method=="PUT")return ok(r,"dogtalk" to store.atomic{LocalDogtalkStore(it).save(body(r))})
        }
        val side=LocalSideRecords(store)
        val parts=r.url.pathSegments
        fun binary(row:LocalSideRecords.Row,mime:String):Response=Response.Builder().request(r).protocol(Protocol.HTTP_1_1).code(200).message("OK").body(side.bytes(row).toResponseBody(mime.toMediaType())).build()
        fun rows(key:String,items:List<JsonObject>)=ok(r,key to JsonArray(items))
        if(path=="/api/voice/clips"&&method=="GET"){
            val cid=r.url.queryParameter("conversation_id").orEmpty();if(!conversationExists(cid))return missing(r)
            return rows("clips",side.clips(cid))
        }
        if(parts.size==5&&parts.take(3)==listOf("api","voice","clips")&&parts.last()=="audio"&&method=="GET")return binary(side.audio(parts[3])?:return missing(r),"audio/mpeg")
        if(path=="/api/coast-vault/stickers/upload"&&method=="POST"){
            val b=requireNotNull(r.body);require(b.contentLength() in 1L..(8L*1024*1024))
            val buffer=Buffer();b.writeTo(buffer);require(buffer.size in 1L..(8L*1024*1024))
            fun header(key:String)=java.net.URLDecoder.decode(r.header(key).orEmpty(),"UTF-8")
            val item=LocalStickerLibrary(store).upload(header("X-Sticker-Name"),r.header("Content-Type")?:b.contentType()?.toString().orEmpty(),header("X-Sticker-Description"),buffer.readByteArray())
            return response(r,201,buildJsonObject{put("ok",true);putJsonObject("item"){put("id",item.id);put("description",item.description);put("enabled",item.enabled)}})
        }
        if(path=="/api/coast-vault/stickers"){
            val lib=LocalStickerLibrary(store)
            if(method=="GET")return response(r,200,lib.ownerPage(r.url.queryParameter("q").orEmpty(),r.url.queryParameter("cursor")?.toIntOrNull()?:0))
            if(method=="POST"){
                val input=body(r)
                require(input.keys==setOf("conversation_id","attachment_id","description"))
                val e=lib.register(input.str("conversation_id").orEmpty(),input.str("attachment_id").orEmpty(),input.str("description").orEmpty(),"owner")
                return ok(r,"item" to buildJsonObject{put("id",e.id);put("description",e.description);put("enabled",e.enabled)})
            }
        }
        if(parts.size==4&&parts.take(3)==listOf("api","coast-vault","stickers")){
            val lib=LocalStickerLibrary(store);val sid=parts.last()
            if(method=="PATCH"){
                val input=body(r);require(input.isNotEmpty()&&input.keys.all{it in setOf("description","enabled")})
                val desc=input["description"]?.jsonPrimitive?.let{require(it.isString);it.content}
                val enabled=input["enabled"]?.jsonPrimitive?.let{require(!it.isString);it.boolean}
                lib.update(sid,"owner",desc,enabled);return ok(r)
            }
            if(method=="DELETE"){lib.remove(sid,"owner");return ok(r)}
        }
        if(path=="/api/coast-vault/media"&&method=="GET")return response(r,200,JsonObject(side.media(r.url.queryParameter("kind")?:"all",r.url.queryParameter("q").orEmpty(),r.url.queryParameter("cursor")?.toIntOrNull()?:0)+("ok" to JsonPrimitive(true))))
        if(path=="/api/coast-vault/treasures"){
            if(method=="GET")return response(r,200,JsonObject(side.treasureRows(r.url.queryParameter("kind")?:"all",r.url.queryParameter("q").orEmpty(),r.url.queryParameter("conversation_id").orEmpty(),r.url.queryParameter("turn_id").orEmpty(),r.url.queryParameter("cursor")?.toIntOrNull()?:0,r.url.queryParameter("treasure_id").orEmpty())+("ok" to JsonPrimitive(true))))
            if(method=="POST")return ok(r,"treasure" to store.atomic{LocalSideRecords(it).saveTreasure(body(r))})
        }
        if(parts.size==4&&parts.take(3)==listOf("api","coast-vault","treasures")){
            if(method=="PATCH")return ok(r,"treasure" to store.atomic{LocalSideRecords(it).changeTreasure(parts.last(),body(r).str("notes").orEmpty())})
            if(method=="DELETE"){store.atomic{LocalSideRecords(it).changeTreasure(parts.last(),null)};return ok(r)}
        }
        if(path=="/api/coast-vault/media-labels"&&method=="PATCH")return ok(r,"label" to store.atomic{LocalSideRecords(it).renameImage(body(r))})
        if(path=="/api/library/books"&&method=="GET")return rows("books",side.books())
        if(parts.size>=4&&parts.take(3)==listOf("api","library","books")){
            val id=parts[3]
            if(parts.size==4&&method=="GET")return ok(r,"book" to side.book(id))
            if(parts.size==4&&method=="DELETE"){store.atomic{LocalSideRecords(it).deleteBook(id)};return ok(r)}
            if(parts.size==5&&parts[4]=="cover"){
                if(method=="GET"){val row=side.cover(id)?:return missing(r);return binary(row,row.data.getValue("mime").jsonPrimitive.content)}
                if(method=="PUT"){
                    val content=r.body?:return unsupported(r);require(content.contentLength() in 1..600L*1024L){"封面最大600 KB。"}
                    val buf=Buffer();content.writeTo(buf);val bytes=buf.readByteArray()
                    return ok(r,"cover" to store.atomic{LocalSideRecords(it).saveCover(id,bytes,content.contentType().toString())})
                }
            }
            if(parts.size==5&&parts[4]=="notes"){
                if(method=="GET")return rows("notes",side.notes(id))
                if(method=="POST")return ok(r,"note" to store.atomic{LocalSideRecords(it).writeNote(id,body(r))})
            }
            if(parts.size==5&&parts[4]=="progress"&&method=="POST"){val v=body(r);return ok(r,"progress" to store.atomic{LocalSideRecords(it).progress(id,v.getValue("chapter_index").jsonPrimitive.int,v.getValue("paragraph_index").jsonPrimitive.int)})}
            if(parts.size in 6..7&&parts[4]=="chapters"&&method=="GET"){
                val index=parts[5].toInt()
                return ok(r,"chapter" to if(parts.size==7&&parts[6]=="text")side.chapter(id,index)else side.chapter(id,index,r.url.queryParameter("start")?.toIntOrNull()?:0,r.url.queryParameter("limit")?.toIntOrNull()?:12))
            }
        }
        if(parts.size==4&&parts.take(3)==listOf("api","library","notes")){
            if(method=="PATCH")return ok(r,"note" to store.atomic{LocalSideRecords(it).editNote(parts.last(),body(r).str("body").orEmpty())})
            if(method=="DELETE"){store.atomic{LocalSideRecords(it).editNote(parts.last(),null)};return ok(r)}
        }
        if (path == "/api/chat/profile") {
            val profile = when (method) {
                "GET" -> cache.profile() ?: RemoteProfile()
                "PUT" -> json.decodeFromJsonElement(RemoteProfile.serializer(), body(r)).copy(updatedAt = System.currentTimeMillis()).also(cache::putProfile)
                else -> return unsupported(r)
            }
            return ok(r, "profile" to element(RemoteProfile.serializer(), profile))
        }
        if (path == "/api/models" && method == "GET")
            return response(r, 200, element(RemoteModelCatalogResponse.serializer(), providerCatalog()).jsonObject)
        if (path == "/api/chat/cross-window/messages" && method == "GET") {
            val cid=r.url.queryParameter("current_conversation_id").orEmpty()
            if(!conversationExists(cid))return missing(r)
            return response(r,200,element(RemoteCrossWindowSourcesResponse.serializer(),LocalCrossWindow(store).sources(cid)).jsonObject)
        }
        if (path == "/api/chat/native-context" && method == "POST") {
            val request = json.decodeFromJsonElement(RemoteChatRequest.serializer(), body(r))
            if (!conversationExists(request.conversationId)) return missing(r)
            val requestedBudget = request.settings["contextBudget"]?.toIntOrNull() ?: 18000
            // The account inference route does not publish a trustworthy window or output cap.
            val policy = LocalInputBudget.resolve(requestedBudget,8000,false,null)
            val room=cache.conversations().first { it.id==request.conversationId }.roomType
            val prepared=knowledge.context(request.messages,policy.comfort,if(room=="main")"main_chat" else room,request.conversationId,request.attachmentIds,request.sourceTurnId.orEmpty(),request.crossWindow,request.realityContext?:RemoteRealityContext(),policy,modelId=request.model.let{if(it.startsWith("chatgpt-plan:"))it else "chatgpt-plan:"+it})
            val selected=cache.profile()?.currentImageModel.orEmpty()
            val h=cache.history(request.conversationId)
            val source=h?.turns?.firstOrNull{it.id==request.sourceTurnId}
            val uid=source?.user?.variants?.getOrNull(source.user.active)?.id
            val target=source?.assistant?.variantsByUserVariant?.get(source.user.active.toString())?.singleOrNull{it.id==request.messageId}
            val image=if(request.imageToolEnabled&&request.imageModelId==selected&&selected.isNotBlank()&&uid!=null&&(target==null||target.finishReason=="image_tool_ready")&&h?.contextSettings?.localModelWriteEnabled==true&&room in setOf("main","radio")&&imageConfig(selected)!=null)
                LocalImageTool(store,imageConfig,request.conversationId,request.sourceTurnId,uid,request.messageId,selected,true,lazySource=source,replyModel="chatgpt-plan:"+request.model.removePrefix("chatgpt-plan:"))else null
            val session=knowledge.toolSession(request.conversationId,request.sourceTurnId,request.crossWindow,prepared.receipt,request.model.let{if(it.startsWith("chatgpt-plan:"))it else "chatgpt-plan:"+it},image=image,messageId=request.messageId)
            val key=request.conversationId+":"+request.messageId
            toolSessions.remove(key)
            if(session!=null){require(request.messageId.isNotBlank());while(toolSessions.size>=8)toolSessions.remove(toolSessions.keys.first());toolSessions[key]=session}
            return response(r, 200, element(RemoteNativeChatContext.serializer(), RemoteNativeChatContext(
                ok = true,
                tools = session?.tools?:JsonArray(emptyList()),
                modelMessages = localMultimodalMessages(session?.withWorkbench(prepared.messages)?:prepared.messages,prepared.imageParts),
                deskSlip = session?.receipt?:prepared.receipt,
                limitations = RemoteNativeToolLimits(session?.maxCalls?:com.elementeracoast.app.core.network.TurnToolPolicy.stored(store))
            )).jsonObject)
        }
        if (path == "/api/chat/message-metadata" && method == "GET") {
            val cid=r.url.queryParameter("conversation_id").orEmpty()
            val mid=r.url.queryParameter("message_id").orEmpty()
            if(!conversationExists(cid)||mid.isBlank())return missing(r)
            val variant=cache.history(cid)?.turns.orEmpty().flatMap{it.assistant.variantsByUserVariant.values.flatten()}.firstOrNull{it.id==mid}
                ?:return missing(r)
            val stored=store.get("local.echo."+cid+"."+mid)
            val snapshot=stored.takeIf{it.isNotBlank()}?.let{json.parseToJsonElement(it).jsonObject}
            val old=snapshot?.get("metadata")?.takeUnless{it==JsonNull}?.let{json.decodeFromJsonElement(RemoteModelMetadata.serializer(),it)}
            val meta=variant.modelEcho?:old?:RemoteModelMetadata(requestedModel=variant.modelId,finishReason=variant.finishReason)
            val result=RemoteMessageModelMetadataResponse(ok=true,conversationId=cid,messageId=mid,
                status=if(variant.modelEcho!=null)"saved"else snapshot?.str("status")?:if(variant.usage!=null)"saved"else "not_returned",
                sanitized=true,metadata=meta.copy(usage=variant.usage?:meta.usage),
                rawMetadataSanitized=if(r.url.queryParameter("include_raw")=="1")snapshot?.get("raw_metadata_sanitized")?.takeUnless{it==JsonNull}else null)
            return response(r,200,element(RemoteMessageModelMetadataResponse.serializer(),result).jsonObject)
        }
        if (path == "/api/chat/native-echo" && method == "POST") {
            val b = body(r)
            val cid = b.str("conversation_id").orEmpty()
            val mid = b.str("message_id").orEmpty()
            if (!conversationExists(cid) || mid.isBlank()) return missing(r)
            val snapshot = b["snapshot"] ?: return unsupported(r)
            toolSessions.remove(cid+":"+mid)
            store.put("local.echo." + cid + "." + mid, snapshot.toString())
            return ok(r)
        }
        if(path=="/api/memory/entries"){
            if(method=="GET"){
                val type=r.url.queryParameter("entry_type")?:"memory"
                return ok(r,"entries" to array(RemoteMemoryEntry.serializer(),memory.entries(type)))
            }
            if(method=="POST")return ok(r,"entry" to element(RemoteMemoryEntry.serializer(),memory.save(null,json.decodeFromJsonElement(RemoteMemoryEntryWriteRequest.serializer(),body(r)))))
        }
        if(path.startsWith("/api/memory/entries/")&&r.url.pathSegments.size==4){
            val id=r.url.pathSegments.last()
            if(method=="PATCH")return ok(r,"entry" to element(RemoteMemoryEntry.serializer(),memory.save(id,json.decodeFromJsonElement(RemoteMemoryEntryWriteRequest.serializer(),body(r)))))
            if(method=="DELETE"){store.atomicDelete{LocalMemoryStore(it).delete(id)};return ok(r)}
        }
        if(path=="/api/memory/pockets"&&method=="GET"){
            val cid=r.url.queryParameter("conversation_id").orEmpty()
            if(!conversationExists(cid))return missing(r)
            return ok(r,"pockets" to array(RemoteMemoryPocket.serializer(),memory.pockets(cid)))
        }
        if(path.startsWith("/api/memory/pockets/")&&r.url.pathSegments.size==5&&r.url.pathSegments.last()=="resolve"&&method=="POST"){
            return response(r,200,element(RemoteMemoryPocketResolveResponse.serializer(),memory.resolve(r.url.pathSegments[3],json.decodeFromJsonElement(RemoteMemoryPocketResolveRequest.serializer(),body(r)))).jsonObject)
        }
        val portraitModule=when(r.url.pathSegments.getOrNull(2)){
            "user-portrait"->"user_portrait"
            "global-excerpt"->"self_portrait"
            else->null
        }
        if(path.startsWith("/api/memory/")&&portraitModule!=null){
            val parts=r.url.pathSegments
            if(parts.size==3){
                if(method=="GET")return response(r,200,portraits.response(portraitModule))
                if(method=="PATCH")return response(r,200,portraits.patch(portraitModule,body(r)))
            }
            if(parts.size==5&&parts[3]=="candidates"){
                if(method=="PATCH")return response(r,200,portraits.confirm(portraitModule,parts[4],json.decodeFromJsonElement(RemoteGlobalExcerptConfirmRequest.serializer(),body(r))))
                if(method=="DELETE")return ok(r,"deleted" to JsonPrimitive(portraits.discard(portraitModule,parts[4])))
            }
            return unsupported(r)
        }
        if(path=="/api/memory/soil"){
            val cid=r.url.queryParameter("conversation_id").orEmpty()
            if(!conversationExists(cid))return missing(r)
            if(method=="GET")return response(r,200,soil.response(cid))
            if(method=="PUT")return response(r,200,soil.patch(cid,body(r)))
        }
        if(path=="/api/memory/custom-instructions"){
            val value=when(method){
                "GET"->knowledge.instructions()
                "PUT"->knowledge.saveInstructions(json.decodeFromJsonElement(RemoteCustomInstructionsPutRequest.serializer(),body(r)))
                else->return unsupported(r)
            }
            return ok(r,"instructions" to (value?.let{element(RemoteCustomInstructions.serializer(),it)}?:JsonNull))
        }
        if(path=="/api/worldbook"){
            if(method=="GET")return ok(r,"entries" to array(RemoteWorldbookEntry.serializer(),knowledge.entries()))
            if(method=="POST")return ok(r,"entry" to element(RemoteWorldbookEntry.serializer(),knowledge.saveWorldbook(null,json.decodeFromJsonElement(RemoteWorldbookEntryWriteRequest.serializer(),body(r)))))
        }
        if(path=="/api/worldbook/test-match"&&method=="POST"){
            val req=json.decodeFromJsonElement(RemoteWorldbookMatchRequest.serializer(),body(r))
            return ok(r,"matches" to array(RemoteWorldbookEntry.serializer(),knowledge.match(req.input,emptyList(),req.surface,req.limit,req.allowedScopes).map{it.entry}))
        }
        if(path.startsWith("/api/worldbook/")&&r.url.pathSegments.size==4&&r.url.pathSegments.last()=="permanent"&&method=="DELETE"){
            val id=r.url.pathSegments[2]
            knowledge.purgeWorldbook(id)
            return ok(r,"deleted_id" to JsonPrimitive(id))
        }
        if(path.startsWith("/api/worldbook/")&&r.url.pathSegments.size==3){
            val id=r.url.pathSegments.last()
            if(method=="PATCH")return ok(r,"entry" to element(RemoteWorldbookEntry.serializer(),knowledge.saveWorldbook(id,json.decodeFromJsonElement(RemoteWorldbookEntryWriteRequest.serializer(),body(r)))))
            if(method=="DELETE"){knowledge.disableWorldbook(id);return ok(r)}
        }
        if (path == "/api/daily/profile") {
            val old = cache.dailyProfile() ?: RemoteDailyProfile()
            val profile = when (method) {
                "GET" -> old
                "PUT" -> {
                    val patch = body(r)["profile"] as? JsonObject ?: return unsupported(r)
                    old.copy(
                        ownerAvatarDataUrl = patch.str("owner_avatar_dataurl") ?: old.ownerAvatarDataUrl,
                        modelPartnerAvatarDataUrl = patch.str("model_partner_avatar_dataurl") ?: old.modelPartnerAvatarDataUrl,
                        momentCoverDataUrl = patch.str("moment_cover_dataurl") ?: old.momentCoverDataUrl,
                        modelPartnerDisplayName = patch.str("model_partner_display_name") ?: old.modelPartnerDisplayName,
                        updatedAt = now()
                    ).also(cache::putDailyProfile)
                }
                else -> return unsupported(r)
            }
            return ok(r, "profile" to element(RemoteDailyProfile.serializer(), profile))
        }
        if (path == "/api/chat/search" && method == "GET") return search(r)
        if (path == "/api/chat/title" && method == "POST") {
            val b = body(r)
            val cid = b.str("conversation_id").orEmpty()
            val all = cache.conversations()
            val old = all.firstOrNull { it.id == cid } ?: return missing(r)
            if (old.title != "新聊天") return ok(r, "skipped" to JsonPrimitive(true))
            val title = b.str("user").orEmpty().trim().take(32).ifBlank { "新聊天" }
            val next = old.copy(title = title, updatedAt = now())
            cache.putConversations(all.map { if (it.id == cid) next else it })
            return ok(r, "conversation" to element(RemoteConversation.serializer(), next))
        }
        if (path == "/api/daily/moments" || path == "/api/daily/diaries" ||
            path.startsWith("/api/daily/moments/") || path.startsWith("/api/daily/diaries/"))
            return daily(r, path, method)
        if (path == "/api/calendar/entries") {
            if (method == "GET") return ok(r, "entries" to JsonArray(calendar.list(r.url.queryParameter("month"),
                r.url.queryParameter("pinned") == "1", r.url.queryParameter("today"), r.url.queryParameter("all") in setOf("1", "true"))))
            if (method == "POST") return ok(r, "entry" to calendar.save(null, body(r)))
        }
        if (path.startsWith("/api/calendar/entries/") && r.url.pathSegments.size == 4) {
            val cid = r.url.pathSegments.last()
            if (method == "PATCH") return ok(r, "entry" to calendar.save(cid, body(r)))
            if (method == "DELETE") { calendar.delete(cid); return ok(r, "deleted" to JsonPrimitive(true), "id" to JsonPrimitive(cid)) }
        }
        if (path == "/api/transfer/v1" && method == "GET") {
            val data = LocalBackupArchive.capture(store, BuildConfig.APPLICATION_ID)
            return ok(r, "bundle" to json.parseToJsonElement(LocalBackupArchive.encode(data).decodeToString()))
        }
        if (path in setOf("/api/transfer/v1/preview", "/api/transfer/v1/import") && method == "POST") {
            try {
                val b = body(r)
                val bundle = b.getValue("bundle").toString().encodeToByteArray()
                val modules = b.getValue("modules").jsonArray.map { it.jsonPrimitive.content }.toSet()
                val committing = path.endsWith("/import")
                if (committing && b["confirm"]?.jsonPrimitive?.booleanOrNull != true)
                    return failure(r, 400, "confirmation_required", "请确认将资料写入本机。")
                val report = if (committing) LocalTransferRestore.restore(bundle, BuildConfig.APPLICATION_ID, modules, store)
                    else LocalTransferRestore.preview(bundle, BuildConfig.APPLICATION_ID, modules, store)
                return ok(r, (if (committing) "result" else "preview") to buildJsonObject {
                    put("source", report.source); put("target", "local"); put("can_commit", true)
                    put("unsupported_modules", JsonArray(report.unsupportedModules.map(::JsonPrimitive)))
                    report.counts.forEach { (key, value) ->
                        putJsonObject(key) { put("ready", value.ready); put("existing", value.existing); put("conflicts", value.conflicts); put("blocked", JsonArray(emptyList())) }
                    }
                })
            } catch (error: IllegalArgumentException) {
                return failure(r, 400, "invalid_transfer", error.message?.take(240) ?: "数据包未通过校验。")
            }
        }
        if (path == "/api/export/v1-snapshot" && method == "GET") {
            val snapshot = buildJsonObject {
                put("format", "elementera-coast-v1-snapshot")
                put("version", 1)
                put("scope", "local")
                put("workspace", "local")
                put("exported_at", now())
                put("included_modules", JsonArray(listOf("chat", "daily", "model_profile", "calendar","memory","worldbook","custom_instructions","user_portrait","self_portrait","thinking_soil","thinking_soil_history","tools").map(::JsonPrimitive)))
                put("excluded_modules", JsonArray(listOf("attachments", "vault", "library", "voice", "local_appearance", "provider_credentials", "oauth_credentials", "raw_tool_payloads","full_restore").map(::JsonPrimitive)))
                put("chat", buildJsonObject {
                    put("conversations", buildJsonArray { cache.conversations().forEach { c ->
                    add(buildJsonObject {
                        put("conversation", element(RemoteConversation.serializer(), c))
                        put("history", element(RemoteHistory.serializer(), (cache.history(c.id) ?: RemoteHistory(conversationId = c.id)).copy(historyRevision=null)))
                    })
                } })
                })
                put("daily", buildJsonObject {
                    put("profile", element(RemoteDailyProfile.serializer(), cache.dailyProfile() ?: RemoteDailyProfile()))
                    put("moments", array(RemoteDailyMoment.serializer(), cache.dailyMoments()))
                    put("diaries", array(RemoteDailyDiary.serializer(), cache.dailyDiaries()))
                })
                put("calendar", buildJsonObject { put("entries", calendar.snapshot()) })
                val records=ArchiveV2Knowledge.export(store).groupBy{it.kind}
                for((kind,rows) in records)put(kind,JsonArray(rows.map{it.data}))
                put("model_profile", element(RemoteProfile.serializer(), cache.profile() ?: RemoteProfile()))
            }
            return ok(r, "snapshot" to snapshot)
        }
        return unsupported(r)
    }

    private fun search(r: Request): Response {
        val q = r.url.queryParameter("q").orEmpty().trim()
        val results = mutableListOf<JsonObject>()
        if (q.isNotBlank()) for (c in cache.conversations().filter{it.source!="sticker_library"}) {
            fun hit(kind: String, snippet: String, turn: String = "", msg: String = "", role: String = "") =
                buildJsonObject {
                    put("kind", kind); put("conversation_id", c.id); put("conversation_title", c.title)
                    put("turn_id", turn); put("message_id", msg); put("role", role); put("snippet", snippet)
                }
            if (c.title.contains(q, ignoreCase = true)) results.add(hit("conversation", c.title))
            for (t in cache.history(c.id)?.turns.orEmpty()) {
                fun scan(role: String, variants: List<RemoteVariant>) {
                    for (v in variants) if (!v.hidden) {
                        val at = v.content.indexOf(q, ignoreCase = true)
                        if (at >= 0) results.add(hit("message", v.content.substring((at - 40).coerceAtLeast(0), (at + q.length + 80).coerceAtMost(v.content.length)), t.id, v.id, role))
                    }
                }
                scan("user", t.user.variants)
                t.assistant.variantsByUserVariant.forEach { (k, variants) ->
                    if (k.toIntOrNull()?.let { t.user.variants.getOrNull(it)?.hidden == false } == true) scan("assistant", variants)
                }
            }
        }
        val start = (r.url.queryParameter("cursor")?.toIntOrNull() ?: 0).coerceIn(0, results.size)
        val end = (start + 50).coerceAtMost(results.size)
        return ok(r, "results" to JsonArray(results.subList(start, end)),
            "next_cursor" to JsonPrimitive(if (end < results.size) end.toString() else ""))
    }

    private fun daily(r: Request, path: String, method: String): Response {
        if (path == "/api/daily/moments") {
            val all = cache.dailyMoments()
            if (method == "GET") return ok(r, "moments" to array(RemoteDailyMoment.serializer(), all))
            if (method == "POST") {
                val b = json.decodeFromJsonElement(RemoteDailyMomentCreateRequest.serializer(), body(r))
                val timestamp = now()
                val m = RemoteDailyMoment(id = id(), date = b.date, text = b.text, status = b.status, createdAt = timestamp, updatedAt = timestamp, publishedAt = timestamp, likes = emptyList())
                cache.putDailyMoments(listOf(m) + all)
                return ok(r, "moment" to element(RemoteDailyMoment.serializer(), m))
            }
        }
        if (path.startsWith("/api/daily/moments/")) {
            val segments = r.url.pathSegments
            val mid = segments.getOrNull(3).orEmpty()
            val all = cache.dailyMoments()
            val m = all.firstOrNull { it.id == mid } ?: return missing(r)
            if (segments.size == 4 && method == "DELETE") {
                cache.putDailyMoments(all.filterNot { it.id == mid }); return ok(r)
            }
            val next = when {
                segments.size == 4 && method == "PATCH" -> {
                    val b = json.decodeFromJsonElement(RemoteDailyMomentPatchRequest.serializer(), body(r))
                    m.copy(date = b.date ?: m.date, text = b.text ?: m.text, reason = b.reason ?: m.reason)
                }
                segments.size == 5 && segments[4] == "like" && method in setOf("PUT", "DELETE") -> {
                    val liked = method == "PUT"
                    val count = (m.likeCount + (if (liked) 1 else 0) - (if (m.liked) 1 else 0)).coerceAtLeast(0)
                    // A legacy aggregate is not evidence of who liked or when.
                    val known = m.likes ?: if (m.likeCount == 0 && !m.liked) emptyList() else null
                    val likes = if (known != null) {
                        val previous = known.firstOrNull { it.actor == "owner" }
                        known.filterNot { it.actor == "owner" } +
                            if (liked) listOf(previous ?: RemoteDailyLike("owner", now())) else emptyList()
                    } else if (count == 0 && !liked) emptyList() else null
                    m.copy(liked = liked, likeCount = count, likes = likes)
                }
                segments.size == 5 && segments[4] == "comments" && method == "POST" ->
                    m.copy(comments = m.comments + RemoteDailyComment(id(), text = body(r).str("text").orEmpty(), createdAt = now()))
                segments.size == 6 && segments[4] == "comments" && method == "DELETE" ->
                    m.copy(comments = m.comments.filterNot { it.id == segments[5] })
                else -> return unsupported(r)
            }.copy(updatedAt = now())
            cache.putDailyMoments(all.map { if (it.id == mid) next else it })
            return ok(r, "moment" to element(RemoteDailyMoment.serializer(), next))
        }
        if (path == "/api/daily/diaries") {
            val all = cache.dailyDiaries()
            if (method == "GET") return ok(r, "diaries" to array(RemoteDailyDiary.serializer(), all))
            if (method == "POST") {
                val b = json.decodeFromJsonElement(RemoteDailyDiaryCreateRequest.serializer(), body(r))
                val d = RemoteDailyDiary(id = id(), date = b.date, weather = b.weather, mood = b.mood, tags = b.tags,
                    text = b.text, createdAt = now(), updatedAt = now())
                cache.putDailyDiaries(listOf(d) + all)
                return ok(r, "diary" to element(RemoteDailyDiary.serializer(), d))
            }
        }
        if (path.startsWith("/api/daily/diaries/")) {
            val did = r.url.pathSegments.last()
            val all = cache.dailyDiaries()
            val d = all.firstOrNull { it.id == did } ?: return missing(r)
            if (method == "DELETE") {
                cache.putDailyDiaries(all.filterNot { it.id == did }); return ok(r)
            }
            if (method == "PATCH") {
                val b = json.decodeFromJsonElement(RemoteDailyDiaryPatchRequest.serializer(), body(r))
                val next = d.copy(date = b.date ?: d.date, weather = b.weather ?: d.weather, mood = b.mood ?: d.mood,
                    tags = b.tags ?: d.tags, text = b.text ?: d.text, updatedAt = now())
                cache.putDailyDiaries(all.map { if (it.id == did) next else it })
                return ok(r, "diary" to element(RemoteDailyDiary.serializer(), next))
            }
        }
        return unsupported(r)
    }

    companion object { const val HOST = "local.coast.invalid" }
}
