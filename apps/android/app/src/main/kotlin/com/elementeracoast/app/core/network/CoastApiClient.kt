package com.elementeracoast.app.core.network

import com.elementeracoast.app.core.auth.AndroidKeystoreAuthStore
import com.elementeracoast.app.core.auth.AuthSession
import com.elementeracoast.app.core.remote.RemoteAttachment
import com.elementeracoast.app.core.remote.RemoteAttachmentResponse
import com.elementeracoast.app.core.remote.RemoteNativeChatContext
import com.elementeracoast.app.core.remote.RemoteNativeToolResult
import com.elementeracoast.app.core.remote.RemotePlanSoilPrepareResponse
import com.elementeracoast.app.core.remote.RemoteChatRequest
import com.elementeracoast.app.core.remote.RemoteConversation
import com.elementeracoast.app.core.remote.RemoteConversationListResponse
import com.elementeracoast.app.core.remote.RemoteConversationResponse
import com.elementeracoast.app.core.remote.RemoteDailyCommentRequest
import com.elementeracoast.app.core.remote.RemoteDailyDiary
import com.elementeracoast.app.core.remote.RemoteDailyDiaryCreateRequest
import com.elementeracoast.app.core.remote.RemoteDailyDiaryListResponse
import com.elementeracoast.app.core.remote.RemoteDailyDiaryPatchRequest
import com.elementeracoast.app.core.remote.RemoteDailyDiaryResponse
import com.elementeracoast.app.core.remote.RemoteDailyMoment
import com.elementeracoast.app.core.remote.RemoteDailyMomentCreateRequest
import com.elementeracoast.app.core.remote.RemoteDailyMomentListResponse
import com.elementeracoast.app.core.remote.RemoteDailyMomentPatchRequest
import com.elementeracoast.app.core.remote.RemoteDailyMomentResponse
import com.elementeracoast.app.core.remote.RemoteDailyModelPartnerCommentRequest
import com.elementeracoast.app.core.remote.RemoteDailyModelPartnerCommentResult
import com.elementeracoast.app.core.remote.RemoteDailyProfile
import com.elementeracoast.app.core.remote.RemoteDailyProfilePatch
import com.elementeracoast.app.core.remote.RemoteDailyProfileResponse
import com.elementeracoast.app.core.remote.RemoteDailyProfileUpdateRequest
import com.elementeracoast.app.core.remote.RemoteHistory
import com.elementeracoast.app.core.remote.RemoteHistoryResponse
import com.elementeracoast.app.core.remote.RemoteModelCatalogResponse
import com.elementeracoast.app.core.remote.RemoteProfile
import com.elementeracoast.app.core.remote.RemoteProfileResponse
import com.elementeracoast.app.core.remote.RemoteSessionResponse
import com.elementeracoast.app.core.remote.RemoteSoilOrganizeRequest
import com.elementeracoast.app.core.remote.RemoteSoilOrganizeResponse
import com.elementeracoast.app.core.remote.RemoteThoughtSoil
import com.elementeracoast.app.core.remote.RemoteThoughtSoilResponse
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.single
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.TimeUnit
import java.io.InterruptedIOException
import okhttp3.Call
import okhttp3.Callback
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.FormBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

sealed interface ApiStreamEvent {
    data class Meta(val data: JsonElement) : ApiStreamEvent
    data class Delta(val text: String) : ApiStreamEvent
    data class Tool(val data: JsonElement) : ApiStreamEvent
    data class FurnitureRuns(val data: JsonElement) : ApiStreamEvent
    data class DeskSlip(val data: JsonElement) : ApiStreamEvent
    data class Usage(val data: JsonElement) : ApiStreamEvent
    data class Error(val error: CoastApiException) : ApiStreamEvent
    data class Done(val finishReason: String) : ApiStreamEvent
}

class CoastApiClient(
    private val config: CoastApiConfig,
    private val client: OkHttpClient,
    private val json: Json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        encodeDefaults = false
    }
) {
    private val historyJson = Json(json) { encodeDefaults = true }
    private val budgetClients by lazy {
        CoastRequestBudget.entries.associateWith { budget ->
            client.newBuilder().readTimeout(budget.idleSeconds, TimeUnit.SECONDS)
                .callTimeout(budget.totalSeconds, TimeUnit.SECONDS).build()
        }
    }

    private fun budgetedCall(request: Request, streaming: Boolean = false): Call =
        if (config.localTransport != null) client.newCall(request)
        else budgetClients.getValue(CoastRequestBudget.forPath(request.url.encodedPath, streaming)).newCall(request)

    suspend fun login(password: String): AuthSession {
        val request = Request.Builder().url(config.url("/login")).post(FormBody.Builder().add("password", password).build()).build()
        val cookie = execute(request) { response ->
            if (response.code == 401) throw CoastApiException(CoastApiErrorKind.Unauthorized, "invalid_password", "访问密码不正确。", 401)
            if (response.code !in 300..399) throw responseError(response)
            val raw = response.headers.values("Set-Cookie").firstOrNull { it.startsWith("${AndroidKeystoreAuthStore.COOKIE_NAME}=") }
                ?: throw CoastApiException(CoastApiErrorKind.Decode, "missing_session_cookie", "后端没有返回登录凭据。")
            raw.substringBefore(';').trim()
        }
        val provisional = AuthSession(cookie, 0L)
        val verified = getSession(provisional)
        if (!verified.authenticated || (!verified.persistsUntilLogout && verified.expiresAt <= 0L)) {
            throw CoastApiException(CoastApiErrorKind.Unauthorized, "invalid_session", "登录凭据未通过验证。", 401)
        }
        return AuthSession(cookie, if (verified.persistsUntilLogout) 0L else verified.expiresAt)
    }

    suspend fun getSession(overrideSession: AuthSession? = null): RemoteSessionResponse {
        val builder = Request.Builder().url(config.url("/api/session")).get()
        overrideSession?.cookieHeader?.let { builder.header("Cookie", it) }
        return jsonRequest(builder.build(), RemoteSessionResponse.serializer())
    }

    suspend fun logout(session: AuthSession?) {
        if (session == null || config.localTransport != null) return
        val request = Request.Builder().url(config.url("/logout")).get()
            .header("Cookie", session.cookieHeader).build()
        execute(request) { response ->
            if (response.code !in 300..399) throw responseError(response)
            val cleared = response.headers.values("Set-Cookie").any { value ->
                value.substringBefore(';').trim() == "${AndroidKeystoreAuthStore.COOKIE_NAME}=" &&
                    value.split(';').any { it.trim().equals("Max-Age=0", ignoreCase = true) }
            }
            if (response.header("Location") != "/login" || !cleared)
                throw CoastApiException(CoastApiErrorKind.Decode, "logout_unconfirmed", "服务器尚未确认退出，请重试。", response.code)
        }
    }


    // V2 cloud staging is explicit: local mode cannot fall through to the network.
    private fun archiveV2Request(path: String): Request.Builder {
        require(config.localTransport == null) { "本机模式不访问云端归档暂存。" }
        return Request.Builder().url(config.url("/api/archive/v2"+path))
    }

    suspend fun archiveV2RecordPage(module: String,cursor: String="",limit: Int=20): JsonObject =
        jsonRequestElement(archiveV2Request("/records/"+encodePath(module)+"?cursor="+encodeQuery(cursor)+"&limit="+limit).get().build()).jsonObject
    suspend fun archiveV2DetailPage(kind: String,cursor: String="",limit: Int=20): JsonObject =
        jsonRequestElement(archiveV2Request("/details/"+encodePath(kind)+"?cursor="+encodeQuery(cursor)+"&limit="+limit).get().build()).jsonObject
    suspend fun archiveV2Chat(id: String): JsonObject =
        jsonRequestElement(archiveV2Request("/records/chat/"+encodePath(id)).get().build()).jsonObject
    suspend fun archiveV2Voice(id: String): JsonObject =
        jsonRequestElement(archiveV2Request("/voice/"+encodePath(id)).get().build()).jsonObject
    suspend fun archiveV2LibraryCover(id: String): JsonObject =
        jsonRequestElement(archiveV2Request("/library-cover/"+encodePath(id)).get().build()).jsonObject
    suspend fun archiveV2Preflight(id: String,manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest): JsonObject {
        com.elementeracoast.app.core.local.ArchiveV2Manifests.validate(manifest)
        return jsonRequestElement(archiveV2Request("/sessions/"+encodePath(id)+"/preflight")
            .post(jsonBody(json.encodeToString(manifest))).build()).jsonObject
    }

    suspend fun archiveV2RestoreCapacity(manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest,kind:String,id:String):JsonObject {
        val payload=buildJsonObject { put("manifest",json.encodeToJsonElement(manifest));put("kind",kind);put("id",id) }
        return jsonRequestElement(archiveV2Request("/restore-capacity").post(jsonBody(payload.toString())).build()).jsonObject
    }
    suspend fun archiveV2AcquireSession(manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest):JsonObject {
        val payload=buildJsonObject { put("manifest",json.encodeToJsonElement(manifest)) }
        return jsonRequestElement(archiveV2Request("/sessions/acquire").post(jsonBody(payload.toString())).build()).jsonObject
    }
    suspend fun archiveV2Verification(id:String,manifest:com.elementeracoast.app.core.local.ArchiveV2Manifest,hashes:List<String>?=null):JsonObject {
        val payload=buildJsonObject {
            put("manifest",json.encodeToJsonElement(manifest))
            hashes?.let { put("hashes",kotlinx.serialization.json.JsonArray(it.map { h->kotlinx.serialization.json.JsonPrimitive(h) })) }
        }
        return jsonRequestElement(archiveV2Request("/sessions/"+encodePath(id)+"/verification").post(jsonBody(payload.toString())).build()).jsonObject
    }

    suspend fun archiveV2Capabilities(): JsonObject = jsonRequestElement(archiveV2Request("").get().build()).jsonObject
    suspend fun archiveV2CreateSession(): JsonObject = jsonRequestElement(archiveV2Request("/sessions").post(jsonBody("{}")).build()).jsonObject
    suspend fun archiveV2Sessions(): JsonObject = jsonRequestElement(archiveV2Request("/sessions").get().build()).jsonObject
    suspend fun archiveV2CancelSession(id: String): JsonObject =
        jsonRequestElement(archiveV2Request("/sessions/"+encodePath(id)).delete().build()).jsonObject
    private fun archiveV2ObjectPath(id: String, hash: String? = null): String =
        "/sessions/"+encodePath(id)+"/objects"+(hash?.let { "/"+encodePath(it) } ?: "")
    suspend fun archiveV2RegisterObject(id: String, descriptor: com.elementeracoast.app.core.local.ArchiveV2Object): JsonObject {
        com.elementeracoast.app.core.local.ArchiveV2Chunks.validate(descriptor)
        return jsonRequestElement(archiveV2Request(archiveV2ObjectPath(id)).post(jsonBody(json.encodeToString(descriptor))).build()).jsonObject
    }
    suspend fun archiveV2ObjectStatus(id: String, hash: String): JsonObject =
        jsonRequestElement(archiveV2Request(archiveV2ObjectPath(id,hash)).get().build()).jsonObject
    suspend fun archiveV2PutChunk(id: String,hash: String,index: Int,bytes: ByteArray): JsonObject {
        require(index>=0 && bytes.size<=com.elementeracoast.app.core.local.ArchiveV2Chunks.CHUNK_BYTES)
        return jsonRequestElement(archiveV2Request(archiveV2ObjectPath(id,hash)+"/chunks/"+index)
            .put(bytes.toRequestBody("application/octet-stream".toMediaType())).build()).jsonObject
    }
    suspend fun archiveV2AttachmentPage(cursor: String="",limit: Int=50): JsonObject =
        jsonRequestElement(archiveV2Request("/inventory/attachments?cursor="+encodeQuery(cursor)+"&limit="+limit).get().build()).jsonObject
    suspend fun archiveV2DogtalkPage(kind: String="snapshots",cursor: String="",limit: Int=50): JsonObject =
        jsonRequestElement(archiveV2Request("/inventory/dogtalk?kind="+encodeQuery(kind)+"&cursor="+encodeQuery(cursor)+"&limit="+limit).get().build()).jsonObject
    private fun archiveV2AttachmentPath(conversation: String,id: String): String =
        "/attachments/"+encodePath(conversation)+"/"+encodePath(id)
    suspend fun archiveV2Attachment(conversation: String,id: String): JsonObject =
        jsonRequestElement(archiveV2Request(archiveV2AttachmentPath(conversation,id)).get().build()).jsonObject
    suspend fun archiveV2AttachmentChunk(conversation: String,id: String,descriptor: com.elementeracoast.app.core.local.ArchiveV2Object,index: Int): ByteArray =
        archiveV2ReadChunk(archiveV2AttachmentPath(conversation,id),descriptor,index)
    suspend fun archiveV2VoiceChunk(id: String,descriptor: com.elementeracoast.app.core.local.ArchiveV2Object,index: Int): ByteArray =
        archiveV2ReadChunk("/voice/"+encodePath(id),descriptor,index)
    suspend fun archiveV2LibraryCoverChunk(id: String,descriptor: com.elementeracoast.app.core.local.ArchiveV2Object,index: Int): ByteArray =
        archiveV2ReadChunk("/library-cover/"+encodePath(id),descriptor,index)
    suspend fun archiveV2ValidateManifest(manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest): JsonObject =
        jsonRequestElement(archiveV2Request("/manifest/validate").post(jsonBody(json.encodeToString(manifest))).build()).jsonObject
    suspend fun archiveV2RestoreRecord(id: String,manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest,module: String,recordId: String,confirm: Boolean): JsonObject {
        val payload=buildJsonObject { put("manifest",json.encodeToJsonElement(manifest));put("confirm",confirm) }
        return jsonRequestElement(archiveV2Request("/sessions/"+encodePath(id)+"/record-restore/"+encodePath(module)+"/"+encodePath(recordId)).post(jsonBody(payload.toString())).build()).jsonObject
    }
    suspend fun archiveV2RestoreBook(id: String,manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest,bookId: String,confirm: Boolean): JsonObject {
        val payload=buildJsonObject { put("manifest",json.encodeToJsonElement(manifest));put("confirm",confirm) }
        return jsonRequestElement(archiveV2Request("/sessions/"+encodePath(id)+"/book-restore/"+encodePath(bookId)).post(jsonBody(payload.toString())).build()).jsonObject
    }
    suspend fun archiveV2RestoreChat(id: String,manifest: com.elementeracoast.app.core.local.ArchiveV2Manifest,conversationId: String,confirm: Boolean): JsonObject {
        val payload=buildJsonObject {
            put("manifest",json.encodeToJsonElement(manifest));put("confirm",confirm)
        }
        return jsonRequestElement(archiveV2Request("/sessions/"+encodePath(id)+"/chat-restore/"+encodePath(conversationId)).post(jsonBody(payload.toString())).build()).jsonObject
    }
    private suspend fun archiveV2ReadChunk(path: String,descriptor: com.elementeracoast.app.core.local.ArchiveV2Object,index: Int): ByteArray {
        val protocol=com.elementeracoast.app.core.local.ArchiveV2Chunks
        protocol.validate(descriptor)
        require(index in descriptor.chunks.indices)
        val expected=minOf(protocol.CHUNK_BYTES.toLong(),descriptor.size-index.toLong()*protocol.CHUNK_BYTES).toInt()
        val request=archiveV2Request(path+"/chunks/"+index+"?object_sha256="+descriptor.objectSha256).get().build()
        return execute(request) { response ->
            if(!response.isSuccessful)throw responseError(response)
            val input=response.body?.byteStream() ?: error("原件分块缺失。")
            val bytes=ByteArray(expected);var offset=0
            while(offset<bytes.size){val n=input.read(bytes,offset,bytes.size-offset);require(n>0){"原件分块不完整。"};offset+=n}
            require(input.read()==-1 && protocol.digest(bytes)==descriptor.chunks[index]){"原件分块校验失败。"}
            bytes
        }
    }

    suspend fun transferExport(): JsonObject = jsonRequestElement(Request.Builder().url(config.url("/api/transfer/v1")).get().build())
        .jsonObject.getValue("bundle").jsonObject

    suspend fun transferPreview(bundle: JsonObject, modules: Set<String>): JsonObject = transferWrite(bundle, modules, false)
    suspend fun transferImport(bundle: JsonObject, modules: Set<String>): JsonObject = transferWrite(bundle, modules, true)

    private suspend fun transferWrite(bundle: JsonObject, modules: Set<String>, commit: Boolean): JsonObject {
        val value = buildJsonObject {
            put("bundle", bundle)
            put("modules", kotlinx.serialization.json.JsonArray(modules.sorted().map { kotlinx.serialization.json.JsonPrimitive(it) }))
            if (commit) put("confirm", true)
        }
        val suffix = if (commit) "import" else "preview"
        return jsonRequestElement(Request.Builder().url(config.url("/api/transfer/v1/$suffix"))
            .post(jsonBody(value.toString())).build()).jsonObject.getValue(if (commit) "result" else "preview").jsonObject
    }

    suspend fun getFullArchive(): JsonElement {
        val envelope = jsonRequestElement(
            Request.Builder().url(config.url("/api/export/full-archive")).get().build()
        )
        return envelope.runCatching { jsonObject["archive"] }.getOrNull()
            ?: throw CoastApiException(CoastApiErrorKind.Decode, "archive_missing", "完整前端包没有返回 archive 正文。")
    }

    suspend fun getGlobalSnapshot(): JsonElement {
        val envelope = jsonRequestElement(
            Request.Builder().url(config.url("/api/export/v1-snapshot")).get().build()
        )
        return envelope.runCatching { jsonObject["snapshot"] }.getOrNull()
            ?: throw CoastApiException(
                CoastApiErrorKind.Decode,
                "snapshot_missing",
                "全局快照没有返回 snapshot 正文。"
            )
    }

    suspend fun generateChatImage(conversationId:String,turnId:String,userId:String,messageId:String,prompt:String):RemoteHistory {
        val payload=buildJsonObject{put("conversation_id",conversationId);put("turn_id",turnId);put("user_variant_id",userId);put("message_id",messageId);put("prompt",prompt)}
        val request=Request.Builder().url(config.url("/api/chat/image-generate")).post(jsonBody(payload.toString())).build()
        return jsonRequest(request,RemoteHistoryResponse.serializer()).history
    }

    suspend fun getProfile(): RemoteProfile = jsonRequest(Request.Builder().url(config.url("/api/chat/profile")).get().build(), RemoteProfileResponse.serializer()).profile

    suspend fun putProfile(profile: RemoteProfile): RemoteProfile {
        val payload = json.encodeToString(RemoteProfile.serializer(), profile)
        return jsonRequest(Request.Builder().url(config.url("/api/chat/profile")).put(jsonBody(payload)).build(), RemoteProfileResponse.serializer()).profile
    }

    suspend fun getDailyProfile(): RemoteDailyProfile =
        jsonRequest(Request.Builder().url(config.url("/api/daily/profile")).get().build(), RemoteDailyProfileResponse.serializer()).profile

    suspend fun putDailyProfile(patch: RemoteDailyProfilePatch): RemoteDailyProfile {
        val payload = json.encodeToString(RemoteDailyProfileUpdateRequest.serializer(), RemoteDailyProfileUpdateRequest(patch))
        return jsonRequest(Request.Builder().url(config.url("/api/daily/profile")).put(jsonBody(payload)).build(), RemoteDailyProfileResponse.serializer()).profile
    }

    suspend fun listDailyMoments(): List<RemoteDailyMoment> =
        jsonRequest(Request.Builder().url(config.url("/api/daily/moments")).get().build(), RemoteDailyMomentListResponse.serializer()).moments

    suspend fun createDailyMoment(value: RemoteDailyMomentCreateRequest): RemoteDailyMoment {
        val payload = json.encodeToString(RemoteDailyMomentCreateRequest.serializer(), value)
        return jsonRequest(Request.Builder().url(config.url("/api/daily/moments")).post(jsonBody(payload)).build(), RemoteDailyMomentResponse.serializer()).moment
    }

    suspend fun patchDailyMoment(id: String, value: RemoteDailyMomentPatchRequest): RemoteDailyMoment {
        val payload = json.encodeToString(RemoteDailyMomentPatchRequest.serializer(), value)
        return jsonRequest(Request.Builder().url(config.url("/api/daily/moments/${encodePath(id)}")).patch(jsonBody(payload)).build(), RemoteDailyMomentResponse.serializer()).moment
    }

    suspend fun deleteDailyMoment(id: String) {
        jsonRequestElement(Request.Builder().url(config.url("/api/daily/moments/${encodePath(id)}")).delete().build())
    }

    suspend fun setDailyMomentLike(id: String, liked: Boolean): RemoteDailyMoment {
        val builder = Request.Builder().url(config.url("/api/daily/moments/${encodePath(id)}/like"))
        val request = if (liked) builder.put(jsonBody("{}")).build() else builder.delete().build()
        return jsonRequest(request, RemoteDailyMomentResponse.serializer()).moment
    }

    suspend fun addDailyMomentComment(id: String, text: String): RemoteDailyMoment {
        val payload = json.encodeToString(RemoteDailyCommentRequest.serializer(), RemoteDailyCommentRequest(text = text))
        return jsonRequest(Request.Builder().url(config.url("/api/daily/moments/${encodePath(id)}/comments")).post(jsonBody(payload)).build(), RemoteDailyMomentResponse.serializer()).moment
    }

    suspend fun deleteDailyMomentComment(id: String, commentId: String): RemoteDailyMoment =
        jsonRequest(
            Request.Builder().url(config.url("/api/daily/moments/${encodePath(id)}/comments/${encodePath(commentId)}")).delete().build(),
            RemoteDailyMomentResponse.serializer()
        ).moment

    suspend fun requestDailyModelPartnerComment(id: String): RemoteDailyModelPartnerCommentResult {
        val payload = json.encodeToString(RemoteDailyModelPartnerCommentRequest.serializer(), RemoteDailyModelPartnerCommentRequest())
        val request = Request.Builder()
            .url(config.url("/api/daily/moments/${encodePath(id)}/model-partner-comment"))
            .post(jsonBody(payload))
            .header("Accept", "text/event-stream")
            .build()
        return execute(request) { response ->
            if (!response.isSuccessful) throw responseError(response)
            val source = response.body?.source() ?: throw CoastApiException(CoastApiErrorKind.Stream, "empty_stream", "后端没有返回可读取的朋友圈留言流。")
            val parser = SseParser(json)
            var result: RemoteDailyModelPartnerCommentResult? = null
            while (!source.exhausted()) {
                val event = parser.acceptLine(source.readUtf8Line()) ?: continue
                when (event.event) {
                    "result" -> result = json.decodeFromJsonElement(RemoteDailyModelPartnerCommentResult.serializer(), event.data)
                    "error" -> throw dailyStreamError(event.data)
                }
            }
            val final = parser.acceptLine(null)
            if (final?.event == "result") result = json.decodeFromJsonElement(RemoteDailyModelPartnerCommentResult.serializer(), final.data)
            if (final?.event == "error") throw dailyStreamError(final.data)
            result ?: throw CoastApiException(CoastApiErrorKind.Stream, "stream_incomplete", "模型伙伴留言流提前结束。", 502)
        }
    }

    suspend fun listDailyDiaries(): List<RemoteDailyDiary> =
        jsonRequest(Request.Builder().url(config.url("/api/daily/diaries")).get().build(), RemoteDailyDiaryListResponse.serializer()).diaries

    suspend fun createDailyDiary(value: RemoteDailyDiaryCreateRequest): RemoteDailyDiary {
        val payload = json.encodeToString(RemoteDailyDiaryCreateRequest.serializer(), value)
        return jsonRequest(Request.Builder().url(config.url("/api/daily/diaries")).post(jsonBody(payload)).build(), RemoteDailyDiaryResponse.serializer()).diary
    }

    suspend fun patchDailyDiary(id: String, value: RemoteDailyDiaryPatchRequest): RemoteDailyDiary {
        val payload = json.encodeToString(RemoteDailyDiaryPatchRequest.serializer(), value)
        return jsonRequest(Request.Builder().url(config.url("/api/daily/diaries/${encodePath(id)}")).patch(jsonBody(payload)).build(), RemoteDailyDiaryResponse.serializer()).diary
    }

    suspend fun deleteDailyDiary(id: String) {
        jsonRequestElement(Request.Builder().url(config.url("/api/daily/diaries/${encodePath(id)}")).delete().build())
    }

    suspend fun listConversations(): List<RemoteConversation> =
        jsonRequest(Request.Builder().url(config.url("/api/chat/conversations")).get().build(), RemoteConversationListResponse.serializer()).conversations

    suspend fun createConversation(title: String, roomType: String): RemoteConversation {
        val payload = json.encodeToString(mapOf("title" to title, "room_type" to roomType))
        return jsonRequest(Request.Builder().url(config.url("/api/chat/conversations")).post(jsonBody(payload)).build(), RemoteConversationResponse.serializer()).conversation
    }

    suspend fun renameConversation(id: String, title: String): RemoteConversation {
        val payload = json.encodeToString(mapOf("title" to title))
        return jsonRequest(Request.Builder().url(config.url("/api/chat/conversations/${encodePath(id)}")).patch(jsonBody(payload)).build(), RemoteConversationResponse.serializer()).conversation
    }

    suspend fun deleteConversation(id: String) { jsonRequestElement(Request.Builder().url(config.url("/api/chat/conversations/${encodePath(id)}")).delete().build()) }

    suspend fun getHistory(conversationId: String): RemoteHistory =
        jsonRequest(Request.Builder().url(config.url("/api/chat/history?conversation_id=${encodeQuery(conversationId)}")).get().build(), RemoteHistoryResponse.serializer()).history

    suspend fun uploadChatAttachment(
        conversationId: String,
        name: String,
        mime: String,
        bytes: ByteArray
    ): RemoteAttachment {
        if (bytes.isEmpty()) throw CoastApiException(CoastApiErrorKind.Request, "attachment_empty", "附件是空文件。", 400)
        if (bytes.size > 8 * 1024 * 1024) {
            throw CoastApiException(CoastApiErrorKind.Request, "file_too_large", "附件超过当前 8 MB 限制。", 413)
        }
        config.localTransport?.let{local->
            return kotlinx.coroutines.withContext(Dispatchers.IO){
                try{local.uploadAttachment(conversationId,name,mime,bytes)}
                catch(e:IllegalArgumentException){throw CoastApiException(CoastApiErrorKind.Request,"local_attachment_invalid",e.message.orEmpty())}
            }
        }
        val mediaType = runCatching { mime.ifBlank { "application/octet-stream" }.toMediaType() }
            .getOrElse { "application/octet-stream".toMediaType() }
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("conversation_id", conversationId)
            .addFormDataPart("file", name.ifBlank { "附件" }, bytes.toRequestBody(mediaType))
            .build()
        return jsonRequest(
            Request.Builder().url(config.url("/api/chat/attachments")).post(body).build(),
            RemoteAttachmentResponse.serializer()
        ).attachment
    }

    suspend fun deleteChatAttachment(conversationId: String, attachmentId: String) {
        jsonRequestElement(
            Request.Builder()
                .url(config.url("/api/chat/attachments/${encodePath(attachmentId)}?conversation_id=${encodeQuery(conversationId)}"))
                .delete()
                .build()
        )
    }

    suspend fun putHistory(conversationId: String, history: RemoteHistory, deleteRevision:String?=null): RemoteHistory {
        val payload = historyJson.encodeToString(RemoteHistory.serializer(), history.copy(conversationId = null, historyRevision = null))
        return jsonRequest(Request.Builder().url(config.url("/api/chat/history?conversation_id=${encodeQuery(conversationId)}")).put(jsonBody(payload)).apply{deleteRevision?.let{header("X-Coast-Delete-Revision",it)};history.historyRevision?.let{header("X-Coast-Base-Revision",it)}}.build(), RemoteHistoryResponse.serializer()).history
    }

    private suspend fun nativeSingleAction(conversationId:String, action:String, claimId:String?=null):JsonObject {
        require(config.localTransport==null) { "本机模式不访问云端任务账本。" }
        val payload=buildJsonObject{
            put("conversation_id",conversationId);put("action",action)
            claimId?.let{put("claim_id",it)}
        }
        return jsonRequestElement(Request.Builder().url(config.url("/api/chat/native-single-run"))
            .post(jsonBody(payload.toString())).build()).jsonObject
    }

    internal suspend fun startNativeSingleChat(conversationId:String):String? {
        if(config.localTransport!=null)return null
        val result=try{nativeSingleAction(conversationId,"start")}catch(error:CoastApiException){
            // Backward compatibility with pre-ledger deployments only.
            if(error.status==404 && error.type!="conversation_not_found")return null
            throw error
        }
        return result["claim_id"]?.jsonPrimitive?.contentOrNull?.takeIf{it.isNotBlank()}
            ?:throw CoastApiException(CoastApiErrorKind.Stream,"native_single_claim_missing","普通聊天执行预约未确认。")
    }
    internal suspend fun heartbeatNativeSingleChat(conversationId:String,claimId:String):Boolean =
        nativeSingleAction(conversationId,"heartbeat",claimId)["ok"]?.jsonPrimitive?.contentOrNull=="true"
    internal suspend fun releaseNativeSingleChat(conversationId:String,claimId:String):Boolean =
        nativeSingleAction(conversationId,"release",claimId)["ok"]?.jsonPrimitive?.contentOrNull=="true"

    suspend fun dreamNoticeBody(id:String):String?=jsonRequestElement(Request.Builder().url(config.url("/api/chat/dream-tide/arrivals?note_id="+encodeQuery(id))).get().build()).jsonObject["body"]?.jsonPrimitive?.contentOrNull

    suspend fun dreamArrivals(after:Long?):com.elementeracoast.app.core.remote.DreamArrivalPage {
        require(config.localTransport==null){"本机模式不访问在线通知记录。"}
        val path="/api/chat/dream-tide/arrivals"+(after?.let{"?after="+it}?:"")
        return jsonRequest(Request.Builder().url(config.url(path)).get().build(),com.elementeracoast.app.core.remote.DreamArrivalPage.serializer())
    }

    suspend fun dreamArrival(cid:String):String? = jsonRequestElement(Request.Builder().url(config.url("/api/chat/dream-tide/arrival?conversation_id=${encodeQuery(cid)}")).get().build()).jsonObject.getValue("turn_id").jsonPrimitive.contentOrNull

    suspend fun dreamSettings(cid:String):com.elementeracoast.app.core.remote.DreamSettingsResponse =
        jsonRequest(Request.Builder().url(config.url("/api/chat/dream-tide?conversation_id=${encodeQuery(cid)}")).get().build(),com.elementeracoast.app.core.remote.DreamSettingsResponse.serializer())

    suspend fun saveDreamSettings(value:com.elementeracoast.app.core.remote.DreamSettingsRequest):com.elementeracoast.app.core.remote.DreamSettingsResponse {
        val wire=Json(json){encodeDefaults=true;explicitNulls=true}
        val payload=wire.encodeToString(com.elementeracoast.app.core.remote.DreamSettingsRequest.serializer(),value)
        return jsonRequest(Request.Builder().url(config.url("/api/chat/dream-tide")).post(jsonBody(payload)).build(),com.elementeracoast.app.core.remote.DreamSettingsResponse.serializer())
    }
    internal suspend fun dreamDeviceAction(value:JsonObject):JsonObject {
        require(config.localTransport==null){"在线活动接口不能写入本机工作区。"}
        return jsonRequestElement(Request.Builder().url(config.url("/api/chat/dream-tide/device")).post(jsonBody(value.toString())).build()).jsonObject
    }
    suspend fun dreamNotes(cid:String,offset:Int=0):com.elementeracoast.app.core.remote.DreamNotesResponse =
        jsonRequest(Request.Builder().url(config.url("/api/chat/dream-tide/notes?conversation_id=${encodeQuery(cid)}&offset=$offset")).get().build(),com.elementeracoast.app.core.remote.DreamNotesResponse.serializer())
    suspend fun dreamMediaBytes(cid:String,id:String):ByteArray {
        require(id.matches(Regex("(att|voice)_dream_[A-Za-z0-9_.:-]{1,149}")))
        val audio=id.startsWith("voice_dream_")
        val limit=if(audio)4*1024*1024 else 8*1024*1024
        val path=if(audio)"/api/voice/clips/"+encodePath(id)+"/audio" else "/api/chat/attachments/"+encodePath(id)+"?conversation_id="+encodeQuery(cid)+"&inline=1"
        return execute(Request.Builder().url(config.url(path)).get().build()){response->
            if(!response.isSuccessful)throw responseError(response)
            val body=requireNotNull(response.body);require(body.contentLength()<=limit)
            val output=java.io.ByteArrayOutputStream();val buffer=ByteArray(8192)
            body.byteStream().use{input->while(true){val n=input.read(buffer);if(n<0)break;require(output.size()+n<=limit){"原件超过预览大小上限。"};output.write(buffer,0,n)}}
            output.toByteArray().also{require(it.isNotEmpty()){"原件为空。"}}
        }
    }
    suspend fun dreamActivity(cid:String,offset:Int=0):com.elementeracoast.app.core.remote.DreamActivityResponse =
        jsonRequest(Request.Builder().url(config.url("/api/chat/dream-tide/activity?conversation_id=${encodeQuery(cid)}&offset=$offset")).get().build(),com.elementeracoast.app.core.remote.DreamActivityResponse.serializer())
    suspend fun replyDreamNote(cid:String,claim:String,replyId:String,body:String) {
        val payload=buildJsonObject{put("conversation_id",cid);put("claim_id",claim);put("reply_id",replyId);put("body",body)}
        val response=jsonRequestElement(Request.Builder().url(config.url("/api/chat/dream-tide/reply")).post(jsonBody(payload.toString())).build()).jsonObject
        if(response["ok"]?.jsonPrimitive?.contentOrNull!="true")throw CoastApiException(CoastApiErrorKind.Request,"dream_reply_unconfirmed","回复保存未确认。")
    }

    /** Authenticated context assembly; ChatGPT bearer tokens stay on this device. */
    suspend fun prepareNativeChatGpt(value: RemoteChatRequest): RemoteNativeChatContext {
        val payload = deviceBody(json.encodeToJsonElement(RemoteChatRequest.serializer(),value).jsonObject)
        return jsonRequest(
            Request.Builder().url(config.url("/api/chat/native-context")).post(jsonBody(payload)).build(),
            RemoteNativeChatContext.serializer()
        )
    }

    suspend fun executeNativeChatGptTool(
        value: RemoteChatRequest,
        call: JsonObject,
        toolIndex: Int
    ): RemoteNativeToolResult {
        val body = buildJsonObject {
            json.encodeToJsonElement(RemoteChatRequest.serializer(), value).jsonObject.forEach { (key, entry) ->
                put(key, entry)
            }
            put("tool_call", call)
            put("tool_index", toolIndex)
        }
        val request=Request.Builder().url(config.url("/api/chat/native-tool")).post(jsonBody(deviceBody(body))).build()
        val name=call["function"]?.jsonObject?.get("name")?.jsonPrimitive?.contentOrNull.orEmpty()
        if(!name.startsWith("records_")||config.localTransport!=null)return jsonRequest(request,RemoteNativeToolResult.serializer())
        return callbackFlow<RemoteNativeToolResult>{
            val http=budgetedCall(request,streaming=true)
            val reader=launch(Dispatchers.IO){
                try{
                    http.execute().use{response->
                        if(!response.isSuccessful)throw responseError(response)
                        val source=requireNotNull(response.body?.source())
                        val parser=SseParser(json)
                        val seen=mutableSetOf<String>()
                        while(!source.exhausted()){
                            val event=parser.acceptLine(source.readUtf8Line())?:continue
                            if(receiveRecord(event,value.conversationId,value.sourceTurnId,value.model,seen,http))continue
                            check(event.event=="native_tool_result")
                            send(json.decodeFromJsonElement(RemoteNativeToolResult.serializer(),event.data))
                        }
                    }
                    close()
                }catch(e:Throwable){if(http.isCanceled())close()else close(asApiException(e))}
            }
            awaitClose{http.cancel();reader.cancel()}
        }.single()
    }

    suspend fun saveNativeChatGptEcho(
        conversationId: String, messageId: String, snapshot: JsonObject
    ) {
        val body = buildJsonObject {
            put("conversation_id", conversationId)
            put("message_id", messageId)
            put("snapshot", snapshot)
        }
        jsonRequestElement(
            Request.Builder().url(config.url("/api/chat/native-echo"))
                .post(jsonBody(body.toString())).build()
        )
    }

    suspend fun listModels(refresh: Boolean = false): RemoteModelCatalogResponse {
        val suffix = if (refresh) "?refresh=1" else ""
        return jsonRequest(Request.Builder().url(config.url("/api/models$suffix")).get().build(), RemoteModelCatalogResponse.serializer())
    }

    suspend fun getThoughtSoilResponse(conversationId: String): RemoteThoughtSoilResponse =
        jsonRequest(Request.Builder().url(config.url("/api/memory/soil?conversation_id=${encodeQuery(conversationId)}")).get().build(), RemoteThoughtSoilResponse.serializer())

    suspend fun getThoughtSoil(conversationId: String): RemoteThoughtSoil =
        getThoughtSoilResponse(conversationId).soil

    suspend fun saveThoughtSoil(conversationId: String, currentText: String, afterthoughts: List<String>): RemoteThoughtSoil {
        val payload = buildJsonObject {
            put("current_text", currentText)
            put("afterthoughts", kotlinx.serialization.json.buildJsonArray {
                afterthoughts.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) }
            })
            put("manual_locked", true)
        }.toString()
        return jsonRequest(
            Request.Builder().url(config.url("/api/memory/soil?conversation_id=${encodeQuery(conversationId)}"))
                .put(jsonBody(payload)).build(),
            RemoteThoughtSoilResponse.serializer()
        ).soil
    }

    suspend fun resumeThoughtSoil(conversationId: String): RemoteThoughtSoil {
        val payload = buildJsonObject {
            put("manual_locked", false)
            put("auto_refresh_enabled", true)
        }.toString()
        return jsonRequest(
            Request.Builder().url(config.url("/api/memory/soil?conversation_id=${encodeQuery(conversationId)}"))
                .put(jsonBody(payload)).build(),
            RemoteThoughtSoilResponse.serializer()
        ).soil
    }

    suspend fun setThoughtSoilEnabled(conversationId: String, enabled: Boolean): RemoteThoughtSoil {
        val payload = kotlinx.serialization.json.buildJsonObject {
            put("auto_refresh_enabled", kotlinx.serialization.json.JsonPrimitive(enabled))
        }.toString()
        return jsonRequest(
            Request.Builder().url(config.url("/api/memory/soil?conversation_id=${encodeQuery(conversationId)}"))
                .put(jsonBody(payload)).build(),
            RemoteThoughtSoilResponse.serializer()
        ).soil
    }

    suspend fun organizeThoughtSoil(conversationId: String, modelId: String): RemoteSoilOrganizeResponse {
        val payload = json.encodeToString(RemoteSoilOrganizeRequest.serializer(), RemoteSoilOrganizeRequest(conversationId = conversationId, model = modelId))
        return jsonRequest(Request.Builder().url(config.url("/api/memory/soil/organize")).post(jsonBody(payload)).build(), RemoteSoilOrganizeResponse.serializer())
    }

    suspend fun organizeReplyRunSoil(conversationId:String,modelId:String,sequenceId:String):RemoteSoilOrganizeResponse{
        val payload=buildJsonObject{
            put("conversation_id",conversationId);put("model",modelId);put("trigger","reply");put("force",true);put("reply_sequence_id",sequenceId)
        }.toString()
        return jsonRequest(Request.Builder().url(config.url("/api/memory/soil/organize")).post(jsonBody(payload)).build(),RemoteSoilOrganizeResponse.serializer())
    }

    suspend fun preparePlanSoil(conversationId: String, modelId: String, sequenceId:String?=null): RemotePlanSoilPrepareResponse {
        val payload = buildJsonObject {
            put("conversation_id", conversationId)
            put("model", modelId)
            put("action", "prepare")
            sequenceId?.let{put("reply_sequence_id",it)}
        }.toString()
        return jsonRequest(
            Request.Builder().url(config.url("/api/memory/soil/plan"))
                .post(jsonBody(payload)).build(),
            RemotePlanSoilPrepareResponse.serializer()
        )
    }

    suspend fun commitPlanSoil(
        conversationId: String, modelId: String,
        prepared: RemotePlanSoilPrepareResponse, text: String,
        inputTokens: Long?, cachedTokens: Long?, outputTokens: Long?, sequenceId:String?=null
    ): RemoteSoilOrganizeResponse {
        val payload = buildJsonObject {
            put("conversation_id", conversationId)
            put("model", modelId)
            put("action", "commit")
            put("expected_turn_id", prepared.expectedTurnId)
            put("expected_assistant_id", prepared.expectedAssistantId)
            put("expected_soil_revision", prepared.expectedSoilRevision)
            prepared.expectedGlobalExcerptRevision?.let{put("expected_global_excerpt_revision",it)}
            prepared.expectedGlobalExcerptGrant?.let{put("expected_global_excerpt_grant",it)}
            sequenceId?.let{put("reply_sequence_id",it);put("expected_history_revision",prepared.expectedHistoryRevision)}
            put("result_text", text)
            put("usage", buildJsonObject {
                inputTokens?.let { put("input_tokens", it) }
                cachedTokens?.let { put("cached_tokens", it) }
                outputTokens?.let { put("output_tokens", it) }
            })
        }.toString()
        return jsonRequest(
            Request.Builder().url(config.url("/api/memory/soil/plan"))
                .post(jsonBody(payload)).build(),
            RemoteSoilOrganizeResponse.serializer()
        )
    }

    private fun deviceBody(value:JsonObject):String {
        if(config.localTransport!=null||config.origin!=com.elementeracoast.app.BuildConfig.COAST_API_BASE_URL.trimEnd('/')||
            com.elementeracoast.app.core.local.NativeWorkspace.isLocal||com.elementeracoast.app.core.local.NativeWorkspace.records==null)return value.toString()
        return buildJsonObject{value.forEach{(k,v)->put(k,v)};put("records_device",1)}.toString()
    }

    private suspend fun receiveRecord(event:CoastSseEvent,cid:String,turn:String,model:String,seen:MutableSet<String>,call:okhttp3.Call):Boolean {
        if(event.event!="record_command")return false
        val data=event.data.jsonObject
        fun field(key:String)=data[key]?.jsonPrimitive?.contentOrNull
        val ticket=field("ticket")?:return true
        val player=com.elementeracoast.app.core.local.NativeWorkspace.records?:return true
        fun active()=!call.isCanceled()&&com.elementeracoast.app.core.local.NativeWorkspace.records===player&&
            !com.elementeracoast.app.core.local.NativeWorkspace.isLocal&&config.localTransport==null&&
            config.origin==com.elementeracoast.app.BuildConfig.COAST_API_BASE_URL.trimEnd('/')
        if(!active()||field("conversation_id")!=cid||field("source_turn_id")!=turn||field("model")!=model||
            ticket.length!=36||!seen.add(ticket))return true
        val result=try{
            player.execute(requireNotNull(field("kind")),data.getValue("input").jsonObject,model,::active)
        }catch(e:Exception){buildJsonObject{put("ok",false);put("source","android");put("reason","本机未确认操作，请查询当前状态或检查曲目权限")}}
        if(active()){
            val answer=buildJsonObject{put("ticket",ticket);put("conversation_id",cid);put("source_turn_id",turn);put("result",result)}
            jsonRequestElement(Request.Builder().url(config.url("/api/chat/records-receipt")).post(jsonBody(answer.toString())).build())
        }
        return true
    }

    fun streamChat(payload: RemoteChatRequest): Flow<ApiStreamEvent> = callbackFlow {
        val body = deviceBody(json.encodeToJsonElement(RemoteChatRequest.serializer(),payload).jsonObject)
        val seen=mutableSetOf<String>()
        val request = Request.Builder().url(config.url("/api/chat")).post(jsonBody(body)).header("Accept", "text/event-stream").build()
        val call = budgetedCall(request, streaming = true)
        val readerJob = launch(Dispatchers.IO) {
            try {
                call.execute().use { response ->
                    if (!response.isSuccessful) throw responseError(response)
                    val source = response.body?.source() ?: throw CoastApiException(CoastApiErrorKind.Stream, "empty_stream", "后端没有返回可读取的回复流。")
                    val parser = SseParser(json)
                    while (!source.exhausted()) {
                        val event = parser.acceptLine(source.readUtf8Line()) ?: continue
                        if(!receiveRecord(event,payload.conversationId,payload.sourceTurnId,payload.model,seen,call))send(mapStreamEvent(event))
                    }
                    val finalEvent = parser.acceptLine(null)
                    if (finalEvent != null) send(mapStreamEvent(finalEvent))
                }
                close()
            } catch (error: Throwable) {
                if (call.isCanceled()) close() else close(asApiException(error))
            }
        }
        awaitClose { call.cancel(); readerJob.cancel() }
    }

    internal suspend fun nativePlanReplyRun(request:RemoteReplyRunRequest,action:String,extra:JsonObject=buildJsonObject{}):NativePlanRunResponse {
        require(config.localTransport==null) { "本机连续回复不访问云端预约。" }
        val payload=buildJsonObject{
            json.encodeToJsonElement(RemoteReplyRunRequest.serializer(),request).jsonObject.forEach{(key,value)->put(key,value)}
            put("action",action)
            extra.forEach{(key,value)->put(key,value)}
        }
        return jsonRequest(Request.Builder().url(config.url("/api/chat/native-reply-sequence")).post(jsonBody(deviceBody(payload))).build(),NativePlanRunResponse.serializer())
    }

    /** Dedicated stream; legacy single-reply events cannot complete a group. */
    fun streamReplyRun(payload:RemoteReplyRunRequest):Flow<ReplyRunEvent> = callbackFlow {
        val body=deviceBody(json.encodeToJsonElement(RemoteReplyRunRequest.serializer(),payload).jsonObject)
        val seen=mutableSetOf<String>()
        val request=Request.Builder().url(config.url("/api/chat/reply-sequence")).post(jsonBody(body)).header("Accept","text/event-stream").build()
        val call=budgetedCall(request, streaming = true)
        val readerJob=launch(Dispatchers.IO){
            try{
                call.execute().use { response ->
                    if(!response.isSuccessful)throw responseError(response)
                    val source=response.body?.source()?:throw CoastApiException(CoastApiErrorKind.Stream,"empty_stream","后端没有返回可读取的回复流。")
                    val parser=SseParser(json)
                    val wire=ReplyRunWire(payload,json)
                    while(!source.exhausted()){
                        val event=parser.acceptLine(source.readUtf8Line())?:continue
                        if(!receiveRecord(event,payload.conversationId,payload.turnId,payload.model,seen,call))send(wire.accept(event))
                    }
                    parser.acceptLine(null)?.let{send(wire.accept(it))}
                    wire.finish()
                }
                close()
            }catch(error:Throwable){
                if(call.isCanceled())close()else close(asApiException(error))
            }
        }
        awaitClose{call.cancel();readerJob.cancel()}
    }

    private fun mapStreamEvent(event: CoastSseEvent): ApiStreamEvent {
        val obj = event.data.runCatching { jsonObject }.getOrNull()
        return when (event.event) {
            "meta" -> ApiStreamEvent.Meta(event.data)
            "delta" -> ApiStreamEvent.Delta(obj?.get("content")?.jsonPrimitive?.contentOrNull.orEmpty())
            "tool" -> ApiStreamEvent.Tool(event.data)
            "furniture_runs" -> ApiStreamEvent.FurnitureRuns(event.data)
            "desk_slip" -> ApiStreamEvent.DeskSlip(event.data)
            "usage" -> ApiStreamEvent.Usage(event.data)
            "done" -> ApiStreamEvent.Done(obj?.get("finish_reason")?.jsonPrimitive?.contentOrNull.orEmpty())
            "error" -> ApiStreamEvent.Error(CoastApiException(coastErrorKind(0, obj?.get("type")?.jsonPrimitive?.contentOrNull.orEmpty()), obj?.get("type")?.jsonPrimitive?.contentOrNull ?: "stream_error", obj?.get("message")?.jsonPrimitive?.contentOrNull ?: "流式生成中断。"))
            else -> ApiStreamEvent.Meta(event.data)
        }
    }

    private fun dailyStreamError(data: JsonElement): CoastApiException {
        val obj = data.runCatching { jsonObject }.getOrNull()
        val type = obj?.get("type")?.jsonPrimitive?.contentOrNull ?: "daily_stream_error"
        val status = obj?.get("status")?.jsonPrimitive?.contentOrNull?.toIntOrNull() ?: 500
        val message = obj?.get("message")?.jsonPrimitive?.contentOrNull ?: "模型伙伴留言生成失败。"
        return CoastApiException(coastErrorKind(status, type), type, message, status)
    }

    private suspend fun <T> jsonRequest(request: Request, serializer: kotlinx.serialization.KSerializer<T>): T = execute(request) { response ->
        if (!response.isSuccessful) throw responseError(response)
        val text = response.body?.string().orEmpty()
        try { json.decodeFromString(serializer, text) }
        catch (cause: Throwable) { throw CoastApiException(CoastApiErrorKind.Decode, "invalid_json", "后端返回的数据格式无法读取。", response.code, cause) }
    }

    private suspend fun jsonRequestElement(request: Request): JsonElement = execute(request) { response ->
        if (!response.isSuccessful) throw responseError(response)
        val text = response.body?.string().orEmpty()
        try { json.parseToJsonElement(text) }
        catch (cause: Throwable) { throw CoastApiException(CoastApiErrorKind.Decode, "invalid_json", "后端返回的数据格式无法读取。", response.code, cause) }
    }

    private fun networkFailure(error: IOException): CoastApiException =
        if (error is InterruptedIOException && (error is java.net.SocketTimeoutException || error.message == "timeout"))
            CoastApiException(CoastApiErrorKind.Network, "request_timeout", "前端请求等待超时，保存结果可能尚未确认。请先刷新确认，不要重复发送。", cause = error)
        else CoastApiException(CoastApiErrorKind.Network, "network_unreachable", "无法连接前端后端。", cause = error)

    private suspend fun <T> execute(request: Request, block: (Response) -> T): T {
        if (config.localTransport != null) return kotlinx.coroutines.withContext(Dispatchers.IO) {
            client.newCall(request).execute().use(block)
        }
        return suspendCancellableCoroutine { continuation ->
            val call = budgetedCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    continuation.resumeWith(Result.failure(networkFailure(e)))
                }
                override fun onResponse(call: Call, response: Response) {
                    val result = runCatching {
                        response.use { if (!continuation.isActive) throw kotlinx.coroutines.CancellationException(); block(it) }
                    }.recoverCatching { error ->
                        throw if (error is IOException) networkFailure(error) else error
                    }
                    continuation.resumeWith(result)
                }
            })
        }
    }

    private fun responseError(response: Response): CoastApiException {
        val text = response.body?.string().orEmpty()
        var type = if (response.code == 401) "unauthorized" else "request_failed"
        var message = if (response.code == 401) "登录状态已失效。" else "请求失败（${response.code}）。"
        runCatching {
            val root = json.parseToJsonElement(text).jsonObject
            val error = root["error"]
            if (error != null) {
                if (error is kotlinx.serialization.json.JsonObject) {
                    type = error["type"]?.jsonPrimitive?.contentOrNull ?: type
                    message = error["message"]?.jsonPrimitive?.contentOrNull ?: message
                } else message = error.jsonPrimitive.contentOrNull ?: message
            }
        }
        val ray = response.header("CF-Ray")?.takeIf { it.matches(Regex("[a-fA-F0-9]{16,32}(-[A-Z]{3})?")) }
        return CoastApiException(coastErrorKind(response.code, type), type, message, response.code, requestReference = ray)
    }

    private fun asApiException(error: Throwable): CoastApiException = when (error) {
        is CoastApiException -> error
        is IOException -> CoastApiException(CoastApiErrorKind.Network, "network_unreachable", "无法连接后端。", cause = error)
        else -> CoastApiException(CoastApiErrorKind.Stream, "stream_error", "流式生成中断。", cause = error)
    }

    private fun jsonBody(value: String) = value.toRequestBody(JSON_MEDIA_TYPE)
    private fun encodeQuery(value: String): String = java.net.URLEncoder.encode(value, Charsets.UTF_8.name())
    private fun encodePath(value: String): String = java.net.URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

    companion object { private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType() }
}
