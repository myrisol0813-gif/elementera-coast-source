package com.elementeracoast.app.core.local

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class LocalCoastTransportTest {
    private val mime = "application/json".toMediaType()
    private val json = Json
    private fun client(store: LocalPersistence) = OkHttpClient.Builder()
        .dns(object : okhttp3.Dns {
            override fun lookup(hostname: String): List<java.net.InetAddress> =
                throw AssertionError("Local mode attempted DNS")
        })
        .addInterceptor(LocalCoastTransport(store)).build()
    private fun call(client: OkHttpClient, path: String, method: String = "GET", body: String = "{}"): Pair<Int, JsonObject> {
        val builder = Request.Builder().url("https://" + LocalCoastTransport.HOST + path)
        builder.method(method, if (method == "GET" || method == "DELETE") null else body.toRequestBody(mime))
        return client.newCall(builder.build()).execute().use {
            it.code to json.parseToJsonElement(it.body!!.string()).jsonObject
        }
    }

    @Test fun recordsPersistAcrossTransportInstancesAndRemainIsolated() {
        val online = MemoryLocalPersistence()
        val local = MemoryLocalPersistence()
        val a = client(local)
        val created = call(a, "/api/chat/conversations", "POST", """{"title":"本机记录","room_type":"main"}""").second
        val id = created["conversation"]!!.jsonObject["id"]!!.jsonPrimitive.content
        val path = "/api/chat/history?conversation_id=" + id
        assertEquals(200, call(a, path, "PUT", """{"turns":[{"id":"t1","user":{"variants":[{"id":"u1","content":"local only"}]}}]}""").first)
        val reopened = client(local)
        assertTrue(call(reopened, path).second.toString().contains("local only"))
        assertEquals(0, call(client(online), "/api/chat/conversations").second["conversations"]!!.jsonArray.size)
        assertEquals(1, call(reopened, "/api/chat/search?q=local").second["results"]!!.jsonArray.size)
        assertEquals(200, call(reopened, "/api/chat/conversations/" + id, "PATCH", """{"title":"改名"}""").first)
        assertTrue(call(reopened, "/api/export/v1-snapshot").second.toString().contains("local only"))
        assertEquals(200, call(reopened, "/api/chat/conversations/" + id, "DELETE").first)
        assertEquals(404, call(reopened, path).first)
    }

    @Test fun unsupportedOperationsAndWrongHostsCannotReachNetwork() {
        val a = client(MemoryLocalPersistence())
        assertEquals(501, call(a, "/api/chat", "POST").first)
        assertEquals(501, call(a, "/api/memory/user-portrait/candidates", "POST").first)
        a.newCall(Request.Builder().url("https://example.com/").build()).execute().use {
            assertEquals(403, it.code)
        }
    }

    @Test fun localKnowledgeIsDurableAndInjectedWithoutNetwork(){
        val store=MemoryLocalPersistence()
        val a=client(store)
        assertEquals(200,call(a,"/api/memory/custom-instructions","PUT","""{"content":"Keep original text"}""").first)
        assertEquals(200,call(a,"/api/worldbook","POST","""{"title":"Coast","content":"Matched text","keywords":["wave"]}""").first)
        assertEquals(200,call(a,"/api/worldbook","POST","""{"title":"Visitor","content":"Private visitor text","keywords":["wave"],"scope":"visitor","visitor_safe":true}""").first)
        val reopened=client(store)
        assertTrue(call(reopened,"/api/memory/custom-instructions").second.toString().contains("Keep original text"))
        assertEquals(2,call(reopened,"/api/worldbook").second.getValue("entries").jsonArray.size)
        val id=call(reopened,"/api/chat/conversations","POST").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val body=buildJsonObject{
            put("conversation_id",id);put("source_turn_id","turn1");put("model","fixture");put("local_date","2026-11-24");put("local_datetime","2026-11-24T12:00:00")
            putJsonArray("messages"){add(buildJsonObject{put("role","user");put("content","wave")})}
        }
        val response=call(reopened,"/api/chat/native-context","POST",body.toString())
        assertEquals(200,response.first)
        assertTrue(response.second.toString().contains("Keep original text"));assertTrue(response.second.toString().contains("Matched text"))
        assertFalse(response.second.toString().contains("Private visitor text"))
        assertTrue(LocalKnowledgeStore(store).context(listOf(com.elementeracoast.app.core.remote.RemoteChatMessage("user","wave")),1800,"main_chat").receipt.customInstructions.delivered)
        val longText="长".repeat(6000)
        val over=LocalKnowledgeStore(store).context(listOf(com.elementeracoast.app.core.remote.RemoteChatMessage("user",longText)),1800,"main_chat")
        assertTrue(over.receipt.contextBudget.exceedsComfortCeiling)
        assertEquals(longText,over.messages.last().content)
    }
    @Test fun permanentWorldbookDeletionIsDistinctFromDisabling(){
        val store=MemoryLocalPersistence()
        val a=client(store)
        fun create(title:String)=call(a,"/api/worldbook","POST",buildJsonObject{put("title",title);put("content","test")}.toString()).second.getValue("entry").jsonObject.getValue("id").jsonPrimitive.content
        val id=create("remove");val keep=create("keep")
        assertEquals(200,call(a,"/api/worldbook/"+id,"DELETE").first)
        assertFalse(LocalKnowledgeStore(store).entries().single{it.id==id}.enabled)
        val result=call(a,"/api/worldbook/"+id+"/permanent","DELETE")
        assertEquals(200,result.first);assertEquals(id,result.second.getValue("deleted_id").jsonPrimitive.content)
        assertEquals(listOf(keep),LocalKnowledgeStore(store).entries().map{it.id})
    }
    @Test fun dailyRecordsSurviveReopen() {
        val local = MemoryLocalPersistence()
        val a = client(local)
        assertEquals(200, call(a, "/api/daily/diaries", "POST", """{"date":"2026-11-24","text":"本机日记"}""").first)
        assertTrue(call(client(local), "/api/daily/diaries").second.toString().contains("本机日记"))
    }

    @Test fun nativeToolRouteUsesOnlyAuthorizedLocalSession() {
        val local=MemoryLocalPersistence()
        val a=client(local)
        fun create(title:String)=call(a,"/api/chat/conversations","POST",buildJsonObject{put("title",title)}.toString()).second
            .getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val cid=create("current");val old=create("old")
        assertEquals(200,call(a,"/api/chat/history?conversation_id="+cid,"PUT",
            """{"context_settings":{"cross_window_auto":true},"turns":[{"id":"t1","user":{"variants":[{"id":"u1","content":"问题"}]}}]}""").first)
        assertEquals(200,call(a,"/api/chat/history?conversation_id="+old,"PUT",
            """{"turns":[{"id":"t2","user":{"variants":[{"id":"u2","content":"旧信全文"}]}}]}""").first)
        val request=buildJsonObject{
            put("conversation_id",cid);put("source_turn_id","t1");put("message_id","assistant1");put("model","fixture")
            put("local_date","2026-11-25");put("local_datetime","2026-11-25T12:00:00")
            putJsonObject("cross_window"){put("mode","model_decides")}
            putJsonArray("messages"){add(buildJsonObject{put("role","user");put("content","问题")})}
        }
        val context=call(a,"/api/chat/native-context","POST",request.toString())
        assertEquals(200,context.first)
        assertTrue(context.second.getValue("tools").toString().contains("cross_window_keyword_search"))
        assertFalse(context.second.getValue("model_messages").toString().contains("旧信全文"))
        fun invoke(id:String,name:String,args:String):Pair<Int,JsonObject>{
            val body=JsonObject(request+("tool_call" to buildJsonObject{
                put("id",id);put("type","function");putJsonObject("function"){put("name",name);put("arguments",args)}
            }))
            return call(a,"/api/chat/native-tool","POST",body.toString())
        }
        val found=invoke("call1","cross_window_keyword_search","""{"query":"旧信"}""")
        assertEquals(200,found.first);assertTrue(found.second.getValue("ok").jsonPrimitive.boolean)
        val args=buildJsonObject{putJsonArray("messages"){add(buildJsonObject{put("conversation_id",old);put("message_id","u2")})}}.toString()
        val read=invoke("call2","cross_window_read_messages",args)
        assertTrue(read.second.getValue("ok").jsonPrimitive.boolean)
        assertTrue(read.second.getValue("output").jsonPrimitive.content.contains("旧信全文"))
        assertEquals(2,LocalToolAudit(local).read().size)
        assertEquals(200,call(a,"/api/chat/history?conversation_id="+cid,"PUT",
            """{"turns":[{"id":"t1","user":{"variants":[{"id":"u1","content":"问题"}]}}]}""").first)
        assertFalse(invoke("call3","cross_window_keyword_search","""{"query":"旧信"}""").second.getValue("ok").jsonPrimitive.boolean)
    }

    @Test fun localEchoReadsHistoricalAndActualMetadataWithoutNetwork(){
        val local=MemoryLocalPersistence();val a=client(local)
        val id=call(a,"/api/chat/conversations","POST").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val payload="""{"turns":[{"id":"t1","user":{"variants":[{"id":"u1","content":"问题"}]},"assistant":{"variantsByUserVariant":{"0":[{"id":"a1","content":"旧回复","model_id":"fixture","finish_reason":"stop"},{"id":"a2","content":"新回复","model_echo":{"provider":"fixture.example","requested_model":"fixture","reasoning_text":"返回的摘要","finish_reason":"stop"},"usage":{"prompt_tokens":100,"cached_tokens":25,"completion_tokens":10}}]}}}]}"""
        assertEquals(200,call(a,"/api/chat/history?conversation_id="+id,"PUT",payload).first)
        fun get(mid:String)=call(client(local),"/api/chat/message-metadata?conversation_id="+id+"&message_id="+mid+"&include_raw=1")
        assertEquals("not_returned",get("a1").second.getValue("status").jsonPrimitive.content)
        val echo=get("a2");assertEquals(200,echo.first)
        assertEquals("saved",echo.second.getValue("status").jsonPrimitive.content)
        assertEquals(25,echo.second.getValue("metadata").jsonObject.getValue("usage").jsonObject.getValue("cached_tokens").jsonPrimitive.int)
        assertEquals(404,get("u1").first)
        assertEquals(404,get("missing").first)
    }
    @Test fun autonomousWakeDraftIsWindowScopedAndNeverArmsLocally(){
        val store=MemoryLocalPersistence();val a=client(store)
        fun create()=call(a,"/api/chat/conversations","POST").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val cid=create();val other=create();val base="/api/chat/dream-tide"
        val draft=buildJsonObject{
            put("conversation_id",cid);put("revision",JsonNull);put("action","save");put("modelId","local:fixture")
            putJsonObject("config"){
                put("timeZone","UTC");put("dailyTime","09:00")
                putJsonObject("execution"){put("invitation","自主活动");put("tokenBudget",8000)}
            }
        }
        assertEquals(200,call(a,base,"POST",draft.toString()).first)
        val reopened=client(store)
        val saved=call(reopened,base+"?conversation_id="+cid).second.getValue("settings").jsonObject
        assertFalse(saved.getValue("enabled").jsonPrimitive.boolean)
        assertEquals("local:fixture",saved.getValue("modelId").jsonPrimitive.content)
        assertFalse(call(reopened,base+"?conversation_id="+other).second.toString().contains("自主活动"))
        assertEquals(409,call(reopened,base,"POST",draft.toString()).first)
        val arm=JsonObject(draft+mapOf("revision" to saved.getValue("revision"),"action" to JsonPrimitive("arm"),"confirmExecution" to JsonPrimitive(true)))
        assertEquals(409,call(reopened,base,"POST",arm.toString()).first)
        assertEquals(0,call(reopened,base+"/activity?conversation_id="+cid).second.getValue("items").jsonArray.size)
        assertEquals(200,call(reopened,"/api/chat/conversations/"+cid,"DELETE").first)
        assertEquals("",store.get("local.dream.settings."+cid))
    }


    @Test fun chatPartitionsPersistWithoutChangingConversationHistory(){
        val store=MemoryLocalPersistence();val a=client(store);val root="/api/chat/partitions"
        fun create(room:String="main")=call(a,"/api/chat/conversations","POST",buildJsonObject{put("title","同名");put("room_type",room)}.toString()).second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val first=create();val second=create();val radio=create("radio")
        val history="/api/chat/history?conversation_id="+first
        assertEquals(200,call(a,history,"PUT","""{"turns":[{"id":"t","user":{"variants":[{"id":"u","content":"原文"}]}}]}""").first)
        val part=call(a,root,"POST","""{"name":"旧信"}""")
        assertEquals(201,part.first)
        val pid=part.second.getValue("partition").jsonObject.getValue("id").jsonPrimitive.content
        fun move(cid:String,p:String?)=call(a,root+"/membership","PUT",buildJsonObject{put("conversation_id",cid);put("partition_id",p?.let(::JsonPrimitive)?:JsonNull)}.toString())
        assertEquals(200,move(first,pid).first);assertEquals(400,move(radio,pid).first);assertEquals(409,move(second,"missing").first)
        val reopened=client(store)
        assertEquals(first,call(reopened,root).second.getValue("memberships").jsonArray.single().jsonObject.getValue("conversation_id").jsonPrimitive.content)
        assertEquals(200,call(reopened,root+"/"+pid,"PATCH","""{"name":"新名字"}""").first)
        assertEquals(200,call(reopened,root+"/"+pid,"DELETE").first)
        assertEquals(0,call(reopened,root).second.getValue("memberships").jsonArray.size)
        assertTrue(call(reopened,history).second.toString().contains("原文"))
        assertEquals(3,call(reopened,"/api/chat/conversations").second.getValue("conversations").jsonArray.size)
        assertEquals(0,call(client(MemoryLocalPersistence()),root).second.getValue("partitions").jsonArray.size)
    }

    @Test fun rikkaImportPreservesLongTextAndOriginalsAndNeverResurrects(){
        val store=MemoryLocalPersistence();val a=client(store);val root="/api/rikkahub/import"
        val part=call(a,"/api/chat/partitions","POST","""{"name":"旧信"}""").second.getValue("partition").jsonObject.getValue("id").jsonPrimitive.content
        val text="原文".repeat(10000);val time="2026-08-01T00:00:00.123456+08:00"
        val payload=buildJsonObject{
            put("source_window_id","fixture");put("title","旧信");put("partition_id",part)
            putJsonArray("messages"){add(buildJsonObject{put("id","u1");put("role","user");put("content",text);put("created_at",time);putJsonArray("attachments"){add(buildJsonObject{put("id","file")})}})}
            putJsonArray("attachments"){add(buildJsonObject{put("id","file");put("name","x.txt");put("mime_type","text/plain");put("byte_length",5);put("data_base64","aGVsbG8=")})}
        }
        val result=call(a,root,"POST",payload.toString());assertEquals(201,result.first)
        val cid=result.second.getValue("import").jsonObject.getValue("conversation_id").jsonPrimitive.content
        val history=com.elementeracoast.app.core.remote.RemoteCacheStore(store).history(cid)!!
        assertEquals(text,history.turns[0].user.variants[0].content);assertEquals(time,history.turns[0].user.variants[0].createdAt)
        val files=LocalAttachmentStore(store);assertArrayEquals("hello".encodeToByteArray(),files.bytes(files.entries().single()))
        assertEquals(part,call(client(store),"/api/chat/partitions").second.getValue("memberships").jsonArray.single().jsonObject.getValue("partition_id").jsonPrimitive.content)
        assertEquals("skipped",call(a,root,"POST",payload.toString()).second.getValue("import").jsonObject.getValue("status").jsonPrimitive.content)
        val invalid=JsonObject(payload+mapOf("source_window_id" to JsonPrimitive("invalid"),"attachments" to JsonArray(emptyList())))
        assertEquals(400,call(a,root,"POST",invalid.toString()).first)
        assertEquals(1,call(a,"/api/chat/conversations").second.getValue("conversations").jsonArray.size)
        assertEquals(200,call(a,"/api/chat/conversations/"+cid,"DELETE").first)
        assertEquals("source_deleted",call(client(store),root,"POST",payload.toString()).second.getValue("import").jsonObject.getValue("reason").jsonPrimitive.content)
        assertEquals(0,call(a,"/api/chat/conversations").second.getValue("conversations").jsonArray.size)
    }

    @Test fun projectsKeepCanonicalHistoryAndReleaseWindowsToMain(){
        val store=MemoryLocalPersistence();val a=client(store);val root="/api/chat/projects"
        val cid=call(a,"/api/chat/conversations","POST","""{"title":"同名"}""").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val history="/api/chat/history?conversation_id="+cid
        assertEquals(200,call(a,history,"PUT","""{"turns":[{"id":"t","user":{"variants":[{"id":"u","content":"原文"}]}}]}""").first)
        val part=call(a,"/api/chat/partitions","POST","""{"name":"旧信"}""").second.getValue("partition").jsonObject.getValue("id").jsonPrimitive.content
        fun assign(path:String,key:String,value:String?)=call(a,path,"PUT",buildJsonObject{put("conversation_id",cid);put(key,value?.let(::JsonPrimitive)?:JsonNull)}.toString())
        assertEquals(200,assign("/api/chat/partitions/membership","partition_id",part).first)
        val project=call(a,root,"POST","""{"name":"研究"}""");assertEquals(201,project.first)
        val pid=project.second.getValue("project").jsonObject.getValue("id").jsonPrimitive.content
        assertEquals(200,assign(root+"/membership","project_id",pid).first)
        assertEquals(0,call(a,"/api/chat/partitions").second.getValue("memberships").jsonArray.size)
        assertEquals(409,assign("/api/chat/partitions/membership","partition_id",part).first)
        assertEquals(201,call(a,root+"/conversation","POST",buildJsonObject{put("project_id",pid)}.toString()).first)
        assertEquals(2,call(client(store),root).second.getValue("memberships").jsonArray.size)
        assertEquals(200,call(a,root+"/"+pid,"DELETE").first)
        assertEquals(0,call(a,root).second.getValue("memberships").jsonArray.size)
        assertTrue(call(a,history).second.toString().contains("原文"))
        assertEquals(2,call(a,"/api/chat/conversations").second.getValue("conversations").jsonArray.size)
        assertEquals(200,assign("/api/chat/partitions/membership","partition_id",part).first)
    }

    @Test fun projectSettingsScopeAndActualLocalContext(){
        val store=MemoryLocalPersistence();val a=client(store);val root="/api/chat/projects"
        val cid=call(a,"/api/chat/conversations","POST","""{"title":"项目内"}""").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val other=call(a,"/api/chat/conversations","POST","""{"title":"项目外"}""").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val pid=call(a,root,"POST","""{"name":"研究"}""").second.getValue("project").jsonObject.getValue("id").jsonPrimitive.content
        val key=root+"/"+pid+"/settings"
        val knowledge=LocalKnowledgeStore(store)
        knowledge.saveInstructions(com.elementeracoast.app.core.remote.RemoteCustomInstructionsPutRequest(content="GLOBAL_FIXTURE_79"))
        fun move(dest:String?)=call(a,root+"/membership","PUT",buildJsonObject{put("conversation_id",cid);put("project_id",dest?.let(::JsonPrimitive)?:JsonNull)}.toString())
        fun settings(text:String,mode:String)=call(a,key,"PUT",buildJsonObject{put("instructions",text);put("instruction_mode",mode)}.toString())
        fun context(id:String)=knowledge.context(listOf(com.elementeracoast.app.core.remote.RemoteChatMessage("user","测试")),6000,"main_chat",id)
        assertEquals("inherit",call(a,key).second.getValue("settings").jsonObject.getValue("instruction_mode").jsonPrimitive.content)
        assertEquals(200,move(pid).first)
        val text="【原始标题】\nPROJECT_FIXTURE_79"
        assertEquals(200,settings(text,"inherit").first)
        val ctx=context(cid)
        assertTrue(ctx.messages.first().content.contains("GLOBAL_FIXTURE_79"))
        assertTrue(ctx.messages.first().content.contains(text))
        assertEquals(text,ctx.receipt.projectInstructions?.content)
        assertTrue(!context(other).messages.first().content.contains(text))
        assertEquals(200,settings("ONLY_PROJECT_79","project_only").first)
        assertTrue(!context(cid).messages.first().content.contains("GLOBAL_FIXTURE_79"))
        assertTrue(context(cid).messages.first().content.contains("ONLY_PROJECT_79"))
        assertEquals(400,settings("","project_only").first)
        assertEquals("ONLY_PROJECT_79",call(client(store),key).second.getValue("settings").jsonObject.getValue("instructions").jsonPrimitive.content)
        assertEquals(200,move(null).first)
        assertTrue(context(cid).messages.first().content.contains("GLOBAL_FIXTURE_79"))
        assertTrue(context(cid).receipt.projectInstructions==null)
        assertEquals(200,call(a,root+"/"+pid,"DELETE").first)
        assertEquals(404,call(a,key).first)
    }

    @Test fun staleHistoryWriteCannotReplaceNewLocalRecord(){
        val store=MemoryLocalPersistence()
        val first=client(store);val second=client(store)
        val cid=call(first,"/api/chat/conversations","POST").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val path="/api/chat/history?conversation_id="+cid
        fun revision(c:OkHttpClient)=call(c,path).second.getValue("history").jsonObject.getValue("history_revision").jsonPrimitive.content
        fun put(c:OkHttpClient,base:String,content:String):Int{
            val body=buildJsonObject{putJsonArray("turns"){add(buildJsonObject{put("id","turn");putJsonObject("user"){putJsonArray("variants"){add(buildJsonObject{put("id","user");put("content",content)})}}})}}.toString()
            val request=Request.Builder().url("https://"+LocalCoastTransport.HOST+path).header("X-Coast-Base-Revision",base).put(body.toRequestBody(mime)).build()
            return c.newCall(request).execute().use{it.code}
        }
        val old=revision(first);assertEquals(old,revision(second))
        assertEquals(200,put(first,old,"first saved"))
        val fresh=revision(second);assertNotEquals(old,fresh)
        assertEquals(409,put(second,old,"stale replacement"))
        assertTrue(call(second,path).second.toString().contains("first saved"))
        assertEquals(fresh,revision(second))
        assertEquals(200,put(second,fresh,"explicit new edit"))
        assertTrue(call(first,path).second.toString().contains("explicit new edit"))
    }

    @Test fun localRepositoryCacheCannotOverwriteCanonicalHistory()=kotlinx.coroutines.runBlocking{
        val store=MemoryLocalPersistence()
        val transport=LocalCoastTransport(store)
        val api=com.elementeracoast.app.core.network.CoastApiClient(
            com.elementeracoast.app.core.network.CoastApiConfig("https://"+LocalCoastTransport.HOST,transport),client(store))
        val cid=api.createConversation("cache fence","main").id
        val cache=com.elementeracoast.app.core.remote.RemoteCacheStore(store,strictReads=true)
        val repository=com.elementeracoast.app.feature.chat.DefaultChatRepository(api,cache,localAuthority=true)
        val base=repository.loadHistory(cid)
        val edit=com.elementeracoast.app.feature.chat.ChatSyncMapper.appendUser(base,"new local record",emptyList()).history
        repository.cacheHistory(cid,edit)
        assertEquals(base,repository.cachedHistory(cid))
        assertTrue(cache.history(cid)!!.turns.isEmpty())
        val saved=repository.persistHistory(cid,edit)
        assertEquals("new local record",saved.turns.single().user.variants.single().content)
        assertEquals(saved,repository.cachedHistory(cid))
        repository.cacheHistory(cid,base)
        assertEquals(saved,repository.cachedHistory(cid))
        val rejected=runCatching{repository.persistHistory(cid,base)}.exceptionOrNull()
        assertEquals("history_changed",(rejected as com.elementeracoast.app.core.network.CoastApiException).type)
        assertEquals(saved,repository.cachedHistory(cid))
    }

    @Test fun pendingHistoryJournalKeepsUnconfirmedAttemptsSeparate(){
        val store=MemoryLocalPersistence()
        val journal=PendingHistoryJournal(store)
        val base=com.elementeracoast.app.core.remote.RemoteHistory(conversationId="c1",historyRevision="a".repeat(64))
        val first=journal.stage("c1",base)
        val second=journal.stage("c1",base.copy(updatedAt="newer"))
        val other=journal.stage("c2",base.copy(conversationId="c2"))
        val reopened=PendingHistoryJournal(store)
        assertEquals(listOf(first,second),reopened.list("c1"))
        val third=journal.stage("c1",base.copy(updatedAt="after review"))
        reopened.clear("c1",setOf(first.ticket,second.ticket))
        assertEquals(listOf(third),reopened.list("c1"))
        assertEquals(listOf(other),reopened.list("c2"))
        reopened.clear("c1",setOf(first.ticket))
        assertEquals(listOf(third),reopened.list("c1"))
        reopened.clear("c1",setOf(third.ticket))
        assertTrue(reopened.list("c1").isEmpty())
        assertEquals(listOf(other),reopened.list("c2"))
        assertTrue(runCatching{journal.stage("c2",base)}.isFailure)
    }

    @Test fun repositoryRetainsRejectedWriteAndBlocksAutomaticReplay()=kotlinx.coroutines.runBlocking{
        val store=MemoryLocalPersistence()
        val pending=MemoryLocalPersistence()
        val transport=LocalCoastTransport(store)
        val api=com.elementeracoast.app.core.network.CoastApiClient(
            com.elementeracoast.app.core.network.CoastApiConfig("https://"+LocalCoastTransport.HOST,transport),client(store))
        val cid=api.createConversation("pending write","main").id
        val cache=com.elementeracoast.app.core.remote.RemoteCacheStore(store,strictReads=true)
        val journal=PendingHistoryJournal(pending)
        val repo=com.elementeracoast.app.feature.chat.DefaultChatRepository(api,cache,localAuthority=true,pendingJournal=journal)
        val base=repo.loadHistory(cid)
        val first=com.elementeracoast.app.feature.chat.ChatSyncMapper.appendUser(base,"saved first").history
        val saved=repo.persistHistory(cid,first)
        assertTrue(journal.list(cid).isEmpty())
        val stale=com.elementeracoast.app.feature.chat.ChatSyncMapper.appendUser(base,"retain this text").history
        val failure=runCatching{repo.persistHistory(cid,stale)}.exceptionOrNull() as com.elementeracoast.app.core.network.CoastApiException
        assertEquals("history_changed",failure.type)
        val reopened=PendingHistoryJournal(pending)
        val entry=reopened.list(cid).single()
        assertEquals(stale,entry.history)
        assertEquals(saved,repo.loadHistory(cid))
        val retry=runCatching{repo.persistHistory(cid,saved)}.exceptionOrNull() as com.elementeracoast.app.core.network.CoastApiException
        assertEquals("history_recovery_pending",retry.type)
        assertEquals(listOf(entry),reopened.list(cid))
        assertEquals(saved,repo.loadHistory(cid))
    }

    @Test fun sharedHistoryContractV1RetainsBranchesAndRejectsStaleWrites(){
        val fixture=javaClass.getResourceAsStream("/history-contract-v1.json")!!.bufferedReader(Charsets.UTF_8).use{json.parseToJsonElement(it.readText()).jsonObject}
        assertEquals(1,fixture.getValue("contract_version").jsonPrimitive.int)
        val expected=fixture.getValue("expected").jsonObject
        val count=fixture.getValue("turn_count").jsonPrimitive.int
        val users=fixture.getValue("user_variants").jsonArray.map{it.jsonPrimitive.content}
        val assistants=fixture.getValue("assistant_variants").jsonArray.map{it.jsonPrimitive.content}
        val time=fixture.getValue("updated_at").jsonPrimitive.content
        val activeUser=expected.getValue("active_user").jsonPrimitive.int
        val activeAssistant=expected.getValue("active_assistant").jsonPrimitive.int
        val store=MemoryLocalPersistence();val a=client(store);val b=client(store)
        val cid=call(a,"/api/chat/conversations","POST").second.getValue("conversation").jsonObject.getValue("id").jsonPrimitive.content
        val path="/api/chat/history?conversation_id="+cid
        fun current(c:OkHttpClient)=call(c,path).second.getValue("history").jsonObject
        fun revision(h:JsonObject)=h.getValue("history_revision").jsonPrimitive.content
        val old=revision(current(a))
        val body=buildJsonObject{
            put("version",fixture.getValue("history_version"));put("updated_at",time)
            putJsonArray("turns"){
                repeat(count){i->add(buildJsonObject{
                    put("id","fixture-turn-"+i)
                    putJsonObject("user"){
                        put("active",activeUser)
                        putJsonArray("variants"){users.forEachIndexed{j,content->add(buildJsonObject{
                            put("id","fixture-u-"+i+"-"+j);put("content",content);put("created_at",time)
                        })}}
                    }
                    putJsonObject("assistant"){
                        putJsonObject("activeByUserVariant"){put("0",0);put("1",activeAssistant)}
                        putJsonObject("variantsByUserVariant"){assistants.forEachIndexed{j,content->putJsonArray(j.toString()){add(buildJsonObject{
                            put("id","fixture-a-"+i+"-"+j);put("content",content);put("created_at",time)
                        })}}}
                    }
                })}
            }
        }.toString()
        fun put(c:OkHttpClient,base:String,payload:String):Int{
            val request=Request.Builder().url("https://"+LocalCoastTransport.HOST+path).header("X-Coast-Base-Revision",base).put(payload.toRequestBody(mime)).build()
            return c.newCall(request).execute().use{it.code}
        }
        assertEquals(200,put(a,old,body))
        val saved=current(b);val fresh=revision(saved);assertNotEquals(old,fresh)
        val turns=saved.getValue("turns").jsonArray
        assertEquals(count,turns.size)
        assertEquals(expected.getValue("first_turn").jsonPrimitive.content,turns.first().jsonObject.getValue("id").jsonPrimitive.content)
        assertEquals(expected.getValue("last_turn").jsonPrimitive.content,turns.last().jsonObject.getValue("id").jsonPrimitive.content)
        var messages=0
        turns.forEachIndexed{i,element->
            val t=element.jsonObject;val u=t.getValue("user").jsonObject;val assistant=t.getValue("assistant").jsonObject
            assertEquals("fixture-turn-"+i,t.getValue("id").jsonPrimitive.content)
            assertEquals(activeUser,u.getValue("active").jsonPrimitive.int)
            val variants=u.getValue("variants").jsonArray
            assertEquals(users,variants.map{it.jsonObject.getValue("content").jsonPrimitive.content})
            val branches=assistant.getValue("variantsByUserVariant").jsonObject
            assistants.forEachIndexed{j,content->
                val variant=branches.getValue(j.toString()).jsonArray.single().jsonObject
                assertEquals("fixture-a-"+i+"-"+j,variant.getValue("id").jsonPrimitive.content)
                assertEquals(content,variant.getValue("content").jsonPrimitive.content)
            }
            messages+=variants.size+branches.values.sumOf{it.jsonArray.size}
        }
        assertEquals(expected.getValue("message_count").jsonPrimitive.int,messages)
        assertEquals(expected.getValue("stale_write_status").jsonPrimitive.int,put(b,old,"""{"turns":[]}"""))
        assertEquals(saved,current(client(store)))
    }
}
