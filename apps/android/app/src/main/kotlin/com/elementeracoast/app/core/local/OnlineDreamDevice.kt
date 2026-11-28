package com.elementeracoast.app.core.local

import android.content.Context
import com.elementeracoast.app.BuildConfig
import com.elementeracoast.app.core.auth.AndroidKeystoreAuthStore
import com.elementeracoast.app.core.network.*
import com.elementeracoast.app.core.remote.*
import com.elementeracoast.app.feature.chatgpt.*
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

/** Only device authorization is stored here, outside the online cache and
 * portable archive. Online content is always read/written at the real server. */
internal class OnlineDreamDevice private constructor(private val context:Context){
    private val store=FileLocalPersistence(File(context.noBackupFilesDir,"coast-online-dream-device-v1"))
    private val account=ChatGptPlanRepository(ChatGptSecureStore(context,false))
    private val plan=NativeDreamPlanRoute(store,account)
    private val auth=AndroidKeystoreAuthStore(context)
    private val json=Json{ignoreUnknownKeys=true;encodeDefaults=true;explicitNulls=true}
    internal class Registration(val cid:String,val revision:String,val model:String,val key:String){
        override fun toString()="OnlineDreamRegistration(redacted)"
    }
    private fun rows(s:LocalPersistence)=s.get("registrations","{}").let{Json.parseToJsonElement(it).jsonObject}
    private fun JsonObject.str(key:String)=(get(key) as? JsonPrimitive)?.contentOrNull.orEmpty()
    fun registrations():List<Registration> = store.readConsistent{s->rows(s).mapNotNull{(cid,item)->
        val v=item as? JsonObject?:return@mapNotNull null
        val revision=v.str("revision");val model=v.str("model");val key=v.str("key")
        if(revision.isBlank()||NativeDreamPlanProtocol.slug(model)==null||!key.matches(Regex("[a-f0-9]{64}")))null else Registration(cid,revision,model,key)
    }}
    private fun put(r:Registration)=store.readConsistent{s->
        s.put("registrations",JsonObject(rows(s)+(r.cid to buildJsonObject{put("revision",r.revision);put("model",r.model);put("key",r.key)})).toString())
    }
    private fun remove(cid:String)=store.readConsistent{s->s.put("registrations",JsonObject(rows(s)-cid).toString());plan.revoke(cid)}
    private fun removeIfCurrent(r:Registration)=store.readConsistent{s->
        val current=rows(s)[r.cid] as? JsonObject
        if(current!=null&&current.str("revision")==r.revision&&current.str("key")==r.key)remove(r.cid)
    }
    private fun key()=ByteArray(32).also{SecureRandom().nextBytes(it)}.joinToString(""){"%02x".format(it.toInt() and 255)}
    private fun active()=BuildConfig.LOCAL_DREAM_PLAN_EXECUTION_ENABLED&&!NativeWorkspace.localSelected(context)&&!com.elementeracoast.app.core.tour.SourceVisitGate.isActive&&auth.load()?.isExpired()==false
    fun preferredModel():String=ChatGptSecureStore(context,false).preferredModel()?.let{NativeDreamPlanProtocol.PREFIX+it}.orEmpty()
    fun status(cid:String,value:DreamSettingsResponse):DreamSettingsResponse{
        val a=value.settings
        val r=registrations().firstOrNull{it.cid==cid&&it.revision==a.grantRevision()&&it.model==a.modelId}
        val state=if(r==null)"not_authorized" else plan.status(cid,a.grantRevision(),a.modelId)
        return value.copy(planExecutionAvailable=value.planExecutionAvailable&&BuildConfig.LOCAL_DREAM_PLAN_EXECUTION_ENABLED,planStatus=state,planRequestLimit=plan.requestLimit(cid,a.grantRevision(),a.modelId))
    }
    suspend fun save(api:CoastApiClient,value:DreamSettingsRequest):DreamSettingsResponse=withContext(Dispatchers.IO){
        val cid=value.conversationId
        // Disarm locally first so a lost server response cannot restart work.
        if(value.action=="disarm"){remove(cid);OnlineDreamWorker.sync(context);return@withContext api.saveDreamSettings(value)}
        if(value.action!="arm"||NativeDreamPlanProtocol.slug(value.modelId.orEmpty())==null){
            val result=api.saveDreamSettings(value)
            if(result.ok){if(!result.settings.enabled||NativeDreamPlanProtocol.slug(result.settings.modelId.orEmpty())==null)remove(cid);OnlineDreamWorker.sync(context)}
            return@withContext result
        }
        check(active()&&value.confirmExecution&&value.confirmPlanSoftBudget){"当前设备未连接在线海岸或未确认套餐授权。"}
        val model=requireNotNull(value.modelId)
        val deviceKey=key()
        val saved=api.saveDreamSettings(value.copy(deviceKey=deviceKey))
        if(!saved.ok)return@withContext saved
        val revision=requireNotNull(saved.settings.grantRevision())
        // The server revision is authoritative. No provider request until
        // the independent device account grant has been verified and saved.
        try{
            check(plan.grant(cid,revision,model,value.confirmPlanSoftBudget,value.planRequestLimit)){"套餐账号或模型无法完成独立授权。"}
            put(Registration(cid,revision,model,deviceKey))
            OnlineDreamWorker.sync(context)
        }catch(e:Exception){
            withContext(NonCancellable){
                remove(cid)
                runCatching{api.saveDreamSettings(DreamSettingsRequest(cid,revision,"disarm"))}
                OnlineDreamWorker.sync(context)
            }
            throw e
        }
        status(cid,saved)
    }
    fun api():CoastApiClient{
        val config=CoastApiConfig(BuildConfig.COAST_API_BASE_URL)
        val http=CoastHttpClient(config,auth).client.newBuilder()
            .retryOnConnectionFailure(false).callTimeout(180,TimeUnit.SECONDS).build()
        return CoastApiClient(config,http)
    }
    fun diagnostics(cid:String):List<JsonObject> = listOf("check","attempt").mapNotNull{kind->
        runCatching{json.parseToJsonElement(store.get("diagnostic."+kind+"."+cid)).jsonObject}.getOrNull()
    }
    private fun diagnostic(r:Registration,kind:String,phase:String,reason:String?=null,step:Int?=null,claim:String?=null,http:Int?=null){
        // Never let optional diagnostics affect a billable activity.
        runCatching{store.put("diagnostic."+kind+"."+r.cid,WakeDiagnostic.entry(phase,System.currentTimeMillis(),reason,step,claim,http).toString())}
    }
    fun recordCheckFailure(r:Registration,error:Throwable){diagnostic(r,"check","preflight_failed",WakeDiagnostic.reason(error),http=WakeDiagnostic.http(error))}
    private fun stillRegistered(r:Registration)=active()&&registrations().any{it.cid==r.cid&&it.revision==r.revision&&it.model==r.model&&it.key==r.key}
    suspend fun execute(api:CoastApiClient,r:Registration):Boolean{
        if(!stillRegistered(r))return false
        diagnostic(r,"check","settings_fetch")
        val remote=try{api.dreamSettings(r.cid)}catch(e:CoastApiException){
            if(e.status==404){removeIfCurrent(r);return false};throw e
        }
        if(!remote.settings.enabled||remote.settings.grantRevision()!=r.revision||remote.settings.modelId!=r.model){removeIfCurrent(r);return false}
        val configRevision=remote.settings.revision?:return false
        if(!remote.planExecutionAvailable){diagnostic(r,"check","preflight_failed","server_gate_disabled");return false}
        if(plan.status(r.cid,r.revision,r.model)!="authorized"){diagnostic(r,"check","preflight_failed","plan_not_authorized");return false}
        diagnostic(r,"check","catalog_check")
        val binding=plan.open(r.cid,r.revision,r.model)?:run{diagnostic(r,"check","preflight_failed","plan_binding_unavailable");return false}
        if(!stillRegistered(r)||!binding.authorized())return false
        var claimId:String?=null
        suspend fun action(name:String,body:JsonObject=JsonObject(emptyMap())):JsonObject=api.dreamDeviceAction(buildJsonObject{
            put("conversation_id",r.cid);put("revision",configRevision);put("modelId",r.model);put("deviceKey",r.key);put("action",name)
            claimId?.let{put("claim_id",it)};body.forEach{(k,v)->put(k,v)}
        })
        fun JsonObject.ok()=get("ok")?.jsonPrimitive?.booleanOrNull==true
        diagnostic(r,"check","claim_request")
        val admitted=try{action("claim",buildJsonObject{put("history_vision",binding.vision==true)})}catch(e:CancellationException){throw e}catch(e:Exception){
            diagnostic(r,"attempt","claim_response_unconfirmed",WakeDiagnostic.reason(e),http=WakeDiagnostic.http(e));return false
        }
        if(!admitted.ok()){diagnostic(r,"check","claim_not_admitted",admitted.str("reason"));return false}
        claimId=try{admitted.getValue("claim").jsonObject.getValue("claimId").jsonPrimitive.content}catch(e:Exception){
            diagnostic(r,"attempt","claim_response_unconfirmed","claim_decode_error");return false
        }
        val claim=requireNotNull(claimId)
        fun notice(kind:String,body:String?=null){LocalDreamNotifications.post(context,r.cid,claim,kind,body,localMode=false)}
        notice("start")
        suspend fun notifyPersistedMessages(){
            val history=try{api.getHistory(r.cid)}catch(e:CancellationException){throw e}catch(_:Exception){return}
            history.turns.filter{it.turnType=="dream_tide"&&it.wakeActivityId==claim}.flatMap{it.assistant.variantsByUserVariant.values.flatten()}.filter{it.generationSource=="dream_tide"}.forEach{CoastMessageNotifications.postWake(context,r.cid,it,false)}
        }
        var completed=false;var reason="plan_incomplete";var noteNotified=false
        var phase="device_received";var stepIndex:Int?=null;var httpStatus:Int?=null
        fun mark(value:String){phase=value;diagnostic(r,"attempt",phase,step=stepIndex,claim=claim)}
        var inFlight:Int?=null
        var soilInFlight:Int?=null
        var cancellation:CancellationException?=null
        suspend fun authorized():Boolean{
            if(!stillRegistered(r))throw NativeDreamPlanFailure("device_registration_ended")
            if(!binding.authorized())throw NativeDreamPlanFailure("plan_binding_ended")
            val reply=try{action("heartbeat")}catch(e:CancellationException){throw e}catch(e:Exception){
                throw NativeDreamPlanFailure("heartbeat_"+WakeDiagnostic.reason(e),WakeDiagnostic.http(e))
            }
            if(!reply.ok())throw NativeDreamPlanFailure("heartbeat_"+WakeDiagnostic.code(reply.str("reason").ifBlank{"rejected"}))
            return true
        }
        try{
            mark("device_received")
            // New servers acknowledge delivery. Older servers may not support
            // this diagnostic action; the existing authorization gate remains authoritative.
            try{action("received")}catch(e:CancellationException){throw e}catch(_:Exception){}
            val cfg=json.decodeFromJsonElement(DreamConfig.serializer(),admitted.getValue("settings"))
            val e=requireNotNull(cfg.execution)
            val limit=admitted.getValue("requestLimit").jsonPrimitive.int
            check(limit==binding.grant.requestLimit)
            val offered=admitted.getValue("tools").jsonArray
            val instructions=admitted.getValue("instructions").jsonPrimitive.content
            val session=NativeDreamPlanSession(binding.grant,instructions,e.tokenBudget,e.outputLimit){body,tools->binding.send(body,tools){authorized()}}
            var results=emptyList<JsonObject>()
            var pendingImages=emptyList<JsonObject>()
            var usedTools=0L
            coroutineScope{
                // A failed heartbeat is an execution failure, not an Android
                // cancellation or a successful heartbeat that was stopped at cleanup.
                // Structured concurrency propagates its typed cause and cancels any
                // in-flight request. Never retry a potentially billable request.
                val heartbeat=launch{
                    while(isActive){
                        delay(15000)
                        authorized()
                    }
                }
                try{
                    for(i in 0..e.toolBudget){
                        ensureActive()
                        if(!session.canContinue()){reason="plan_step_or_soft_budget_limit";break}
                        stepIndex=i;mark("request_prepare")
                        val tools=if(usedTools>=e.toolBudget||i==e.toolBudget||i+1>=limit)JsonArray(emptyList())else offered
                        val images=pendingImages;pendingImages=emptyList()
                        val imageIds=JsonArray(images.map{it.getValue("id")})
                        check(images.isEmpty()||binding.vision==true)
                        val step=session.step(i,tools,results,images.map{it.getValue("message").jsonObject},reserve={
                            mark("request_reserved")
                            val reply=action("reserve",buildJsonObject{put("step",i);if(images.isNotEmpty())put("image_ids",imageIds)})
                            if(!reply.ok())throw NativeDreamPlanFailure("reserve_"+WakeDiagnostic.code(reply.str("reason")))
                            if(images.isNotEmpty())check(reply["image_ids"]==imageIds)
                            inFlight=i;mark("provider_wait")
                            true
                        },authorize={authorized()})
                        val raw=step.normalized
                        val choice=raw.getValue("choices").jsonArray.first().jsonObject
                        val calls=choice.getValue("message").jsonObject.getValue("tool_calls").jsonArray
                        val finish=choice.getValue("finish_reason").jsonPrimitive.content
                        // Once delivery starts, an uncertain response must
                        // never be sent again (tools may already have written).
                        inFlight=null;mark("step_delivery")
                        val response=action("step",buildJsonObject{
                            put("step",i);put("finish",finish);put("usage",raw["usage"]?:JsonNull);put("calls",calls)
                        })
                        if(!response.ok())throw NativeDreamPlanFailure("step_"+WakeDiagnostic.code(response.str("reason")))
                        results=response.getValue("results").jsonArray.map{it.jsonObject}
                        pendingImages=(response["images"] as? JsonArray).orEmpty().map{it.jsonObject}
                        check(pendingImages.isEmpty()||binding.vision==true&&pendingImages.sumOf{it.getValue("bytes").jsonPrimitive.long}<=8L*1024*1024)
                        usedTools+=calls.size.toLong()
                        if(results.any{it.str("name")=="dream_send_message"})notifyPersistedMessages()
                        if(!noteNotified&&results.any{it.str("name")=="dream_write_note"}){
                            val n=try{api.dreamNotes(r.cid).items.firstOrNull{it.claimId==claim}}catch(e:CancellationException){throw e}catch(_:Exception){null}
                            if(n!=null){notice("note",n.body);noteNotified=true}
                        }
                        if(finish=="stop"){completed=true;reason="ended";break}
                        if(response["canContinue"]?.jsonPrimitive?.booleanOrNull!=true){reason="plan_step_or_soft_budget_limit";break}
                    }
                    if(completed){
                        try{
                            val prepared=action("soil_prepare")
                            if(prepared.ok()&&prepared["skipped"]?.jsonPrimitive?.booleanOrNull!=true){
                                val index=prepared.getValue("step").jsonPrimitive.int
                                soilInFlight=index
                                stepIndex=index
                                val remaining=prepared.getValue("remaining").jsonPrimitive.long
                                val hint=prepared.getValue("outputHint").jsonPrimitive.int
                                val prompt=prepared.getValue("prompt").jsonPrimitive.content
                                check(index in 0 until limit&&index<=e.toolBudget&&remaining>0&&hint>0)
                                check(authorized())
                                mark("provider_wait")
                                val body=NativeDreamPlanProtocol.body(binding.grant.model,prompt+"\n只返回完整整理 JSON；建议输出不超过 "+hint+" token。",listOf(buildJsonObject{put("role","developer");put("content","整理已经发送的正式自主消息，不是人类新发言。")}),JsonArray(emptyList()),remaining)
                                val raw=binding.send(body,emptySet()){authorized()}.normalized
                                val choice=raw.getValue("choices").jsonArray.first().jsonObject
                                val message=choice.getValue("message").jsonObject
                                val text=message.str("content")
                                val max=prepared.getValue("max_result_chars").jsonPrimitive.int
                                val finish=if(choice.str("finish_reason")=="stop"&&text.length<=max)"stop" else "failed"
                                soilInFlight=null
                                mark("step_delivery")
                                val settled=action("soil_commit",buildJsonObject{
                                    put("step",index);put("finish",finish);put("usage",raw["usage"]?:JsonNull)
                                    if(finish=="stop")put("result_text",text)
                                })
                                if(!settled.ok())diagnostic(r,"attempt","soil_settlement_unconfirmed",settled.str("reason"),index,claim)
                            }
                        }catch(ex:CancellationException){throw ex}catch(ex:Exception){
                            diagnostic(r,"attempt","soil_unconfirmed",WakeDiagnostic.reason(ex),stepIndex,claim,WakeDiagnostic.http(ex))
                        }
                    }
                }finally{heartbeat.cancelAndJoin()}
            }
        }catch(e:CancellationException){cancellation=e;reason="device_task_cancelled"}
        catch(e:Exception){reason=WakeDiagnostic.reason(e);httpStatus=WakeDiagnostic.http(e)}
        finally{
            withContext(NonCancellable){
                diagnostic(r,"attempt",phase,reason,stepIndex,claim,httpStatus)
                inFlight?.let{i->runCatching{action("step",buildJsonObject{put("step",i);put("finish","failed");put("reason",reason);httpStatus?.let{put("http_status",it)};put("usage",JsonNull);put("calls",JsonArray(emptyList()))})}}
                soilInFlight?.let{i->runCatching{action("soil_commit",buildJsonObject{put("step",i);put("finish","failed");put("usage",JsonNull)})}}
                val settled=runCatching{action("finish",buildJsonObject{put("completed",completed);put("reason",reason);put("phase",phase)})}.getOrNull()
                if(settled?.ok()!=true)diagnostic(r,"check","finish_unconfirmed",settled?.str("reason")?:"finish_response_unconfirmed",stepIndex,claim)
                // Read back the persisted note even if the last tool response
                // was interrupted; never send a notification for unsaved text.
                if(!noteNotified){val n=runCatching{api.dreamNotes(r.cid).items.firstOrNull{it.claimId==claim}}.getOrNull();if(n!=null)notice("note",n.body)}
                notifyPersistedMessages()
                if(settled?.ok()==true&&settled.str("status")!="completed")notice("failure")
            }
        }
        cancellation?.let{throw it}
        return true
    }
    companion object{
        @Volatile private var instance:OnlineDreamDevice?=null
        @Synchronized fun get(context:Context):OnlineDreamDevice=instance?:OnlineDreamDevice(context.applicationContext).also{instance=it}
    }
}
