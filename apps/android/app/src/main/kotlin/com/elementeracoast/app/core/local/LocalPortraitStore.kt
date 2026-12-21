package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.*
import kotlinx.serialization.json.*
import java.time.Instant
import java.util.UUID

/** One canonical document and its evidence per portrait. No seeded private content. */
internal class LocalPortraitStore(private val store:LocalPersistence) {
    data class Document(val root:JsonObject,val candidates:List<JsonObject>,val revisions:List<JsonObject>)
    private fun key(module:String):String {require(module in modules);return "local.portrait."+module+".v2"}
    fun read(module:String):Document? {
        val raw=store.get(key(module));if(raw.isEmpty())return null
        val v=Json.parseToJsonElement(raw).jsonObject
        require(v.keys==setOf("root","candidates","revisions"))
        return Document(v.getValue("root").jsonObject,v.getValue("candidates").jsonArray.map{it.jsonObject},v.getValue("revisions").jsonArray.map{it.jsonObject}).let{normalize(module,it).also{d->validate(d,module)}}
    }
    fun write(module:String,d:Document)=store.readConsistent {
        val normalized=normalize(module,d)
        validate(normalized,module)
        store.put(key(module),buildJsonObject{put("root",normalized.root);put("candidates",JsonArray(normalized.candidates));put("revisions",JsonArray(normalized.revisions))}.toString())
        require(read(module)==normalized)
    }
    private fun blank(now:Long)=Document(buildJsonObject{put("id","global");put("body","");put("write_enabled",1);put("revision",1);put("created_at",now);put("updated_at",now)},emptyList(),emptyList())
    fun propose(module:String,body:String,kind:String,reason:String,cid:String,turn:String?,model:String,candidateId:String?=null,expectedRevision:Int?=null,evidenceNoteIds:List<String> = emptyList()):String=store.readConsistent {
        require(evidenceNoteIds.isEmpty()||module=="self_portrait");checkEvidence(evidenceNoteIds)
        val now=System.currentTimeMillis();val d=read(module)?:blank(now)
        if(module=="self_portrait"&&mode(d.root)!="candidate")throw LocalToolFailure("global_excerpt_read_only","当前不是候选确认模式。")
        if(d.root.getValue("write_enabled").jsonPrimitive.int!=1)throw LocalToolFailure("permission_revoked","该画像写入开关已关闭。")
        val base=d.root.getValue("revision").jsonPrimitive.int
        if(module=="self_portrait"&&expectedRevision!=null&&expectedRevision!=base)throw LocalToolFailure("global_excerpt_revision_conflict","自我画像已更新，请重新生成候选。")
        require(body.isNotBlank()&&body.length<=10000&&reason.isNotBlank()&&reason.length<=4000&&kind in setOf("append","rewrite","refine"))
        if(d.root.str("body").length>10000)throw LocalToolFailure("portrait_too_large","正式画像超过本机单次工具容量，不能用不完整正文覆盖。")
        if(body==d.root.str("body"))throw LocalToolFailure("unchanged","候选与正式正文相同，无需新增。")
        if(candidateId==null)d.candidates.firstOrNull{it.str("proposed_body")==body&&evidenceIds(it)==evidenceNoteIds&&(module!="self_portrait"||it["base_revision"]?.jsonPrimitive?.intOrNull==base)}?.let{return@readConsistent it.str("id")}
        val id=candidateId?:UUID.randomUUID().toString()
        d.candidates.firstOrNull{it.str("id")==id}?.let{require(it.str("proposed_body")==body&&it.str("reason")==reason&&evidenceIds(it)==evidenceNoteIds);return@readConsistent id}
        write(module,d.copy(candidates=d.candidates+buildJsonObject{
            put("id",id);put("proposed_body",body);put("change_kind",kind);put("reason",reason)
            put("source_conversation_id",cid);put("source_message_id",turn?.let(::JsonPrimitive)?:JsonNull);put("source_model",model.take(200));put("created_at",now)
            if(module=="self_portrait"){put("base_revision",base);if(evidenceNoteIds.isNotEmpty())put("evidence_note_ids_json",JsonArray(evidenceNoteIds.map(::JsonPrimitive)).toString())}
        }))
        id
    }
    data class Submission(val id:String,val status:String,val revision:Int?=null)
    fun submitSelf(body:String,kind:String,reason:String,cid:String,turn:String?,model:String,expectedRevision:Int?,expectedMode:String?,expectedGrant:String?,candidateId:String?=null,evidenceNoteIds:List<String> = emptyList()):Submission=store.readConsistent {
        checkEvidence(evidenceNoteIds)
        val d=read("self_portrait")?:blank(System.currentTimeMillis())
        val observedMode=expectedMode?:"candidate"
        val currentMode=mode(d.root)
        if(currentMode=="read_only")throw LocalToolFailure("global_excerpt_read_only","当前只读。")
        if(expectedRevision!=d.root.getValue("revision").jsonPrimitive.int||currentMode!=observedMode||expectedGrant!=null&&expectedGrant!=grant(read("self_portrait")?.root))
            throw LocalToolFailure("global_excerpt_revision_conflict","画像或写入授权已变化，请重新准备上下文。")
        Submission(propose("self_portrait",body,kind,reason,cid,turn,model,candidateId,expectedRevision,evidenceNoteIds),"pending")
    }
    fun body(module:String)=read(module)?.root?.str("body").orEmpty()
    fun response(module:String):JsonObject{
        val d=read(module)
        val root=d?.root?.let{wire(it)}?:buildJsonObject{put("body","");put("revision",1);put("write_enabled",true);if(module=="self_portrait")put("write_mode","candidate")}
        return buildJsonObject{
            put("ok",true);put(if(module=="user_portrait")"portrait" else "excerpt",JsonObject(root+(if(module=="self_portrait")mapOf("write_mode" to JsonPrimitive(mode(d?.root))) else emptyMap())+("write_guidance" to JsonPrimitive("仅在有值得长期保留的认识时提出完整正文候选，由屋主确认。"))))
            put("candidates",JsonArray(d?.candidates.orEmpty().sortedByDescending{it.getValue("created_at").jsonPrimitive.long}.map{wire(visibleSource(it,module))}))
            put("revisions",JsonArray(d?.revisions.orEmpty().sortedByDescending{it.getValue("revision").jsonPrimitive.int}.map{wire(visibleSource(it,module))}))
        }
    }
    private fun visibleSource(row:JsonObject,module:String):JsonObject {
        if(module!="self_portrait")return row
        val cid=row["source_conversation_id"]?.jsonPrimitive?.contentOrNull?:return JsonObject(row+("source_message_id" to JsonNull))
        val cache=RemoteCacheStore(store,strictReads=true)
        val source=cache.conversations().firstOrNull{it.id==cid&&it.deletedAt==null&&it.roomType in setOf("main","radio","lighthouse")}
            ?:return JsonObject(row+mapOf("source_conversation_id" to JsonNull,"source_message_id" to JsonNull))
        val base=buildJsonObject{put("kind","conversation");put("conversation_id",cid);put("conversation_title",source.title)}
        val mid=row["source_message_id"]?.jsonPrimitive?.contentOrNull
        val history=cache.history(cid)
        fun target(turn:RemoteTurn,message:RemoteVariant,role:String)=JsonObject(base+mapOf("kind" to JsonPrimitive("message"),"turn_id" to JsonPrimitive(turn.id),"message_id" to JsonPrimitive(message.id),"role" to JsonPrimitive(role)))
        for(t in history?.turns.orEmpty()){
            for((i,user) in t.user.variants.withIndex()){
                if(user.hidden)continue
                if(user.id==mid||t.id==mid&&t.user.active==i)return JsonObject(row+("source_target" to target(t,user,"user")))
                for(a in t.assistant.variantsByUserVariant[i.toString()].orEmpty())if(!a.hidden&&a.id==mid)return JsonObject(row+("source_target" to target(t,a,"assistant")))
            }
            if(t.turnType=="dream_tide"&&t.user.variants.isEmpty()&&!t.wakeActivityId.isNullOrBlank()){
                val a=t.assistant.variantsByUserVariant["0"].orEmpty().firstOrNull{!it.hidden&&it.id==mid}
                if(a!=null)return JsonObject(row+("source_target" to target(t,a,"assistant")))
            }
        }
        return JsonObject(row+mapOf("source_message_id" to JsonNull,"source_target" to base))
    }
    fun patch(module:String,request:JsonObject):JsonObject=store.readConsistent {
        val original=System.currentTimeMillis();val d=read(module)?:blank(original)
        val now=maxOf(original,d.root.getValue("updated_at").jsonPrimitive.long+1)
        val next=if(module=="self_portrait"&&request["action"]==JsonPrimitive("restore")){
            require(request.keys==setOf("action","revision","expected_revision"))
            val revision=request.getValue("revision").jsonPrimitive.int
            val current=d.root.getValue("revision").jsonPrimitive.int
            require(request.getValue("expected_revision").jsonPrimitive.int==current&&revision in 1 until current){"历史版本或当前正文已变化。"}
            val source=d.revisions.single{it.getValue("revision").jsonPrimitive.int==if(revision==1)2 else revision}
            revised(module,d,source.str(if(revision==1)"before_body" else "after_body"),"restore","user","恢复历史 revision "+revision,if(revision==1)null else source,now)
        }else if(request.keys==setOf("write_enabled")){
            val enabled=request.getValue("write_enabled").jsonPrimitive.boolean
            d.copy(root=JsonObject(d.root+mapOf("write_enabled" to JsonPrimitive(if(enabled)1 else 0),"updated_at" to JsonPrimitive(now))+(if(module=="self_portrait")mapOf("write_mode" to JsonPrimitive(if(enabled)"candidate" else "read_only"))else emptyMap())))
        }else{
            require(request.keys==setOf("action","expected_revision")&&request.str("action")=="clear")
            require(request.getValue("expected_revision").jsonPrimitive.int==d.root.getValue("revision").jsonPrimitive.int){"画像已更新，请刷新后确认。"}
            if(d.root.str("body").isEmpty())return@readConsistent response(module)
            revised(module,d,"","clear","user","用户主动清空正式正文",null,now)
        }
        write(module,next);response(module)
    }
    fun confirm(module:String,id:String,request:RemoteGlobalExcerptConfirmRequest):JsonObject=store.readConsistent {
        require(request.action=="confirm"&&request.operator.length<=40)
        val d=requireNotNull(read(module));val c=requireNotNull(d.candidates.find{it.str("id")==id}){"候选不存在。"}
        if(module=="self_portrait"){
            if(c["base_revision"]?.jsonPrimitive?.intOrNull!=d.root.getValue("revision").jsonPrimitive.int)throw LocalToolFailure("global_excerpt_revision_conflict","候选基准已失效，请重新生成。")
        }
        val after=(request.editedBody?:c.str("proposed_body")).trim();require(after.isNotEmpty()&&after.length<=240000)
        val next=revised(module,d,after,if(request.editedBody==null)"confirm" else "edited_confirm",if(module=="self_portrait")"user" else request.operator,c.str("reason"),c,System.currentTimeMillis())
        write(module,next.copy(candidates=next.candidates.filterNot{it.str("id")==id}));response(module)
    }
    fun discard(module:String,id:String):Boolean=store.readConsistent {
        val d=read(module)?:return@readConsistent false
        val kept=d.candidates.filterNot{it.str("id")==id}
        if(kept.size==d.candidates.size)return@readConsistent false
        write(module,d.copy(candidates=kept));true
    }
    private fun revised(module:String,d:Document,body:String,mode:String,operator:String,reason:String,c:JsonObject?,now:Long):Document{
        val revision=Math.addExact(d.root.getValue("revision").jsonPrimitive.int,1)
        val r=buildJsonObject{
            put("id",UUID.randomUUID().toString());put("revision",revision);put("before_body",d.root.str("body"));put("after_body",body)
            for(k in listOf("source_conversation_id","source_message_id"))put(k,c?.get(k)?:JsonNull)
            put("model_reason",reason);put("confirmation_mode",mode);put("operator",operator);put("created_at",now)
            if(module=="self_portrait"){put("source_model",c?.get("source_model")?:JsonPrimitive(""));c?.get("evidence_note_ids_json")?.let{put("evidence_note_ids_json",it)}}
        }
        return d.copy(root=JsonObject(d.root+mapOf("body" to JsonPrimitive(body),"revision" to JsonPrimitive(revision),"updated_at" to JsonPrimitive(now))),revisions=d.revisions+r)
    }
    companion object{
        val modules=setOf("user_portrait","self_portrait")
        private val modes=setOf("read_only","candidate","autonomous")
        // Historical archives may contain "autonomous"; it is no longer an active permission.
        fun mode(root:JsonObject?):String=if(root?.get("write_enabled")?.jsonPrimitive?.intOrNull==0)"read_only" else "candidate"
        fun grant(root:JsonObject?):String=mode(root)+":"+(root?.get("updated_at")?.jsonPrimitive?.longOrNull?:0L)
        private val rootKeys="id,body,write_enabled,revision,created_at,updated_at".split(",").toSet()
        private val candidateKeys="id,proposed_body,change_kind,reason,source_conversation_id,source_message_id,source_model,created_at".split(",").toSet()
        private val revisionKeys="id,revision,before_body,after_body,source_conversation_id,source_message_id,model_reason,confirmation_mode,operator,created_at".split(",").toSet()
        private val safeId=Regex("[A-Za-z0-9_.:-]{1,160}")
        private fun JsonObject.str(k:String):String {val x=getValue(k);require(x is JsonPrimitive&&x.isString);return x.content}
        private fun checkEvidence(ids:List<String>){require(ids.size<=20&&ids.distinct().size==ids.size&&ids.all(safeId::matches))}
        private fun evidenceIds(row:JsonObject):List<String> = row["evidence_note_ids_json"]?.let{v->require(v.jsonPrimitive.isString);Json.parseToJsonElement(v.jsonPrimitive.content).jsonArray.map{require(it.jsonPrimitive.isString);it.jsonPrimitive.content}.also(::checkEvidence)}?:emptyList()
        private fun wire(v:JsonObject)=JsonObject(v.map{(k,x)->if(k=="evidence_note_ids_json")"evidence_note_ids" to JsonArray(evidenceIds(v).map(::JsonPrimitive)) else k to when(k){
            "created_at","updated_at"->JsonPrimitive(Instant.ofEpochMilli(x.jsonPrimitive.long).toString())
            "write_enabled"->JsonPrimitive(x.jsonPrimitive.int==1)
            else->x
        }}.toMap())
        // Normalize old self-portrait archives without fabricating the revision seen by a model.
        fun normalize(module:String,d:Document):Document {
            if(module!="self_portrait")return d
            return d.copy(
                root=if("write_mode" !in d.root)JsonObject(d.root+("write_mode" to JsonPrimitive(mode(d.root))))else d.root,
                candidates=d.candidates.map{if(it.keys==candidateKeys)JsonObject(it+("base_revision" to JsonNull))else it},
                revisions=d.revisions.map{if(it.keys==revisionKeys)JsonObject(it+("source_model" to JsonPrimitive("")))else it})
        }
        fun validate(d:Document,module:String?=null){
            fun text(v:JsonObject,k:String,n:Int){require(v.str(k).length<=n)}
            fun num(v:JsonObject,k:String):Long{val x=v.getValue(k).jsonPrimitive;require(!x.isString&&x.long>=0);return x.long}
            fun common(v:JsonObject){require(safeId.matches(v.str("id")));num(v,"created_at")}
            fun source(v:JsonObject){for(k in listOf("source_conversation_id","source_message_id"))require(v[k]==JsonNull||safeId.matches(v.str(k)))}
            val r=d.root;require((r.keys==rootKeys&&module!="self_portrait"||r.keys==rootKeys+"write_mode"&&module!="user_portrait")&&r.str("id")=="global");if("write_mode" in r)require(r.str("write_mode") in modes&&(r.str("write_mode")=="read_only")== (r.getValue("write_enabled").jsonPrimitive.int==0));common(r);text(r,"body",240000);num(r,"updated_at")
            require(num(r,"write_enabled") in 0L..1L);val rev=num(r,"revision");require(rev in 1..Int.MAX_VALUE.toLong())
            require(d.candidates.map{it.str("id")}.distinct().size==d.candidates.size&&d.revisions.map{it.str("id")}.distinct().size==d.revisions.size)
            for(c in d.candidates){require(c.keys==candidateKeys&&module!="self_portrait"||(c.keys==candidateKeys+"base_revision"||c.keys==candidateKeys+setOf("base_revision","evidence_note_ids_json"))&&module!="user_portrait");evidenceIds(c);if("base_revision" in c&&c["base_revision"]!=JsonNull)require(num(c,"base_revision") in 1L..rev);common(c);source(c);text(c,"proposed_body",240000);require(c.str("proposed_body").isNotBlank());text(c,"change_kind",40);text(c,"reason",4000);text(c,"source_model",200)}
            val history=d.revisions.sortedBy{num(it,"revision")}
            require(history.size.toLong()==rev-1){"画像修订史不完整。"}
            for((i,h) in history.withIndex()){
                require(h.keys==revisionKeys&&module!="self_portrait"||(h.keys==revisionKeys+"source_model"||h.keys==revisionKeys+setOf("source_model","evidence_note_ids_json"))&&module!="user_portrait");evidenceIds(h);if("source_model" in h)text(h,"source_model",200);common(h);source(h);require(num(h,"revision")==i+2L)
                text(h,"before_body",240000);text(h,"after_body",240000);text(h,"model_reason",4000);text(h,"operator",40)
                require(h.str("confirmation_mode") in (if(module=="user_portrait")setOf("confirm","edited_confirm","clear")else setOf("confirm","edited_confirm","clear","autonomous","restore")))
                require(i==0||h.str("before_body")==history[i-1].str("after_body")){"画像修订链断裂。"}
            }
            require(history.isEmpty()||history.last().str("after_body")==r.str("body")){"画像正文与修订史不一致。"}
        }
    }
}
