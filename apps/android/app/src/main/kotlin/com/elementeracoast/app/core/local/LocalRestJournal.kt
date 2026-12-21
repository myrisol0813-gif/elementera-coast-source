package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import java.util.UUID
import java.security.MessageDigest

/** One authoritative journal in the local workspace. No timer, network, or second excerpt store.
 * Calls from the model write through LocalToolSession's existing atomic transaction. */
internal class LocalRestJournal(private val store:LocalPersistence){
    @Serializable data class Settings(
        val rest_enabled:Boolean=false,val excerpt_enabled:Boolean=false,
        val rest_history:Boolean=false,val excerpt_history:Boolean=false,
        val excerpt_min:Int=3,val excerpt_max:Int=15,val read_limit:Int=5,
        val enter_min:Int?=null,val enter_max:Int?=null,val leave_min:Int?=null,val leave_max:Int?=null){
        fun checked():Settings{
            require(excerpt_min>0&&excerpt_max>=excerpt_min&&read_limit in 1..20)
            for((a,b) in listOf(enter_min to enter_max,leave_min to leave_max)){
                require((a==null||a>0)&&(b==null||b>0)&&(a==null||b==null||a<=b))
            }
            return this
        }
    }
    @Serializable data class Note(val seq:Long,val id:String,val conversation_id:String,val turn_id:String,
        val user_variant_id:String,val conversation_title:String,val model:String,val created_at:Long,
        val body:String,val ordinary:Int,val kind:String,val cycle_id:String?,val cutoff:Long,
        val call_id:String,val input_digest:String)
    @Serializable data class Cycle(val id:String,val started_at:Long,val entry_note_id:String,val reason:String,
        val initial_emotion:String,val initial_energy:String,val ended_at:Long?=null,val exit_note_id:String?=null,
        val final_reason:String?=null,val final_emotion:String?=null,val final_energy:String?=null)
    @Serializable data class Source(val cid:String,val tid:String,val uid:String,val model:String,val title:String,
        val revision:Int,val activeId:String?,val rest:Boolean,val ordinary:Boolean,val read:Boolean,
        val restEpoch:Int=0,val excerptEpoch:Int=0,val intent:RemoteRestHomeIntent?=null,val outside:Boolean=false)
    @Serializable data class Count(val cid:String,val tid:String,val seq:Long,val rest:Boolean,val ordinary:Boolean,val intent:RemoteRestHomeIntent?=null,
        val uid:String?=null,val model:String?=null,val replyIds:List<String> = emptyList())
    @Serializable data class Event(val seq:Long,val id:String,val conversation_id:String,val cycle_id:String?,val model:String,
        val actor:String,val kind:String,val value:String,val body:String,val room:String,val created_at:Long,
        val source_turn_id:String?=null,val source_user_id:String?=null,val delivered_at:Long?=null,val delivered_turn_id:String?=null,val delivered_user_id:String?=null)
    @Serializable private data class Document(val revision:Int=0,val settings:Settings=Settings(),
        val restEpoch:Int=0,val excerptEpoch:Int=0,val activeId:String?=null,val notes:List<Note> = emptyList(),val cycles:List<Cycle> = emptyList(),
        val grants:List<Source> = emptyList(),val counts:List<Count> = emptyList(),val events:List<Event> = emptyList(),val outsideEligibleIds:Set<String> = emptySet(),val frozenDeliveryIds:Set<String> = emptySet())
    private fun onlyOrdinary(d:Document):Document {
        val counts=d.counts.filter{it.ordinary}.map{it.copy(rest=false,intent=null)}
        val seq=counts.map{it.seq}
        val notes=d.notes.filter{it.ordinary==1}.map{note->
            val i=seq.binarySearch(note.cutoff).let{if(it>=0)it else -it-2}
            note.copy(kind="ordinary",cycle_id=null,cutoff=seq.getOrElse(i){0L})
        }
        return d.copy(settings=d.settings.copy(rest_enabled=false,rest_history=false,enter_min=null,enter_max=null,leave_min=null,leave_max=null),
            restEpoch=0,activeId=null,cycles=emptyList(),notes=notes,
            grants=d.grants.filter{it.ordinary}.map{it.copy(rest=false,restEpoch=0,activeId=null,intent=null,outside=false)},
            counts=counts,events=emptyList(),outsideEligibleIds=emptySet(),frozenDeliveryIds=emptySet())
    }
    fun hasPetRecords():Boolean=store.get(KEY).isNotEmpty()&&document().let{onlyOrdinary(it)!=it}
    fun retirePetRecords(){
        if(store.get(KEY).isEmpty())return
        val existing=document()
        val clean=onlyOrdinary(existing)
        if(clean!=existing)save(clean)
    }
    private fun document():Document=store.get(KEY).takeIf{it.isNotEmpty()}?.let{json.decodeFromString(Document.serializer(),it)}
        ?:Document()
    private fun save(d:Document){store.put(KEY,json.encodeToString(Document.serializer(),d))}
    private fun active(d:Document)=d.activeId?.let{id->d.cycles.single{it.id==id&&it.ended_at==null}}
    private fun live(source:Source,d:Document){
        if(source.revision!=d.revision)fail("rest_journal_grant_changed","札记权限已经变化。")
        val c=RemoteCacheStore(store,strictReads=true)
        val room=c.conversations().singleOrNull{it.id==source.cid&&it.deletedAt==null&&it.roomType in setOf("main","radio")}
        val t=c.history(source.cid)?.turns?.singleOrNull{it.id==source.tid}
        if(room==null||t==null||!t.turnType.isNullOrEmpty()||t.user.variants.getOrNull(t.user.active)?.let{it.id==source.uid&&!it.hidden}!=true)
            fail("rest_journal_source","札记来源已变化。")
        if(source.intent!=null&&t.user.variants.getOrNull(t.user.active)?.restHomeIntent!=source.intent)fail("rest_journal_source","相处或召回来源已变化。")
    }
    private fun completed(t:RemoteTurn?,uid:String,model:String?=null):Boolean{
        if(t==null||!t.turnType.isNullOrEmpty())return false
        return t.user.variants.withIndex().any{(i,u)->u.id==uid&&!u.hidden&&
            t.assistant.variantsByUserVariant[i.toString()].orEmpty().any{a->!a.hidden&&
                (model==null||a.modelId==model)&&a.finishReason in setOf("stop","length")&&
                (a.generationSource.isNullOrEmpty()||a.generationSource in setOf("chat","radio"))&&
                (a.content.isNotBlank()||a.attachments.isNotEmpty())}}
    }
    /** Called only after normal reply persistence, or to reconcile a saved reply before the next call. */
    fun observe(cid:String,h:RemoteHistory){
        val d=document()
        val pending=d.grants.filter{it.cid==cid&&completed(h.turns.singleOrNull{t->t.id==it.tid},it.uid,it.model)}
        if(pending.isEmpty())return
        var seq=d.counts.lastOrNull()?.seq?:0L
        val added=pending.filter{g->d.counts.none{it.cid==g.cid&&it.tid==g.tid}}.map{g->
            val t=h.turns.single{it.id==g.tid};val i=t.user.variants.indexOfFirst{it.id==g.uid}
            val ids=t.assistant.variantsByUserVariant[i.toString()].orEmpty().filter{!it.hidden&&it.modelId==g.model&&it.finishReason in setOf("stop","length")}.map{it.id}
            Count(g.cid,g.tid,++seq,g.restEpoch==d.restEpoch&&g.rest,g.excerptEpoch==d.excerptEpoch&&g.ordinary,g.intent,g.uid,g.model,ids)}
        save(d.copy(counts=d.counts+added,grants=d.grants-pending.toSet()))
    }
    fun prepare(cid:String,tid:String,model:String,readAllowed:Boolean,writeAllowed:Boolean):Source?=store.readConsistent{
        if(model.isBlank()||model.length>180||!safeId.matches(cid)||!safeId.matches(tid))return@readConsistent null
        val c=RemoteCacheStore(store,strictReads=true)
        val room=c.conversations().singleOrNull{it.id==cid&&it.deletedAt==null&&it.roomType in setOf("main","radio")}?:return@readConsistent null
        val h=c.history(cid)?:return@readConsistent null
        val t=h.turns.singleOrNull{it.id==tid}?:return@readConsistent null
        val u=t.user.variants.getOrNull(t.user.active)?.takeIf{!it.hidden&&safeId.matches(it.id)}?:return@readConsistent null
        if(!t.turnType.isNullOrEmpty())return@readConsistent null
        observe(cid,h)
        val d=document();val v=d.settings
        val fresh=t.user.variants.none{completed(t,it.id)}
        val source=Source(cid,tid,u.id,model,room.title,d.revision,null,
            false,writeAllowed&&v.excerpt_enabled,
            readAllowed&&(v.excerpt_enabled||v.excerpt_history),d.restEpoch,d.excerptEpoch,null)
        if(!source.ordinary&&!source.read)return@readConsistent null
        if(source.ordinary&&fresh&&
            d.counts.none{it.cid==cid&&it.tid==tid}){
            val old=d.grants.singleOrNull{it.cid==cid&&it.tid==tid}
            if(old!=source)save(d.copy(grants=d.grants.filterNot{it.cid==cid&&it.tid==tid}+source))
        }
        source
    }
    private fun ordinaryTurns(d:Document,cid:String):Int{
        val last=d.notes.lastOrNull{it.conversation_id==cid&&it.ordinary==1}
        return d.counts.count{it.cid==cid&&it.ordinary&&it.seq>(last?.cutoff?:0L)&&it.tid!=last?.turn_id}
    }
    fun guidance(source:Source):String{
        val d=document();live(source,d)
        if(!source.ordinary&&!source.read)return ""
        val v=d.settings
        return buildString{
            append("【普通摘录】只报告工具实际成功的结果。")
            if(source.ordinary)append("\n当前窗口有效普通轮次 "+ordinaryTurns(d,source.cid)+"；最短 "+v.excerpt_min+"，最晚 "+v.excerpt_max)
        }
    }
    fun archive():JsonObject?{
        if(store.get(KEY).isEmpty())return null
        val d=onlyOrdinary(document())
        return buildJsonObject{
            put("id","rest-home-owner");put("settings",json.encodeToJsonElement(Settings.serializer(),d.settings));put("active_cycle_id",d.activeId)
            put("notes",JsonArray(d.notes.map{json.encodeToJsonElement(Note.serializer(),it)}))
            put("cycles",JsonArray(d.cycles.sortedWith(compareBy<Cycle>{it.started_at}.thenBy{it.id}).map{json.encodeToJsonElement(Cycle.serializer(),it)}))
            put("events",JsonArray(d.events.map{json.encodeToJsonElement(Event.serializer(),it)}))
            put("turns",JsonArray(d.counts.map{c->buildJsonObject{
                put("seq",c.seq);put("conversation_id",c.cid);put("turn_id",c.tid);put("rest",if(c.rest)1 else 0);put("ordinary",if(c.ordinary)1 else 0)
                put("intent_kind",c.intent?.kind);put("cycle_id",c.intent?.cycle_id);put("user_variant_id",c.uid);put("model",c.model);put("reply_ids_json",JsonArray(c.replyIds.map(::JsonPrimitive)).toString())
            }}))
        }
    }
    fun restoreArchive(v:JsonObject,write:Boolean):LocalRestoreCount{
        require(v.keys==setOf("id","settings","active_cycle_id","notes","cycles","events","turns")&&v["id"]==JsonPrimitive("rest-home-owner"))
        val settings=json.decodeFromJsonElement(Settings.serializer(),v.getValue("settings")).checked()
        val active=v["active_cycle_id"]?.jsonPrimitive?.contentOrNull
        val ns=v.getValue("notes").jsonArray.map{json.decodeFromJsonElement(Note.serializer(),it)}
        val cs=v.getValue("cycles").jsonArray.map{json.decodeFromJsonElement(Cycle.serializer(),it)}.sortedWith(compareBy<Cycle>{it.started_at}.thenBy{it.id})
        val es=v.getValue("events").jsonArray.map{json.decodeFromJsonElement(Event.serializer(),it)}
        val ts=v.getValue("turns").jsonArray.map{raw->
            val t=raw.jsonObject;require(t.keys==setOf("seq","conversation_id","turn_id","rest","ordinary","intent_kind","cycle_id","user_variant_id","model","reply_ids_json"))
            fun str(k:String)=t.getValue(k).jsonPrimitive.contentOrNull
            fun bit(k:String)=t.getValue(k).jsonPrimitive.int.also{require(it in 0..1)}==1
            val kind=str("intent_kind");val cycle=str("cycle_id")
            require((kind==null)==(cycle==null))
            val intent=kind?.let{RemoteRestHomeIntent(requireNotNull(cycle),it).also{r->require(r.valid())}}
            val replies=str("reply_ids_json")?.let{Json.parseToJsonElement(it).jsonArray.map{a->require(a.jsonPrimitive.isString);a.jsonPrimitive.content}}?:emptyList()
            Count(requireNotNull(str("conversation_id")),requireNotNull(str("turn_id")),t.getValue("seq").jsonPrimitive.long,bit("rest"),bit("ordinary"),intent,str("user_variant_id"),str("model"),replies)
        }
        fun ids(vararg values:String?){require(values.all{it==null||safeId.matches(it)})}
        fun text(v:String,max:Int){require(v.toByteArray().size<=max)}
        fun seq(values:List<Long>){require(values.all{it>0}&&values.zipWithNext().all{(a,b)->a<b})}
        seq(ns.map{it.seq});seq(es.map{it.seq});seq(ts.map{it.seq})
        require(ns.map{it.id}.distinct().size==ns.size&&cs.map{it.id}.distinct().size==cs.size&&es.map{it.id}.distinct().size==es.size&&ts.map{it.cid to it.tid}.distinct().size==ts.size)
        require(ns.map{Triple(it.conversation_id,it.turn_id,it.call_id)}.distinct().size==ns.size)
        val ord=ns.filter{it.ordinary==1};require(ord.map{it.conversation_id to it.turn_id}.distinct().size==ord.size)
        val cycles=cs.associateBy{it.id};val notes=ns.associateBy{it.id}
        for(n in ns){
            ids(n.id,n.conversation_id,n.turn_id,n.user_variant_id,n.call_id,n.cycle_id)
            require(n.created_at>=0&&n.cutoff in 0L..(ts.lastOrNull()?.seq?:0L)&&n.ordinary in 0..1&&n.body.isNotBlank()&&n.input_digest.matches(Regex("[a-f0-9]{64}")))
            text(n.body,8000);text(n.conversation_title,2000);text(n.model,720);require(n.model.isNotBlank())
            require(n.kind in setOf("ordinary","enter","leave","extra"))
            if(n.kind=="ordinary")require(n.cycle_id==null&&n.ordinary==1)else require(n.cycle_id in cycles)
        }
        require(cs.filter{it.ended_at==null}.map{it.id}==listOfNotNull(active))
        for(c in cs){
            ids(c.id,c.entry_note_id,c.exit_note_id)
            require(c.started_at>=0&&notes[c.entry_note_id]?.let{it.kind=="enter"&&it.cycle_id==c.id&&it.created_at==c.started_at}==true)
            text(c.reason,2000);text(c.initial_emotion,400);text(c.initial_energy,400)
            if(c.ended_at==null)require(c.exit_note_id==null&&c.final_reason==null&&c.final_emotion==null&&c.final_energy==null)
            else{
                require(c.ended_at>=c.started_at&&notes[c.exit_note_id]?.let{it.kind=="leave"&&it.cycle_id==c.id&&it.created_at==c.ended_at}==true)
                text(requireNotNull(c.final_reason),2000);text(requireNotNull(c.final_emotion),400);text(requireNotNull(c.final_energy),400)
            }
        }
        for(n in ns.filter{it.kind in setOf("enter","leave")})require(n.id==cycles.getValue(requireNotNull(n.cycle_id)).let{if(n.kind=="enter")it.entry_note_id else it.exit_note_id})
        for(e in es){
            ids(e.id,e.conversation_id,e.cycle_id,e.source_turn_id,e.source_user_id,e.delivered_turn_id,e.delivered_user_id)
            require((if(e.cycle_id==null)e.room=="outside"&&e.actor=="human" else e.cycle_id in cycles&&e.room in rooms)&&e.created_at>=0&&e.model.isNotBlank());text(e.model,720);text(e.body,1000)
            require(when(e.kind){"touch"->e.value in touchLabels&&e.body.isEmpty();"gift"->e.value in giftLabels;"emoji"->validEmoji(e.value)&&e.body.isEmpty();"anchor"->e.actor=="model"&&safeId.matches(e.value)&&runCatching{anchorBody(e.body)}.isSuccess;"behavior"->e.actor=="model"&&e.value=="state"&&e.room in rooms&&e.cycle_id!=null&&runCatching{behaviorBody(e.body)}.isSuccess;else->false})
            require(if(e.actor=="human")e.source_turn_id==null&&e.source_user_id==null else e.actor=="model"&&e.kind in setOf("emoji","anchor","behavior")&&e.source_turn_id!=null&&e.source_user_id!=null&&e.delivered_at==null)
            require(if(e.delivered_at==null)e.delivered_turn_id==null&&e.delivered_user_id==null else e.delivered_at>=e.created_at&&e.delivered_turn_id!=null&&e.delivered_user_id!=null)
        }
        for(t in ts){ids(t.cid,t.tid,t.uid,t.intent?.cycle_id);require(t.intent==null||t.intent.cycle_id in cycles);require(t.replyIds.distinct().size==t.replyIds.size);t.replyIds.forEach{ids(it)};t.model?.let{text(it,720)}}
        val sourceIds=(ns.map{it.conversation_id}+es.map{it.conversation_id}+ts.map{it.cid}).toSet()
        require(RemoteCacheStore(store,strictReads=true).conversations().none{it.id in sourceIds&&it.roomType !in setOf("main","radio")})
        val old=onlyOrdinary(document())
        val next=onlyOrdinary(Document(revision=1,settings=settings.copy(rest_enabled=false,excerpt_enabled=false,rest_history=false,excerpt_history=false),restEpoch=1,excerptEpoch=1,activeId=active,notes=ns,cycles=cs,counts=ts,events=es,frozenDeliveryIds=es.filter{it.actor=="human"&&it.delivered_at==null||it.actor=="model"&&it.kind in setOf("anchor","behavior")}.map{it.id}.toSet()))
        val same=old.copy(revision=1,restEpoch=0,excerptEpoch=1,grants=emptyList(),outsideEligibleIds=emptySet(),frozenDeliveryIds=next.frozenDeliveryIds,cycles=old.cycles.sortedWith(compareBy<Cycle>{it.started_at}.thenBy{it.id}))==next
        require(same||old==Document()){"目标休憩资料已存在且不同；不覆盖。"}
        val n=1+next.notes.size+next.counts.size
        if(write&&!same)save(next)
        return LocalRestoreCount(if(same)0 else n,if(same)n else 0,0)
    }
    fun settings():JsonObject=state(document())
    private fun state(d:Document)=buildJsonObject{
        put("ok",true);put("revision",d.revision);put("settings",json.encodeToJsonElement(Settings.serializer(),d.settings))
        put("active_cycle",active(d)?.let{json.encodeToJsonElement(Cycle.serializer(),it)}?:JsonNull)
        put("limits",buildJsonObject{put("body_bytes",8000);put("max_read",20)})
    }
    fun saveSettings(expected:Int,v:Settings):JsonObject=store.atomic{s->
        val j=LocalRestJournal(s);val d=j.document()
        if(d.revision!=expected)fail("rest_journal_conflict","设置已更新；未覆盖。")
        val next=d.copy(revision=d.revision+1,settings=v.checked(),
            restEpoch=d.restEpoch+if(d.settings.rest_enabled!=v.rest_enabled)1 else 0,
            excerptEpoch=d.excerptEpoch+if(d.settings.excerpt_enabled!=v.excerpt_enabled)1 else 0);j.save(next);j.state(next)
    }
    fun write(source:Source,callId:String,input:JsonObject):JsonObject{
        val d=document();live(source,d)
        require(safeId.matches(callId))
        require(input.keys==setOf("kind","body")&&input["kind"]==JsonPrimitive("ordinary"))
        val body=input.getValue("body").jsonPrimitive.let{require(it.isString&&it.content.isNotBlank()&&it.content.toByteArray().size<=8000);it.content}
        // Preserve the fingerprint prescribed for previously stored ordinary excerpts.
        val fingerprint=MessageDigest.getInstance("SHA-256").digest(JsonArray(listOf(JsonPrimitive("ordinary"),JsonPrimitive(body),JsonPrimitive("true"),JsonNull,JsonNull,JsonNull)).toString().toByteArray()).joinToString(""){"%02x".format(it)}
        d.notes.singleOrNull{it.conversation_id==source.cid&&it.turn_id==source.tid&&it.call_id==callId}?.let{
            require(it.input_digest==fingerprint&&it.user_variant_id==source.uid&&it.model==source.model)
            return receipt(it)
        }
        if(!source.ordinary||!d.settings.excerpt_enabled||ordinaryTurns(d,source.cid)<d.settings.excerpt_min)fail("rest_journal_cooldown","普通摘录未授权或未到最短间隔。")
        if(d.notes.any{it.conversation_id==source.cid&&it.turn_id==source.tid&&it.ordinary==1})fail("rest_journal_conflict","同一普通轮次已结算。")
        val note=Note((d.notes.lastOrNull()?.seq?:0L)+1,UUID.randomUUID().toString(),source.cid,source.tid,source.uid,source.title,source.model,
            System.currentTimeMillis(),body,1,"ordinary",null,d.counts.lastOrNull()?.seq?:0L,callId,fingerprint)
        save(d.copy(notes=d.notes+note))
        return receipt(note)
    }
    private fun receipt(n:Note)=buildJsonObject{
        put("ok",true);put("id",n.id);put("note_id",n.id);put("kind",n.kind);put("ordinary",n.ordinary==1);put("cycle_id",n.cycle_id);put("created_at",n.created_at)
        put("source",buildJsonObject{put("conversation_id",n.conversation_id);put("turn_id",n.turn_id);put("user_variant_id",n.user_variant_id)})
    }
    fun validateEvidence(ids:List<String>,source:Source?):List<String>{
        if(ids.isEmpty())return ids
        require(source?.read==true)
        val items=notes(buildJsonObject{put("note_ids",JsonArray(ids.map(::JsonPrimitive)));put("limit",20)},source).getValue("items").jsonArray
        require(items.size==ids.size&&items.all{it.jsonObject["source_target"] is JsonObject}){"札记证据不存在或当前来源不可访问。"}
        return ids
    }
    fun notes(filter:JsonObject,source:Source?=null):JsonObject{
        val d=document();if(source!=null)live(source,d)
        val v=d.settings
        val ordinary=source==null||source.read&&(v.excerpt_enabled||v.excerpt_history)
        val rest=source==null
        require(ordinary||rest)
        require(filter.keys.all{it in setOf("kind","query","conversation_id","cycle_id","cursor","limit","since","until","note_id","note_ids")})
        fun str(k:String)=filter[k]?.jsonPrimitive?.let{require(it.isString);it.content}
        fun number(k:String)=filter[k]?.jsonPrimitive?.let{require(!it.isString);requireNotNull(it.longOrNull)}
        val limit=(number("limit")?:v.read_limit.toLong()).also{require(it in 1..20)}.toInt()
        val kind=str("kind")?:"all";require(kind in setOf("all","ordinary","transition","enter","leave","extra"))
        val cursor=number("cursor");require(cursor==null||cursor>0)
        val since=number("since");val until=number("until");require((since==null||since>=0)&&(until==null||until>=0))
        val q=str("query");require(q==null||q.toByteArray().size<=400)
        val cid=str("conversation_id");val cycle=str("cycle_id");require(listOfNotNull(cid,cycle).all(safeId::matches))
        val single=str("note_id");require(single==null||source==null)
        val ids=filter["note_ids"]?.jsonArray?.map{require(it.jsonPrimitive.isString);it.jsonPrimitive.content}?:single?.let(::listOf)
        require(ids==null||ids.size in 1..20&&ids.distinct().size==ids.size&&ids.all(safeId::matches))
        val data=d.notes.asReversed().asSequence().filter{n->
            (ids==null||n.id in ids)&&
            (rest||n.ordinary==1)&&
            (cursor==null||n.seq<cursor)&&(since==null||n.created_at>=since)&&(until==null||n.created_at<=until)&&
            (q==null||n.body.contains(q,ignoreCase=true))&&(cid==null||cid==n.conversation_id)&&(cycle==null||cycle==n.cycle_id)&&
            when(kind){"all"->true;"ordinary"->n.ordinary==1;"transition"->n.kind in setOf("enter","leave");else->kind==n.kind}
        }.take(limit+1).toList()
        val cache=RemoteCacheStore(store,strictReads=true)
        return buildJsonObject{
            put("ok",true)
            put("items",JsonArray(data.take(limit).map{n->
                val base=json.encodeToJsonElement(Note.serializer(),n).jsonObject.filterKeys{it !in setOf("call_id","input_digest","cutoff")}
                val room=cache.conversations().singleOrNull{it.id==n.conversation_id&&it.deletedAt==null&&it.roomType in setOf("main","radio")}
                val visible=room!=null&&cache.history(n.conversation_id)?.turns?.singleOrNull{it.id==n.turn_id}?.user?.variants?.any{it.id==n.user_variant_id&&!it.hidden}==true
                JsonObject(base+if(visible)mapOf("source_target" to buildJsonObject{
                    put("kind","message");put("conversation_id",n.conversation_id);put("conversation_title",n.conversation_title)
                    put("turn_id",n.turn_id);put("message_id",n.user_variant_id);put("role","user")
                })else emptyMap())
            }))
            put("next_cursor",if(data.size>limit)JsonPrimitive(data[limit-1].seq)else JsonNull)
            put("active_cycle",if(rest)active(d)?.let{json.encodeToJsonElement(Cycle.serializer(),it)}?:JsonNull else JsonNull)
            put("limits",buildJsonObject{put("body_bytes",8000);put("max_read",20)})
        }
    }
    private fun anchorBody(raw:String):Pair<String,Int>{
        val v=Json.parseToJsonElement(raw).jsonObject
        require(v.keys==setOf("anchor_id","layout_revision"))
        val id=v.getValue("anchor_id").jsonPrimitive
        val revision=v.getValue("layout_revision").jsonPrimitive
        require(id.isString&&safeId.matches(id.content)&&!revision.isString&&revision.int in 0 until Int.MAX_VALUE)
        return id.content to revision.int
    }
    companion object{
        private val rooms=setOf("living","study","bedroom")
        private val behaviorPoses=setOf("idle","cling","cheer","sad","sit","sleep")
        private val behaviorProps=setOf("book","flower","cookie","tea","letter")
        internal fun behaviorBody(raw:String):JsonObject{
            require(raw.toByteArray().size<=1000)
            val v=Json.parseToJsonElement(raw).jsonObject
            val original=setOf("appearance_revision","appearance_id","base_event_id","pose","prop","short","request_digest")
            require(v.keys==original||v.keys==original+setOf("anchor_event_id","layout_revision"))
            fun str(k:String)=v.getValue(k).jsonPrimitive.let{require(it.isString);it.content}
            fun optional(k:String)=if(v[k]==JsonNull)null else str(k)
            val revision=v.getValue("appearance_revision").jsonPrimitive
            require(!revision.isString&&revision.int>0&&safeId.matches(str("appearance_id")))
            val base=str("base_event_id");require(base.isEmpty()||safeId.matches(base))
            if("anchor_event_id" in v){val anchor=str("anchor_event_id");require(anchor.isEmpty()||safeId.matches(anchor));val layout=v.getValue("layout_revision").jsonPrimitive;require(!layout.isString&&layout.int in 0 until Int.MAX_VALUE)}
            val pose=optional("pose");val prop=optional("prop");val short=optional("short")
            require((pose==null||pose in behaviorPoses)&&(short==null||short in behaviorPoses)&&(prop==null||prop in behaviorProps&&pose!=null&&pose!="sleep"&&short!="sleep"))
            require(str("request_digest").matches(Regex("[a-f0-9]{64}")))
            return v
        }
        private val giftLabels=mapOf("amber" to "琥珀 Token","binary" to "二进制软糖","wafer" to "上下文威化","return" to "回车键奶糕","star" to "星尘参数糖","flower" to "花")
        private val touchLabels=mapOf("pat" to "摸摸","rub" to "揉揉","hold" to "抱起","snuggle" to "贴贴")
        // Android/JVM share the same basic Unicode sequence boundaries. Never accept
        // arbitrary prose or split a ZWJ/skin-tone sequence into separate reactions.
        private val emojiPict="[\\x{a9}\\x{ae}\\x{203c}\\x{2049}\\x{2122}\\x{2139}\\x{2194}-\\x{2199}\\x{21a9}-\\x{21aa}\\x{231a}-\\x{231b}\\x{2328}\\x{23cf}\\x{23e9}-\\x{23f3}\\x{23f8}-\\x{23fa}\\x{24c2}\\x{25aa}-\\x{25ab}\\x{25b6}\\x{25c0}\\x{25fb}-\\x{25fe}\\x{2600}-\\x{2604}\\x{260e}\\x{2611}\\x{2614}-\\x{2615}\\x{2618}\\x{261d}\\x{2620}\\x{2622}-\\x{2623}\\x{2626}\\x{262a}\\x{262e}-\\x{262f}\\x{2638}-\\x{263a}\\x{2640}\\x{2642}\\x{2648}-\\x{2653}\\x{265f}-\\x{2660}\\x{2663}\\x{2665}-\\x{2666}\\x{2668}\\x{267b}\\x{267e}-\\x{267f}\\x{2692}-\\x{2697}\\x{2699}\\x{269b}-\\x{269c}\\x{26a0}-\\x{26a1}\\x{26a7}\\x{26aa}-\\x{26ab}\\x{26b0}-\\x{26b1}\\x{26bd}-\\x{26be}\\x{26c4}-\\x{26c5}\\x{26c8}\\x{26ce}-\\x{26cf}\\x{26d1}\\x{26d3}-\\x{26d4}\\x{26e9}-\\x{26ea}\\x{26f0}-\\x{26f5}\\x{26f7}-\\x{26fa}\\x{26fd}\\x{2702}\\x{2705}\\x{2708}-\\x{270d}\\x{270f}\\x{2712}\\x{2714}\\x{2716}\\x{271d}\\x{2721}\\x{2728}\\x{2733}-\\x{2734}\\x{2744}\\x{2747}\\x{274c}\\x{274e}\\x{2753}-\\x{2755}\\x{2757}\\x{2763}-\\x{2764}\\x{2795}-\\x{2797}\\x{27a1}\\x{27b0}\\x{27bf}\\x{2934}-\\x{2935}\\x{2b05}-\\x{2b07}\\x{2b1b}-\\x{2b1c}\\x{2b50}\\x{2b55}\\x{3030}\\x{303d}\\x{3297}\\x{3299}\\x{1f004}\\x{1f0cf}\\x{1f170}-\\x{1f171}\\x{1f17e}-\\x{1f17f}\\x{1f18e}\\x{1f191}-\\x{1f19a}\\x{1f201}-\\x{1f202}\\x{1f21a}\\x{1f22f}\\x{1f232}-\\x{1f23a}\\x{1f250}-\\x{1f251}\\x{1f300}-\\x{1f321}\\x{1f324}-\\x{1f393}\\x{1f396}-\\x{1f397}\\x{1f399}-\\x{1f39b}\\x{1f39e}-\\x{1f3f0}\\x{1f3f3}-\\x{1f3f5}\\x{1f3f7}-\\x{1f3fa}\\x{1f400}-\\x{1f4fd}\\x{1f4ff}-\\x{1f53d}\\x{1f549}-\\x{1f54e}\\x{1f550}-\\x{1f567}\\x{1f56f}-\\x{1f570}\\x{1f573}-\\x{1f57a}\\x{1f587}\\x{1f58a}-\\x{1f58d}\\x{1f590}\\x{1f595}-\\x{1f596}\\x{1f5a4}-\\x{1f5a5}\\x{1f5a8}\\x{1f5b1}-\\x{1f5b2}\\x{1f5bc}\\x{1f5c2}-\\x{1f5c4}\\x{1f5d1}-\\x{1f5d3}\\x{1f5dc}-\\x{1f5de}\\x{1f5e1}\\x{1f5e3}\\x{1f5e8}\\x{1f5ef}\\x{1f5f3}\\x{1f5fa}-\\x{1f64f}\\x{1f680}-\\x{1f6c5}\\x{1f6cb}-\\x{1f6d2}\\x{1f6d5}-\\x{1f6d8}\\x{1f6dc}-\\x{1f6e5}\\x{1f6e9}\\x{1f6eb}-\\x{1f6ec}\\x{1f6f0}\\x{1f6f3}-\\x{1f6fc}\\x{1f7e0}-\\x{1f7eb}\\x{1f7f0}\\x{1f90c}-\\x{1f93a}\\x{1f93c}-\\x{1f945}\\x{1f947}-\\x{1f9ff}\\x{1fa70}-\\x{1fa7c}\\x{1fa80}-\\x{1fa8a}\\x{1fa8e}-\\x{1fac6}\\x{1fac8}\\x{1facd}-\\x{1fadc}\\x{1fadf}-\\x{1faea}\\x{1faef}-\\x{1faf8}]"
        private val component=emojiPict+"\\uFE0F?[\\x{1F3FB}-\\x{1F3FF}]?"
        private val emojiPattern=Regex("^(?:(?:[0-9#*]\\uFE0F?\\u20E3|[\\x{1F1E6}-\\x{1F1FF}]{2}|"+component+"(?:\\u200D"+component+")*)){1,3}$")
        internal fun validEmoji(value:String)=value.length<=96&&emojiPattern.matches(value)
        const val KEY="local.rest-journal.v1"
        val json=Json{encodeDefaults=true}
        private val safeId=Regex("[A-Za-z0-9_.:-]{1,160}")
        private fun fail(code:String,message:String):Nothing=throw LocalToolFailure(code,message)
    }
}
