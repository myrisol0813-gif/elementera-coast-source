package com.elementeracoast.app.feature.chat

import com.elementeracoast.app.core.local.PendingHistoryJournal
import com.elementeracoast.app.core.model.CrossWindowMode
import com.elementeracoast.app.core.model.CrossWindowRequest
import com.elementeracoast.app.core.model.TurnDeskReceipt
import com.elementeracoast.app.core.network.ApiStreamEvent
import com.elementeracoast.app.core.network.RemoteReplyRunRequest
import com.elementeracoast.app.core.network.ReplyRunEvent
import com.elementeracoast.app.core.network.CoastApiClient
import com.elementeracoast.app.core.network.CoastApiErrorKind
import com.elementeracoast.app.core.network.CoastApiException
import com.elementeracoast.app.core.remote.RemoteAttachment
import com.elementeracoast.app.core.remote.RemoteCacheStore
import com.elementeracoast.app.core.remote.RemoteChatRequest
import com.elementeracoast.app.core.remote.RemoteRealityContext
import com.elementeracoast.app.core.remote.RemoteCrossWindowRequest
import com.elementeracoast.app.core.remote.RemoteCrossWindowMessageSelection
import com.elementeracoast.app.core.remote.RemoteDeskSlip
import com.elementeracoast.app.core.remote.RemoteFurnitureRun
import com.elementeracoast.app.core.remote.RemoteHistory
import com.elementeracoast.app.core.remote.RemoteMessageModelMetadataResponse
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

sealed interface ChatProgress {
    data class Delta(val text: String) : ChatProgress
    data class Completed(
        val history: RemoteHistory,
        val modelId: String,
        val finishReason: String,
        val deskReceipt: TurnDeskReceipt? = null
    ) : ChatProgress
}

interface ChatRepository {
    fun streamReplyRun(request:RemoteReplyRunRequest):Flow<ReplyRunEvent> = flow { throw CoastApiException(CoastApiErrorKind.Model,"reply_sequence_unavailable","当前模式尚未接通连续回复。") }
    fun pendingHistory(conversationId:String):List<PendingHistoryJournal.Entry> = emptyList()
    fun clearPendingHistory(conversationId:String,tickets:Set<String>) {}
    fun cachedHistory(conversationId: String): RemoteHistory?
    suspend fun generateImage(conversationId:String,turnId:String,userId:String,messageId:String,prompt:String):RemoteHistory = error("Image generation unavailable")
    suspend fun loadHistory(conversationId: String): RemoteHistory
    suspend fun persistHistory(conversationId: String, history: RemoteHistory): RemoteHistory
    suspend fun deleteFromHistory(conversationId:String,history:RemoteHistory,revision:String):RemoteHistory=persistHistory(conversationId,history)
    suspend fun uploadAttachment(conversationId: String, name: String, mime: String, bytes: ByteArray): RemoteAttachment
    suspend fun deleteAttachment(conversationId: String, attachmentId: String)
    suspend fun modelMetadata(
        conversationId: String,
        messageId: String,
        includeRaw: Boolean = false
    ): RemoteMessageModelMetadataResponse = RemoteMessageModelMetadataResponse(
        ok = true,
        conversationId = conversationId,
        messageId = messageId,
        status = "not_returned",
        sanitized = true
    )
    fun streamReply(
        conversationId: String,
        historyWithUser: RemoteHistory,
        turnId: String,
        modelId: String,
        recentTurns: Int,
        contextBudget: Int,
        outputLength: String,
        maxOutputTokens: Int,
        crossWindow: CrossWindowRequest = CrossWindowRequest(),
        realityContext: RemoteRealityContext = RemoteRealityContext()
    ): Flow<ChatProgress>
    fun failedHistory(historyWithUser: RemoteHistory, turnId: String, modelId: String, error: CoastApiException, partialContent: String = ""): RemoteHistory
    fun cancelledHistory(historyWithUser: RemoteHistory, turnId: String, modelId: String, partialContent: String): RemoteHistory
    fun clearFailure(history: RemoteHistory, turnId: String): RemoteHistory
    fun cacheHistory(conversationId: String, history: RemoteHistory)
}

class DefaultChatRepository(
    private val api: CoastApiClient,
    private val cache: RemoteCacheStore,
    private val metadataRemote: ModelMetadataRemoteDataSource? = null,
    private val json: Json = Json { ignoreUnknownKeys = true; explicitNulls = false },
    private val reasoningStore: ReasoningEffortStore? = null,
    private val toolLimit: () -> Int = { com.elementeracoast.app.core.network.TurnToolPolicy.DEFAULT_CALLS },
    private val localAuthority: Boolean = false,
    private val pendingJournal: PendingHistoryJournal? = null
) : ChatRepository {
    override fun streamReplyRun(request:RemoteReplyRunRequest):Flow<ReplyRunEvent> = flow {
        api.streamReplyRun(request).collect { event ->
            if(event is ReplyRunEvent.Committed)cacheReadback(request.conversationId,event.history)
            if(event is ReplyRunEvent.End)event.history?.let{cacheReadback(request.conversationId,it)}
            emit(event)
        }
    }
    // Local mode shares this store with the authoritative transport. Never write
    // optimistic UI snapshots or stale readbacks through the cache facade.
    private fun cacheReadback(id:String,value:RemoteHistory) { if(!localAuthority)cache.putHistory(id,value) }
    override fun cachedHistory(conversationId: String): RemoteHistory? = cache.history(conversationId)?.let {
        if(localAuthority)com.elementeracoast.app.core.local.LocalHistoryRevision.receipt(it) else it
    }

    override suspend fun generateImage(conversationId:String,turnId:String,userId:String,messageId:String,prompt:String):RemoteHistory =
        api.generateChatImage(conversationId,turnId,userId,messageId,prompt).also { cacheReadback(conversationId,it) }

    override suspend fun loadHistory(conversationId: String): RemoteHistory =
        api.getHistory(conversationId).also { cacheReadback(conversationId, it) }

    override fun pendingHistory(conversationId:String):List<PendingHistoryJournal.Entry> =
        pendingJournal?.list(conversationId).orEmpty()
    override fun clearPendingHistory(conversationId:String,tickets:Set<String>){pendingJournal?.clear(conversationId,tickets)}

    private suspend fun writeHistory(conversationId:String,history:RemoteHistory,deleteRevision:String?=null):RemoteHistory {
        // The journal is independent of the normal cache and the local authority.
        // An unresolved operation must not be retried as a new overwrite.
        val entry=try {
            if(pendingJournal==null)null else pendingJournal.stageIfEmpty(conversationId,history)?:throw CoastApiException(
                CoastApiErrorKind.Request,"history_recovery_pending","刚才的聊天可能没有保存成功，请先处理聊天备份。",409)
        }catch(error:CoastApiException){throw error}
        catch(_:Exception){throw CoastApiException(CoastApiErrorKind.Request,"history_recovery_unavailable","这台设备无法暂存聊天，本次没有提交保存。请保留当前页面的内容。",507)}
        val saved=api.putHistory(conversationId,history,deleteRevision)
        if(history.historyRevision!=null&&saved.historyRevision.isNullOrBlank())throw CoastApiException(
            CoastApiErrorKind.Request,"history_receipt_missing","聊天可能没有保存成功，设备上仍保留一份暂存记录。",409)
        if(entry!=null)try{
            pendingJournal?.clear(conversationId,setOf(entry.ticket))
        }catch(_:Exception){throw CoastApiException(CoastApiErrorKind.Request,"history_recovery_pending","聊天已收到保存结果，但暂存记录未能清理。请先检查聊天备份。",409)}
        cacheReadback(conversationId,saved)
        return saved
    }

    override suspend fun persistHistory(conversationId: String, history: RemoteHistory): RemoteHistory =
        writeHistory(conversationId,history)

    override suspend fun deleteFromHistory(conversationId:String,history:RemoteHistory,revision:String):RemoteHistory=
        writeHistory(conversationId,history,revision)

    override suspend fun uploadAttachment(conversationId: String, name: String, mime: String, bytes: ByteArray): RemoteAttachment =
        api.uploadChatAttachment(conversationId, name, mime, bytes)

    override suspend fun deleteAttachment(conversationId: String, attachmentId: String) {
        api.deleteChatAttachment(conversationId, attachmentId)
    }

    override suspend fun modelMetadata(
        conversationId: String,
        messageId: String,
        includeRaw: Boolean
    ): RemoteMessageModelMetadataResponse = metadataRemote?.get(conversationId, messageId, includeRaw)
        ?: super<ChatRepository>.modelMetadata(conversationId, messageId, includeRaw)

    override fun streamReply(
        conversationId: String,
        historyWithUser: RemoteHistory,
        turnId: String,
        modelId: String,
        recentTurns: Int,
        contextBudget: Int,
        outputLength: String,
        maxOutputTokens: Int,
        crossWindow: CrossWindowRequest,
        realityContext: RemoteRealityContext
    ): Flow<ChatProgress> = flow {
        var content = ""
        var actualModel = modelId
        var finishReason = ""
        var furnitureRuns = emptyList<RemoteFurnitureRun>()
        var deskSlip: RemoteDeskSlip? = null
        var done = false
        val normalizedRecentTurns = recentTurns.coerceAtLeast(1)
        val assistantVariantId = ChatSyncMapper.nextAssistantVariantId(historyWithUser, turnId)
        val sourceTurn=historyWithUser.turns.firstOrNull{it.id==turnId}
        val userId=sourceTurn?.user?.variants?.getOrNull(sourceTurn.user.active)?.id.orEmpty()
        val imageEnabled=cache.profile()?.currentImageModel?.isNotBlank()==true&&userId.isNotBlank()&&
            cache.conversations().any{it.id==conversationId&&it.roomType in setOf("main","radio")&&it.deletedAt==null}
        val cfg=historyWithUser.contextSettings
        val mediaReserved=imageEnabled||userId.isNotBlank()&&(cfg.stickerSendEnabled||cfg.stickerAddEnabled)&&cache.conversations().any{it.id==conversationId&&it.roomType in setOf("main","radio")&&it.deletedAt==null}
        if(mediaReserved)persistHistory(conversationId,ChatSyncMapper.appendAssistant(historyWithUser,turnId,"",modelId,if(imageEnabled)"image_tool_ready"else "sticker_tool_ready",assistantVariantId=assistantVariantId))
        val offered = cache.modelCatalog()?.groups?.let { it.openAiChat + it.freeTest }
            ?.firstOrNull { it.id == modelId }?.reasoningEfforts.orEmpty()
        val effort = reasoningStore?.get(modelId, offered)
        val request = RemoteChatRequest(
            conversationId = conversationId,
            sourceTurnId = turnId,
            messageId = assistantVariantId,
            model = modelId,
            messages = ChatSyncMapper.contextMessages(historyWithUser, turnId, normalizedRecentTurns),
            attachmentIds = ChatSyncMapper.activeAttachmentIds(historyWithUser, turnId),
            localDate = LocalDate.now().toString(),
            localDateTime = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")),
            realityContext = realityContext,
            settings = mapOf(
                "recentTurns" to normalizedRecentTurns.toString(),
                "contextBudget" to (if(contextBudget==0)0 else contextBudget.coerceAtLeast(1800)).toString(),
                "outputLength" to outputLength,
                "maxOutputTokens" to maxOutputTokens.coerceIn(64, 65536).toString(),
                "toolCallLimit" to com.elementeracoast.app.core.network.TurnToolPolicy.normalize(toolLimit()).toString()
            ) + (effort?.let { mapOf("reasoningEffort" to it) } ?: emptyMap()),
            crossWindow = crossWindow.toRemote(),
            stream = true,
            imageToolEnabled = imageEnabled,
            imageModelId = cache.profile()?.currentImageModel?.takeIf{imageEnabled}
        )
        api.streamChat(request).collect { event ->
            when (event) {
                is ApiStreamEvent.Meta -> {
                    actualModel = event.data.runCatching {
                        jsonObject["model"]?.jsonPrimitive?.content
                    }.getOrNull().orEmpty().ifBlank { actualModel }
                }
                is ApiStreamEvent.Delta -> {
                    content += event.text
                    emit(ChatProgress.Delta(event.text))
                }
                is ApiStreamEvent.FurnitureRuns -> {
                    furnitureRuns = runCatching {
                        json.decodeFromJsonElement(ListSerializer(RemoteFurnitureRun.serializer()), event.data)
                    }.getOrDefault(emptyList())
                }
                is ApiStreamEvent.DeskSlip -> {
                    deskSlip = runCatching {
                        json.decodeFromJsonElement(RemoteDeskSlip.serializer(), event.data)
                    }.getOrNull()
                    deskSlip?.webSearch?.takeIf { it.used }?.let { search ->
                        val sourceCount = search.resultsCount.coerceAtLeast(search.results.size)
                        ToolActivityBus.publish(
                            id = "web-search-$turnId",
                            text = if (sourceCount > 0) "网络搜索完成 · $sourceCount 个来源" else "网络搜索完成",
                            success = true
                        )
                    }
                }
                is ApiStreamEvent.Tool -> {
                    val obj = event.data.runCatching { jsonObject }.getOrNull()
                    val id = obj?.get("id")?.jsonPrimitive?.contentOrNull.orEmpty().ifBlank { "tool-$turnId-${System.nanoTime()}" }
                    val name = obj?.get("name")?.jsonPrimitive?.contentOrNull.orEmpty()
                    val ok = obj?.get("ok")?.jsonPrimitive?.booleanOrNull ?: true
                    ToolActivityBus.publish(id, friendlyToolActivity(name, ok), ok)
                }
                is ApiStreamEvent.Done -> {
                    finishReason = event.finishReason
                    done = true
                }
                is ApiStreamEvent.Error -> throw event.error
                is ApiStreamEvent.Usage -> Unit
            }
        }
        if (!done) throw CoastApiException(
            CoastApiErrorKind.Stream,
            "stream_incomplete",
            "回复流提前中断。"
        )
        val completed = if(mediaReserved) ChatSyncMapper.completeReservedAssistant(loadHistory(conversationId),turnId,userId,assistantVariantId,content,actualModel,finishReason,mergeFurnitureRuns(furnitureRuns,deskSlip),deskSlip)
        else ChatSyncMapper.appendAssistant(
            history = ChatSyncMapper.clearUserFailure(historyWithUser, turnId),
            turnId = turnId,
            content = content,
            modelId = actualModel,
            finishReason = finishReason,
            furnitureRuns = mergeFurnitureRuns(furnitureRuns, deskSlip),
            deskSlip = deskSlip,
            assistantVariantId = assistantVariantId
        )
        val saved = persistHistory(conversationId, completed)
        emit(ChatProgress.Completed(saved, actualModel, finishReason, deskSlip?.let(TurnDeskMapper::toUi)))
    }

    override fun failedHistory(
        historyWithUser: RemoteHistory,
        turnId: String,
        modelId: String,
        error: CoastApiException,
        partialContent: String
    ): RemoteHistory {
        val marked = ChatSyncMapper.markUserFailure(historyWithUser, turnId, "${error.type}: ${error.message}")
        return if (partialContent.isBlank()) marked else ChatSyncMapper.appendAssistant(
            history = marked,
            turnId = turnId,
            content = partialContent,
            modelId = modelId,
            finishReason = "error",
            errorDetail = "${error.type}: ${error.message}",
            assistantVariantId = ChatSyncMapper.nextAssistantVariantId(historyWithUser, turnId)
        )
    }

    override fun cancelledHistory(
        historyWithUser: RemoteHistory,
        turnId: String,
        modelId: String,
        partialContent: String
    ): RemoteHistory {
        val clean = ChatSyncMapper.clearUserFailure(historyWithUser, turnId)
        return if (partialContent.isBlank()) clean else ChatSyncMapper.appendAssistant(
            history = clean,
            turnId = turnId,
            content = partialContent,
            modelId = modelId,
            finishReason = "cancelled",
            assistantVariantId = ChatSyncMapper.nextAssistantVariantId(historyWithUser, turnId)
        )
    }

    override fun clearFailure(history: RemoteHistory, turnId: String): RemoteHistory =
        ChatSyncMapper.clearUserFailure(history, turnId)

    override fun cacheHistory(conversationId: String, history: RemoteHistory) = cacheReadback(conversationId, history)
}

internal fun CrossWindowRequest.toRemote(): RemoteCrossWindowRequest? {
    if (mode == CrossWindowMode.Off) return null
    return RemoteCrossWindowRequest(
        mode = mode.wireValue,
        messages = if (mode == CrossWindowMode.Manual) {
            messages.map { item -> RemoteCrossWindowMessageSelection(item.conversationId, item.messageId) }
        } else emptyList()
    )
}
