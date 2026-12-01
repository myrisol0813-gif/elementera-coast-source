package com.elementeracoast.app.core.network

import com.elementeracoast.app.core.auth.AuthSession
import com.elementeracoast.app.core.auth.MemoryAuthStore
import com.elementeracoast.app.core.remote.RemoteChatMessage
import com.elementeracoast.app.core.remote.RemoteChatRequest
import com.elementeracoast.app.core.remote.RemoteDailyDiaryCreateRequest
import com.elementeracoast.app.core.remote.RemoteDailyMomentCreateRequest
import com.elementeracoast.app.core.remote.RemoteDailyProfilePatch
import com.elementeracoast.app.core.remote.RemoteHistory
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class CoastApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var store: MemoryAuthStore
    private lateinit var api: CoastApiClient
    private lateinit var config: CoastApiConfig

    @Before
    fun setUp() {
        server = MockWebServer(); server.start()
        store = MemoryAuthStore(AuthSession("__Host-coast_session=test-cookie", 4_000_000_000L))
        config = CoastApiConfig(server.url("/").toString().trimEnd('/'))
        api = CoastApiClient(config, CoastHttpClient(config, store).client)
    }

    @After fun tearDown() { server.shutdown() }

    @Test
    fun cloudArchiveFailureReportsStageAndCountWithoutPrivateBody() = runBlocking {
        server.enqueue(jsonResponse("""{"record_modules":["chat"],"detail_modules":{}}"""))
        val rows=(1..15).joinToString(",") { """{"id":"fixture-$it"}""" }
        server.enqueue(jsonResponse("""{"items":[$rows],"next_cursor":null}"""))
        for(i in 1..14)server.enqueue(jsonResponse("""{"conversation":{"id":"fixture-$i"},"history_json":"{}"}"""))
        server.enqueue(MockResponse().setResponseCode(503).setHeader("CF-Ray","0123456789abcdef-SJC").setBody("private-fixture-body"))
        val dir=kotlin.io.path.createTempDirectory().toFile()
        val output=java.io.File(dir,"backup.zip")
        try {
            val failure=runCatching {
                com.elementeracoast.app.core.local.ArchiveV2NativeCollector.collectCloud(api,output,"com.elementeracoast.source")
            }.exceptionOrNull()
            assertTrue(failure is com.elementeracoast.app.core.local.ArchiveV2ExportFailure)
            assertTrue(failure!!.message!!.contains("records:chat:detail"))
            assertTrue(failure.message!!.contains("已采集 14 项"))
            assertTrue(failure.message!!.contains("HTTP 503"))
            assertTrue(failure.message!!.contains("0123456789abcdef-SJC"))
            assertTrue(!failure.message!!.contains("private-fixture-body"))
            assertTrue(!output.exists())
        } finally { dir.deleteRecursively() }
    }

    @Test
    fun archiveResumeUsesCapacityThenExactManifestAndVerificationReceipts() = runBlocking {
        val manifest=com.elementeracoast.app.core.local.ArchiveV2Manifest(
            "elementera-coast-archive",2,"backend","com.elementeracoast.source","2026-01-01T00:00:00Z",
            com.elementeracoast.app.core.local.ArchiveV2Manifests.modules.map {
                com.elementeracoast.app.core.local.ArchiveV2Coverage(it,"unavailable",0)
            },emptyList(),emptyList())
        server.enqueue(jsonResponse("""{"ok":true,"within_known_limits":true}"""))
        server.enqueue(jsonResponse("""{"ok":true,"session":{"id":"resume-fixture","resumed":true}}"""))
        server.enqueue(jsonResponse("""{"ok":true,"verified_objects":0,"all_objects_verified":false}"""))
        server.enqueue(jsonResponse("""{"ok":true,"verified_objects":1,"all_objects_verified":true,"publication_pending":true}"""))
        assertTrue(api.archiveV2RestoreCapacity(manifest,"chat","fixture")["within_known_limits"].toString()=="true")
        assertTrue(api.archiveV2AcquireSession(manifest)["session"].toString().contains("resume-fixture"))
        api.archiveV2Verification("resume-fixture",manifest)
        val hash="a".repeat(64)
        assertTrue(api.archiveV2Verification("resume-fixture",manifest,listOf(hash))["publication_pending"].toString()=="true")
        val paths=listOf("/api/archive/v2/restore-capacity","/api/archive/v2/sessions/acquire","/api/archive/v2/sessions/resume-fixture/verification","/api/archive/v2/sessions/resume-fixture/verification")
        for((index,path) in paths.withIndex()){
            val request=server.takeRequest()
            assertEquals(path,request.path)
            assertEquals("POST",request.method)
            assertEquals(config.origin,request.getHeader("Origin"))
            val body=request.body.readUtf8()
            assertTrue(body.contains("\"manifest\""))
            assertEquals(index==3,body.contains("\"hashes\""))
            assertTrue(!body.contains("\"confirm\""))
        }
    }

    @Test
    fun requestBudgetsKeepStreamingSeparateFromOrdinaryRequests() {
        assertEquals(CoastRequestBudget.Ordinary, CoastRequestBudget.forPath("/api/session"))
        assertEquals(CoastRequestBudget.Ordinary, CoastRequestBudget.forPath("/api/chat/history"))
        assertEquals(CoastRequestBudget.LongOperation, CoastRequestBudget.forPath("/api/chat/image-generate"))
        assertEquals(CoastRequestBudget.LongOperation, CoastRequestBudget.forPath("/api/archive/v2/sessions"))
        assertEquals(CoastRequestBudget.LongOperation, CoastRequestBudget.forPath("/api/memory/soil/organize"))
        assertEquals(CoastRequestBudget.Streaming, CoastRequestBudget.forPath("/api/chat/reply-sequence", true))
        assertTrue(CoastRequestBudget.Ordinary.idleSeconds > 0)
        assertTrue(CoastRequestBudget.LongOperation.totalSeconds > CoastRequestBudget.Ordinary.totalSeconds)
        assertEquals(0L, CoastRequestBudget.Streaming.totalSeconds)
    }

    @Test
    fun cancellingOrdinaryRequestCancelsUnderlyingCall() = runBlocking {
        val cancelled = java.util.concurrent.CountDownLatch(1)
        val listener = object : okhttp3.EventListener() {
            override fun canceled(call: okhttp3.Call) { cancelled.countDown() }
        }
        val transport = CoastHttpClient(config, store).client.newBuilder().eventListener(listener).build()
        val cancellableApi = CoastApiClient(config, transport)
        server.enqueue(MockResponse().setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.NO_RESPONSE))
        val job = async(kotlinx.coroutines.Dispatchers.IO) { cancellableApi.getSession() }
        val received = server.takeRequest(5, java.util.concurrent.TimeUnit.SECONDS)
        assertEquals("/api/session", received?.path)
        job.cancel()
        job.join()
        assertTrue(cancelled.await(5, java.util.concurrent.TimeUnit.SECONDS))
        assertTrue(job.isCancelled)
    }

    @Test
    fun authenticatedWritesInjectCookieAndOriginWithoutLoggingSecrets() = runBlocking {
        server.enqueue(jsonResponse("""{"ok":true,"conversation":{"id":"c1","title":"新聊天","room_type":"main"}}"""))
        api.createConversation("新聊天", "main")
        val request = server.takeRequest()
        assertEquals("__Host-coast_session=test-cookie", request.getHeader("Cookie"))
        assertEquals(config.origin, request.getHeader("Origin"))
        assertEquals("native-android", request.getHeader("X-Coast-Client"))
        assertEquals("POST", request.method)
        assertEquals("/api/chat/conversations", request.path)
    }

    @Test
    fun onlineDreamUsesAuthenticatedDeviceEndpointWithoutProviderCredentials() = runBlocking {
        server.enqueue(jsonResponse("""{"ok":true,"claim":{"claimId":"claim-1"}}"""))
        val body=kotlinx.serialization.json.Json.parseToJsonElement("""{"conversation_id":"c1","action":"claim","modelId":"chatgpt-plan:gpt-6.2-sol","revision":"rev","deviceKey":"test-device-key"}""") as kotlinx.serialization.json.JsonObject
        val response=api.dreamDeviceAction(body)
        assertEquals("true",response["ok"].toString())
        val req=server.takeRequest()
        assertEquals("/api/chat/dream-tide/device",req.path)
        assertEquals("POST",req.method)
        assertEquals(config.origin,req.getHeader("Origin"))
        assertEquals("native-android",req.getHeader("X-Coast-Client"))
        assertEquals("__Host-coast_session=test-cookie",req.getHeader("Cookie"))
        assertEquals(null,req.getHeader("Authorization"))
        val wire=req.body.readUtf8()
        assertTrue(wire.contains("test-device-key"))
        assertTrue(!wire.contains("accessToken")&&!wire.contains("refreshToken"))
        val request=com.elementeracoast.app.core.remote.DreamSettingsRequest("c1",action="arm",deviceKey="test-device-key")
        assertTrue(!request.toString().contains("test-device-key"))
    }

    @Test
    fun profileConversationAndHistoryDecodeCurrentBackendShape() = runBlocking {
        server.enqueue(jsonResponse("""{"ok":true,"profile":{"assistant_avatar_dataurl":"data:image/png;base64,AA==","current_chat_model":"openai/gpt-5.6","current_image_model":"","model_box":{"chat":["openai/gpt-5.6"],"free":[],"image":[]}}}"""))
        server.enqueue(jsonResponse("""{"ok":true,"conversations":[{"id":"c1","title":"PWA 窗口","room_type":"radio","updated_at":"2026-09-02T10:00:00Z"}]}"""))
        server.enqueue(jsonResponse("""{"ok":true,"source":"d1-json-v4","history":{"version":4,"conversation_id":"c1","updated_at":"2026-09-02T10:00:00Z","turns":[{"id":"t1","user":{"active":0,"variants":[{"id":"u1","content":"hello","created_at":"2026-09-02T10:00:00Z"}]},"assistant":{"activeByUserVariant":{"0":0},"variantsByUserVariant":{"0":[{"id":"a1","content":"hi","created_at":"2026-09-02T10:00:01Z","model_id":"openai/gpt-5.6"}]}}}]}}"""))
        val profile = api.getProfile(); val conversations = api.listConversations(); val history = api.getHistory("c1")
        assertEquals("openai/gpt-5.6", profile.currentChatModel)
        assertEquals(listOf("openai/gpt-5.6"), profile.modelBox.chat)
        assertEquals("PWA 窗口", conversations.single().title)
        assertEquals("radio", conversations.single().roomType)
        assertEquals("hello", history.turns.single().user.variants.single().content)
        assertEquals("hi", history.turns.single().assistant.variantsByUserVariant.getValue("0").single().content)
    }

    @Test
    fun historyPutUsesSharedV4EndpointAndOrigin() = runBlocking {
        server.enqueue(jsonResponse("""{"ok":true,"source":"d1-json-v4","history":{"version":4,"conversation_id":"c1","updated_at":"","turns":[]}}"""))
        api.putHistory("c1", RemoteHistory(version = 4, conversationId = "c1"))
        val request = server.takeRequest()
        assertTrue(request.path!!.startsWith("/api/chat/history?conversation_id=c1"))
        assertEquals("PUT", request.method)
        assertEquals(config.origin, request.getHeader("Origin"))
        assertTrue(request.body.readUtf8().contains("\"version\":4"))
    }

    @Test
    fun attachmentUploadUsesCanonicalMultipartEndpointWithOrigin() = runBlocking {
        server.enqueue(jsonResponse("""{"ok":true,"attachment":{"id":"att-1","type":"image","name":"coast.png","mime":"image/png","size":4,"storage_key":"chat-attachment:att-1","created_at":"2026-09-15T12:00:00Z"}}"""))

        val attachment = api.uploadChatAttachment("c1", "coast.png", "image/png", byteArrayOf(1, 2, 3, 4))
        val request = server.takeRequest()

        assertEquals("att-1", attachment.id)
        assertEquals("POST", request.method)
        assertEquals("/api/chat/attachments", request.path)
        assertEquals(config.origin, request.getHeader("Origin"))
        assertTrue(request.getHeader("Content-Type")!!.startsWith("multipart/form-data;"))
        val body = request.body.readUtf8()
        assertTrue(body.contains("name=\"conversation_id\""))
        assertTrue(body.contains("c1"))
        assertTrue(body.contains("filename=\"coast.png\""))
    }

    @Test
    fun dailyCrudUsesCanonicalEndpointsAndPreservesTagsAndProfilePatch() = runBlocking {
        server.enqueue(jsonResponse("""{"ok":true,"moment":{"id":"m1","date":"2026-09-02","author":"owner","text":"回海","liked":false,"comments":[]}}"""))
        server.enqueue(jsonResponse("""{"ok":true,"diary":{"id":"d1","date":"2026-09-02","author":"owner","weather":"有风","mood":"开心","tags":["回海","金色"],"text":"今天。"}}"""))
        server.enqueue(jsonResponse("""{"ok":true,"profile":{"owner_avatar_dataurl":"","model_partner_avatar_dataurl":"data:image/webp;base64,TVlSSQ==","moment_cover_dataurl":""}}"""))

        api.createDailyMoment(RemoteDailyMomentCreateRequest("2026-09-02", "回海"))
        api.createDailyDiary(RemoteDailyDiaryCreateRequest("2026-09-02", "有风", "开心", listOf("回海", "金色"), "今天。"))
        api.putDailyProfile(RemoteDailyProfilePatch(modelPartnerAvatarDataUrl = "data:image/webp;base64,TVlSSQ=="))

        val momentRequest = server.takeRequest()
        assertEquals("/api/daily/moments", momentRequest.path)
        assertEquals("POST", momentRequest.method)
        assertEquals(config.origin, momentRequest.getHeader("Origin"))
        assertTrue(momentRequest.body.readUtf8().contains("\"text\":\"回海\""))

        val diaryRequest = server.takeRequest()
        assertEquals("/api/daily/diaries", diaryRequest.path)
        val diaryBody = diaryRequest.body.readUtf8()
        assertTrue(diaryBody.contains("\"tags\":[\"回海\",\"金色\"]"))
        assertTrue(diaryBody.contains("\"conflict_mode\":\"append\""))

        val profileRequest = server.takeRequest()
        assertEquals("PUT", profileRequest.method)
        assertEquals("/api/daily/profile", profileRequest.path)
        val profileBody = profileRequest.body.readUtf8()
        assertTrue(profileBody.contains("\"model_partner_avatar_dataurl\":\"data:image/webp;base64,TVlSSQ==\""))
        assertTrue(!profileBody.contains("owner_avatar_dataurl"))
    }

    @Test
    fun dailyModelPartnerCommentReadsResultSseWithoutInventingDoneEvent() = runBlocking {
        server.enqueue(
            MockResponse().setResponseCode(200).setHeader("Content-Type", "text/event-stream").setBody(
                "event: ready\ndata: {\"build\":\"daily-comment-33\"}\n\n" +
                    "event: result\ndata: {\"ok\":true,\"model\":\"openai/gpt-5.6\",\"moment\":{\"id\":\"m1\",\"date\":\"2026-09-02\",\"author\":\"owner\",\"text\":\"回海\",\"comments\":[{\"id\":\"c1\",\"author\":\"api\",\"text\":\"我看见了。\"}]}}\n\n"
            )
        )
        val result = api.requestDailyModelPartnerComment("m1")
        assertEquals("openai/gpt-5.6", result.model)
        assertEquals("我看见了。", result.moment.comments.single().text)
        val recorded = server.takeRequest()
        assertEquals("/api/daily/moments/m1/model-partner-comment", recorded.path)
        assertEquals("text/event-stream", recorded.getHeader("Accept"))
        assertTrue(recorded.body.readUtf8().contains("\"mode\":\"instant\""))
    }

    @Test
    fun chatSseDecodesDeltaDoneFurnitureAndSendsExplicitStreamContract() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type", "text/event-stream").setBody("event: meta\ndata: {\"model\":\"openai/gpt-5.6\"}\n\nevent: delta\ndata: {\"content\":\"海\"}\n\nevent: delta\ndata: {\"content\":\"岸\"}\n\nevent: furniture_runs\ndata: []\n\nevent: done\ndata: {\"finish_reason\":\"stop\"}\n\n"))
        val events = api.streamChat(chatRequest()).toList()
        assertTrue(events[0] is ApiStreamEvent.Meta)
        assertEquals(listOf("海", "岸"), events.filterIsInstance<ApiStreamEvent.Delta>().map { it.text })
        assertTrue(events.any { it is ApiStreamEvent.FurnitureRuns })
        assertEquals("stop", events.filterIsInstance<ApiStreamEvent.Done>().single().finishReason)
        val recorded = server.takeRequest()
        assertEquals("text/event-stream", recorded.getHeader("Accept"))
        assertEquals(config.origin, recorded.getHeader("Origin"))
        assertTrue(recorded.body.readUtf8().contains("\"stream\":true"))
    }

    @Test
    fun chatSseBackpressurePreservesDoneFurnitureAndDeskAfterManyDeltas() = runBlocking {
        val deltas = (0 until 160).joinToString(separator = "") { index -> "event: delta\ndata: {\"content\":\"$index,\"}\n\n" }
        server.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type", "text/event-stream").setBody("event: meta\ndata: {\"model\":\"openai/gpt-5.6\"}\n\n" + deltas + "event: done\ndata: {\"finish_reason\":\"stop\"}\n\nevent: furniture_runs\ndata: [{\"id\":\"run-1\",\"label\":\"记忆搜索\"}]\n\nevent: desk_slip\ndata: {\"summary\":\"本轮递给模型\",\"comfort\":\"已保持在舒服区间\"}\n\n"))
        val events = api.streamChat(chatRequest()).onEach { delay(2) }.toList()
        val receivedDeltas = events.filterIsInstance<ApiStreamEvent.Delta>()
        assertEquals(160, receivedDeltas.size)
        assertEquals("159,", receivedDeltas.last().text)
        assertEquals("stop", events.filterIsInstance<ApiStreamEvent.Done>().single().finishReason)
        assertEquals(1, events.filterIsInstance<ApiStreamEvent.FurnitureRuns>().size)
        assertEquals(1, events.filterIsInstance<ApiStreamEvent.DeskSlip>().size)
    }

    @Test
    fun structuredBackendErrorKeepsTypeStatusAndMessage() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(503).setHeader("Content-Type", "application/json").setBody("""{"ok":false,"error":{"type":"chat_db_not_configured","message":"主聊天 D1 存储未配置。"}}"""))
        val error = runCatching { api.listConversations() }.exceptionOrNull() as CoastApiException
        assertEquals(CoastApiErrorKind.Server, error.kind)
        assertEquals("chat_db_not_configured", error.type)
        assertEquals(503, error.status)
        assertEquals("主聊天 D1 存储未配置。", error.message)
    }

    private fun chatRequest() = RemoteChatRequest(
        conversationId = "c1", sourceTurnId = "t1", model = "openai/gpt-5.6",
        messages = listOf(RemoteChatMessage("user", "hello")), localDate = "2026-09-02", localDateTime = "2026-09-02 20:00"
    )

    private fun jsonResponse(body: String): MockResponse = MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json").setBody(body)
    @Test
    fun replyRunUsesSeparateEndpointAndValidatesCanonicalMessages() = runBlocking {
        val request=RemoteReplyRunRequest("c1","t1","u1","seq","openai/gpt-4.1-nano",RemoteReplyRunBudget(2,0,48000),"2026-11-26","2026-11-26 12:00",kotlinx.serialization.json.JsonObject(emptyMap()))
        fun message(id:String,index:Int,text:String)="""{"id":"$id","content":"$text","reply_sequence":{"id":"seq","index":$index},"finish_reason":"stop"}"""
        fun history(index:Int):String{
            val items=(0..index).joinToString(","){message("a$it",it,"text $it")}
            return """{"conversation_id":"c1","turns":[{"id":"t1","user":{"variants":[{"id":"u1","content":"hello"}]},"assistant":{"activeByUserVariant":{"0":$index},"variantsByUserVariant":{"0":[$items]}}}]}"""
        }
        fun event(name:String,body:String)="event: $name\ndata: $body\n\n"
        val stream=buildString{
            append(event("reply_group_start","""{"sequence_id":"seq","max_messages":2}"""))
            for(i in 0..1){
                append(event("reply_begin","""{"message_id":"a$i","index":$i}"""))
                append(event("reply_delta","""{"message_id":"a$i","content":"text $i"}"""))
                append(event("reply_committed","""{"message_id":"a$i","index":$i,"history":${history(i)}}"""))
            }
            append(event("reply_group_end","""{"status":"completed","saved":2}"""))
        }
        server.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type","text/event-stream").setBody(stream))
        val events=api.streamReplyRun(request).toList()
        assertEquals(listOf("a0","a1"),events.filterIsInstance<ReplyRunEvent.Committed>().map{it.variant.id})
        assertEquals(ReplyRunEvent.End("completed",2,null),events.last())
        val sent=server.takeRequest()
        assertEquals("/api/chat/reply-sequence",sent.path)
        assertEquals(config.origin,sent.getHeader("Origin"))
        assertTrue(sent.body.readUtf8().contains("\"toolBudget\":0"))
        server.enqueue(MockResponse().setResponseCode(200).setBody(event("reply_group_start","""{"sequence_id":"seq","max_messages":2}""")+event("reply_begin","""{"message_id":"a0","index":0}""")+event("reply_delta","""{"message_id":"wrong","content":"not ours"}""")))
        val failure=runCatching{api.streamReplyRun(request).toList()}.exceptionOrNull()
        assertEquals("invalid_reply_sequence_event",(failure as? CoastApiException)?.type)
        server.enqueue(MockResponse().setResponseCode(200).setBody(event("reply_group_start","""{"sequence_id":"seq","max_messages":2}""")))
        assertEquals("reply_group_incomplete",(runCatching{api.streamReplyRun(request).toList()}.exceptionOrNull() as? CoastApiException)?.type)
    }

    @Test fun replyRunPreservesMediaOnlyAndInterruptedOriginals()=runBlocking{
        val request=RemoteReplyRunRequest("c1","t1","u1","seq","openai/gpt-4.1-nano",RemoteReplyRunBudget(2,2,48000),"2026-11-26","2026-11-26 12:00",kotlinx.serialization.json.JsonObject(emptyMap()),imageToolEnabled=true,imageModelId="fixture/image")
        fun media(id:String,index:Int,reason:String,original:Boolean=true):String{
            val attachment=if(original)""","attachments":[{"id":"att-$id","type":"image","sticker_delivery":{"message_id":"$id","sticker_id":"s1"}}]"""else ""
            return """{"id":"$id","content":"","reply_sequence":{"id":"seq","index":$index},"finish_reason":"$reason"$attachment}"""
        }
        fun history(items:String,index:Int)="""{"conversation_id":"c1","turns":[{"id":"t1","user":{"variants":[{"id":"u1","content":"hello"}]},"assistant":{"activeByUserVariant":{"0":$index},"variantsByUserVariant":{"0":[$items]}}}]}"""
        fun event(name:String,body:String)="event: $name\ndata: $body\n\n"
        val prefix=event("reply_group_start","""{"sequence_id":"seq","max_messages":2}""")+event("reply_begin","""{"message_id":"a0","index":0}""")
        val first=media("a0",0,"stop")
        val second=media("a1",1,"sticker_saved_interrupted")
        val stream=prefix+event("reply_committed","""{"message_id":"a0","index":0,"history":${history(first,0)}}""")+
            event("reply_begin","""{"message_id":"a1","index":1}""")+event("reply_group_end","""{"status":"cancelled","saved":1,"history":${history("$first,$second",1)}}""")
        server.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type","text/event-stream").setBody(stream))
        val events=api.streamReplyRun(request).toList()
        assertEquals("att-a0",events.filterIsInstance<ReplyRunEvent.Committed>().single().variant.attachments.single().id)
        val end=events.last() as ReplyRunEvent.End
        assertEquals(1,end.saved)
        assertEquals("att-a1",end.history!!.turns.single().assistant.variantsByUserVariant.getValue("0").last().attachments.single().id)
        assertTrue(server.takeRequest().body.readUtf8().contains("\"image_model_id\":\"fixture/image\""))
        server.enqueue(MockResponse().setResponseCode(200).setBody(prefix+event("reply_committed","""{"message_id":"a0","index":0,"history":${history(media("a0",0,"stop",false),0)}}""")))
        assertEquals("invalid_reply_sequence_event",(runCatching{api.streamReplyRun(request).toList()}.exceptionOrNull() as? CoastApiException)?.type)
    }


    @Test fun historyWritesSendOriginalRevisionNotLocalTimestamp()=runBlocking{
        val base="a".repeat(64);val next="b".repeat(64)
        server.enqueue(jsonResponse("""{"ok":true,"history":{"history_revision":"$base","turns":[]}}"""))
        server.enqueue(jsonResponse("""{"ok":true,"history":{"history_revision":"$next","turns":[]}}"""))
        val history=api.getHistory("c1")
        assertEquals(base,history.historyRevision)
        assertEquals(next,api.putHistory("c1",history.copy(updatedAt="edited-local-clock")).historyRevision)
        server.takeRequest()
        val request=server.takeRequest()
        assertEquals(base,request.getHeader("X-Coast-Base-Revision"))
        assertTrue(!request.body.readUtf8().contains(base))
    }
}
