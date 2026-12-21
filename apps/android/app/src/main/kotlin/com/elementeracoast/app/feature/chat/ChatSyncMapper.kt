package com.elementeracoast.app.feature.chat

import com.elementeracoast.app.core.model.ChatAttachment
import com.elementeracoast.app.core.model.ChatMessage
import com.elementeracoast.app.core.model.FurnitureItem
import com.elementeracoast.app.core.model.FurnitureRun
import com.elementeracoast.app.core.model.MessageRole
import com.elementeracoast.app.core.remote.RemoteAssistantBranches
import com.elementeracoast.app.core.remote.RemoteAttachment
import com.elementeracoast.app.core.remote.RemoteChatMessage
import com.elementeracoast.app.core.remote.RemoteDeskSlip
import com.elementeracoast.app.core.remote.RemoteFurnitureRun
import com.elementeracoast.app.core.remote.RemoteHistory
import com.elementeracoast.app.core.remote.RemoteTurn
import com.elementeracoast.app.core.remote.RemoteUserBranch
import com.elementeracoast.app.core.remote.RemoteVariant
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

object ChatSyncMapper {
    data class AppendedUser(val history: RemoteHistory, val turnId: String)

    fun appendUser(history: RemoteHistory, text: String, attachments: List<ChatAttachment> = emptyList(),restHomeIntent:com.elementeracoast.app.core.remote.RemoteRestHomeIntent?=null): AppendedUser {
        val now = Instant.now().toString()
        val turnId = "turn_${UUID.randomUUID()}"
        val variant = RemoteVariant(
            id = "user_variant_${UUID.randomUUID()}",
            content = text,
            createdAt = now,
            attachments = attachments.map(::toRemoteAttachment),
            restHomeIntent = restHomeIntent?.also{require(it.valid())},
            displayAuthor = "屋主"
        )
        val turn = RemoteTurn(
            id = turnId,
            user = RemoteUserBranch(active = 0, variants = listOf(variant)),
            assistant = RemoteAssistantBranches(
                activeByUserVariant = mapOf("0" to 0),
                variantsByUserVariant = mapOf("0" to emptyList())
            )
        )
        return AppendedUser(
            history.copy(version = 4, updatedAt = now, turns = history.turns + turn),
            turnId
        )
    }

    /** A lost write receipt is resolved only by the exact canonical user version. */
    fun confirmsUserWrite(expected: AppendedUser, actual: RemoteHistory): Boolean {
        if (actual.conversationId != expected.history.conversationId) return false
        val source = expected.history.turns.firstOrNull { it.id == expected.turnId } ?: return false
        val stored = actual.turns.firstOrNull { it.id == expected.turnId } ?: return false
        val user = source.user.variants.getOrNull(source.user.active) ?: return false
        val confirmed = stored.user.variants.getOrNull(stored.user.active) ?: return false
        return source.user.active == stored.user.active && user.id == confirmed.id &&
            user.content == confirmed.content && user.attachments == confirmed.attachments &&
            user.restHomeIntent == confirmed.restHomeIntent
    }

    fun clearUserFailure(history: RemoteHistory, turnId: String): RemoteHistory = patchActiveUser(history, turnId) {
        it.copy(errorDetail = null)
    }

    fun markUserFailure(history: RemoteHistory, turnId: String, errorDetail: String): RemoteHistory = patchActiveUser(history, turnId) {
        it.copy(errorDetail = errorDetail.take(12000))
    }

    private fun patchActiveUser(
        history: RemoteHistory,
        turnId: String,
        transform: (RemoteVariant) -> RemoteVariant
    ): RemoteHistory {
        val turns = history.turns.map { turn ->
            if (turn.id != turnId || turn.user.variants.isEmpty()) return@map turn
            val active = turn.user.active.coerceIn(0, turn.user.variants.lastIndex)
            val variants = turn.user.variants.mapIndexed { index, variant ->
                if (index == active) transform(variant) else variant
            }
            turn.copy(user = turn.user.copy(variants = variants))
        }
        return history.copy(updatedAt = Instant.now().toString(), turns = turns)
    }

    /** Stable for one pending generation; changes when the branch already contains another assistant variant. */
    fun nextAssistantVariantId(history: RemoteHistory, turnId: String): String {
        val turn = history.turns.firstOrNull { it.id == turnId }
        val userIndex = turn?.user?.active?.coerceIn(0, (turn.user.variants.size - 1).coerceAtLeast(0)) ?: 0
        val existingCount = turn?.assistant?.variantsByUserVariant?.get(userIndex.toString()).orEmpty().size
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$turnId:$userIndex:$existingCount".toByteArray())
            .take(12)
            .joinToString("") { "%02x".format(it) }
        return "assistant_variant_native_$digest"
    }

    fun appendAssistant(
        history: RemoteHistory,
        turnId: String,
        content: String,
        modelId: String,
        finishReason: String,
        errorDetail: String = "",
        furnitureRuns: List<RemoteFurnitureRun> = emptyList(),
        deskSlip: RemoteDeskSlip? = null,
        assistantVariantId: String = nextAssistantVariantId(history, turnId),
        modelEcho: com.elementeracoast.app.core.remote.RemoteModelMetadata? = null
    ): RemoteHistory {
        val turns = history.turns.map { turn ->
            if (turn.id != turnId) return@map turn
            val userIndex = turn.user.active.coerceIn(0, (turn.user.variants.size - 1).coerceAtLeast(0))
            val key = userIndex.toString()
            val list = turn.assistant.variantsByUserVariant[key].orEmpty() + RemoteVariant(
                id = assistantVariantId,
                content = content,
                createdAt = Instant.now().toString(),
                modelId = modelId,
                finishReason = finishReason,
                generationSource = "chat",
                errorDetail = errorDetail.ifBlank { null },
                furnitureRuns = furnitureRuns,
                deskSlip = deskSlip,
                usage = modelEcho?.usage,
                modelEcho = modelEcho?.copy(usage=null)
            )
            turn.copy(
                assistant = turn.assistant.copy(
                    activeByUserVariant = turn.assistant.activeByUserVariant + (key to list.lastIndex),
                    variantsByUserVariant = turn.assistant.variantsByUserVariant + (key to list)
                )
            )
        }
        return history.copy(updatedAt = Instant.now().toString(), turns = turns)
    }

    /** Complete the exact persisted image-capable reply without creating a new
     * variant or copying the generated attachment to a different user branch. */
    fun completeReservedAssistant(history: RemoteHistory, turnId: String, userId: String, messageId: String,
        content: String, modelId: String, reason: String, runs: List<RemoteFurnitureRun> = emptyList(),
        desk: RemoteDeskSlip? = null, error: String? = null,
        echo: com.elementeracoast.app.core.remote.RemoteModelMetadata? = null): RemoteHistory {
        val turn=history.turns.firstOrNull{it.id==turnId}?:error("原轮次已不存在")
        val key=turn.user.variants.indexOfFirst{it.id==userId}.also{require(it>=0)}.toString()
        val branch=turn.assistant.variantsByUserVariant[key].orEmpty()
        require(branch.count{it.id==messageId}==1){"原回复版本已不存在"}
        val original=branch.first{it.id==messageId}
        require(original.finishReason!="image_pending"){"图像仍在生成，未覆盖"}
        val updated=original.copy(content=content,modelId=modelId,finishReason=reason,errorDetail=error,
            furnitureRuns=runs,deskSlip=desk,usage=echo?.usage?:original.usage,modelEcho=echo?.copy(usage=null)?:original.modelEcho)
        val next=turn.copy(assistant=turn.assistant.copy(variantsByUserVariant=turn.assistant.variantsByUserVariant+(key to branch.map{if(it.id==messageId)updated else it})))
        return history.copy(updatedAt=Instant.now().toString(),turns=history.turns.map{if(it.id==turnId)next else it})
    }

    /** A tool may have inserted the exact current reply during inference.
     * Adopt only that change, never a different branch or unrelated revision. */
    fun finishMediaCapableReply(base:RemoteHistory,fresh:RemoteHistory,turnId:String,userId:String,messageId:String,
        content:String,modelId:String,reason:String,runs:List<RemoteFurnitureRun> = emptyList(),desk:RemoteDeskSlip?=null,
        echo:com.elementeracoast.app.core.remote.RemoteModelMetadata?=null):RemoteHistory {
        fun conflict():Nothing=throw com.elementeracoast.app.core.network.CoastApiException(
            com.elementeracoast.app.core.network.CoastApiErrorKind.Request,"history_changed","聊天记录已变化；未覆盖原记录。",409)
        val before=base.turns.firstOrNull{it.id==turnId}?:conflict()
        val after=fresh.turns.firstOrNull{it.id==turnId}?:conflict()
        val i=after.user.active
        if(after.user.variants.getOrNull(i)?.id!=userId||before.user.active!=i)conflict()
        val key=i.toString()
        val list=after.assistant.variantsByUserVariant[key].orEmpty()
        val slot=list.singleOrNull{it.id==messageId}
        if(slot!=null&&(list.lastOrNull()?.id!=messageId||slot.hidden||slot.content.isNotBlank()||slot.finishReason !in setOf("image_saved","sticker_saved","image_failed")||slot.attachments.any{it.imageGeneration?.messageId!=messageId&&it.stickerDelivery?.messageId!=messageId}))conflict()
        val stripped=if(slot==null)fresh else fresh.copy(turns=fresh.turns.map{t->if(t.id!=turnId)t else t.copy(assistant=t.assistant.copy(
            variantsByUserVariant=t.assistant.variantsByUserVariant+(key to list.dropLast(1)),
            activeByUserVariant=before.assistant.activeByUserVariant))})
        fun comparable(h:RemoteHistory)=clearUserFailure(h,turnId).copy(updatedAt="",historyRevision=null,archiveStorageUpdatedAt=null,conversationId=null)
        if(comparable(base)!=comparable(stripped))conflict()
        val clean=clearUserFailure(fresh,turnId)
        return if(slot!=null)completeReservedAssistant(clean,turnId,userId,messageId,content,modelId,reason,runs,desk,echo=echo)
        else appendAssistant(clean,turnId,content,modelId,reason,furnitureRuns=runs,deskSlip=desk,assistantVariantId=messageId,modelEcho=echo)
    }

    fun contextMessages(history: RemoteHistory, targetTurnId: String, recentTurns: Int): List<RemoteChatMessage> {
        val rounds = mutableListOf<List<RemoteChatMessage>>()
        var grouped = false
        for (turn in history.turns) {
            val messages = buildList {
                val userIndex = turn.user.active.coerceIn(0, (turn.user.variants.size - 1).coerceAtLeast(0))
                val user = turn.user.variants.getOrNull(userIndex)
                if (user != null && !user.hidden && (user.content.isNotBlank() || user.attachments.isNotEmpty())) {
                    val body = user.content.ifBlank { "请查看本轮附件。" }
                    add(RemoteChatMessage(
                        "user",
                        if (user.messageSource == "official_mcp") "[来源：官端 ChatGPT / official_mcp]\n$body" else body
                    ))
                }
                if (turn.id != targetTurnId) {
                    val key = userIndex.toString()
                    val assistants = turn.assistant.variantsByUserVariant[key].orEmpty()
                    val assistantIndex = (turn.assistant.activeByUserVariant[key] ?: 0)
                        .coerceIn(0, (assistants.size - 1).coerceAtLeast(0))
                    val group = ReplySequence.selectedGroup(assistants, assistantIndex)
                    if (group.size > 1) grouped = true
                    for (assistant in group) {
                        if (assistant.content.isNotBlank()) add(RemoteChatMessage("assistant", assistant.content))
                    }
                }
            }
            rounds.add(messages)
            if (turn.id == targetTurnId) break
        }
        val requestedMessages = recentTurns.coerceAtLeast(1).toLong() * 2L
        val all = rounds.flatten()
        val recent = if (grouped) {
            rounds.takeLast(recentTurns.coerceAtLeast(1)).flatten().toMutableList()
        } else if (requestedMessages >= all.size.toLong()) {
            all.toMutableList()
        } else {
            all.takeLast(requestedMessages.toInt()).toMutableList()
        }
        while (recent.firstOrNull()?.role == "assistant") recent.removeAt(0)
        return recent
    }

    fun toUi(history: RemoteHistory): List<ChatMessage> = buildList {
        history.turns.forEach { turn ->
            val userVariants = turn.user.variants
            val userIndex = turn.user.active.coerceIn(0, (userVariants.size - 1).coerceAtLeast(0))
            val user = userVariants.getOrNull(userIndex)
            if (user != null && !user.hidden) {
                add(
                    ChatMessage(
                        id = stableLong("user:${turn.id}"),
                        role = MessageRole.User,
                        text = user.content,
                        turnId = turn.id,
                        remoteVariantId = user.id,
                        messageSource = user.messageSource,
                        displayAuthor = user.displayAuthor,
                        errorDetail = user.errorDetail,
                        variantIndex = userIndex,
                        variantCount = userVariants.size.coerceAtLeast(1),
                        variants = userVariants.map { it.content },
                        createdAtLabel = user.createdAt,
                        attachments = user.attachments.map(::toChatAttachment)
                    )
                )
            }
            val key = userIndex.toString()
            val assistants = turn.assistant.variantsByUserVariant[key].orEmpty()
            val assistantIndex = (turn.assistant.activeByUserVariant[key] ?: 0)
                .coerceIn(0, (assistants.size - 1).coerceAtLeast(0))
            val selected = assistants.getOrNull(assistantIndex)
            val alternatives=ReplySequence.alternatives(assistants)
            val alternativeIndex=alternatives.indexOfFirst{selected in it.messages}
            val group=alternatives.getOrNull(alternativeIndex)?.messages.orEmpty()
            group.forEachIndexed { index, assistant ->
                val tail=index==group.lastIndex
                add(
                    ChatMessage(
                        id = if (assistant.replySequence != null) stableLong("assistant:${turn.id}:$key:${assistant.id}") else stableLong("assistant:${turn.id}:$key"),
                        role = MessageRole.Assistant,
                        text = assistant.content.ifBlank{when(assistant.finishReason){"image_pending"->"正在绘制图片 · 重新打开窗口查看结果";"image_tool_ready"->"等待回复 · 重新打开窗口查看结果";else->""}},
                        turnId = turn.id,
                        remoteVariantId = assistant.id,
                        modelId = assistant.modelId,
                        generationSource = assistant.generationSource,
                        messageSource = assistant.messageSource,
                        displayAuthor = assistant.displayAuthor,
                        liked = assistant.liked,
                        favorite = assistant.favorite,
                        errorDetail = assistant.errorDetail,
                        variantIndex = alternativeIndex,
                        variantCount = alternatives.size.coerceAtLeast(1),
                        variants = alternatives.map { choice -> choice.messages.joinToString("\n\n"){it.content} },
                        createdAtLabel = assistant.createdAt,
                        attachments = assistant.attachments.map(::toChatAttachment),
                        furnitureRuns = assistant.furnitureRuns.map(::toFurnitureRun),
                        deskReceipt = assistant.deskSlip?.let(TurnDeskMapper::toUi),
                        replyGroupTail = tail,
                        stickerDisplaySize = history.contextSettings.stickerDisplaySize
                    )
                )
            }
        }
    }

    fun activeAttachmentIds(history: RemoteHistory, turnId: String): List<String> {
        val turn = history.turns.firstOrNull { it.id == turnId } ?: return emptyList()
        val userIndex = turn.user.active.coerceIn(0, (turn.user.variants.size - 1).coerceAtLeast(0))
        return turn.user.variants.getOrNull(userIndex)?.attachments.orEmpty().map { it.id }.filter(String::isNotBlank)
    }

    private fun toRemoteAttachment(value: ChatAttachment): RemoteAttachment = RemoteAttachment(
        id = value.id,
        type = value.type,
        name = value.name,
        mime = value.mime,
        size = value.size,
        storageKey = value.storageKey,
        createdAt = value.createdAt
    )

    private fun toChatAttachment(value: RemoteAttachment): ChatAttachment = ChatAttachment(
        id = value.id,
        type = value.type,
        name = value.name,
        mime = value.mime,
        size = value.size,
        storageKey = value.storageKey,
        createdAt = value.createdAt,
        isSticker = value.stickerDelivery != null
    )

    /** Ephemeral preview only, sharing the exact identity of the future saved
     * bubble. This never changes canonical history or writes a placeholder. */
    internal fun replyRunPreview(history:RemoteHistory,turnId:String,userId:String,sequenceId:String,messageId:String,index:Int,modelId:String,partial:String):List<ChatMessage>{
        val turn=history.turns.single{it.id==turnId}
        val key=turn.user.active.toString()
        require(turn.user.variants[turn.user.active].id==userId)
        val list=turn.assistant.variantsByUserVariant[key].orEmpty()
        require(list.size<20&&list.none{it.id==messageId}&&list.count{it.replySequence?.id==sequenceId}==index)
        val preview=RemoteVariant(id=messageId,content=partial,modelId=modelId,generationSource="chat",
            replySequence=com.elementeracoast.app.core.remote.RemoteReplySequence(sequenceId,index))
        val changed=turn.copy(assistant=turn.assistant.copy(
            variantsByUserVariant=turn.assistant.variantsByUserVariant+(key to (list+preview)),
            activeByUserVariant=turn.assistant.activeByUserVariant+(key to list.size)))
        return toUi(history.copy(turns=history.turns.map{if(it.id==turnId)changed else it}))
    }

    fun streamingAssistant(turnId: String, modelId: String, partialContent: String): ChatMessage = ChatMessage(
        id = streamingMessageId(turnId),
        role = MessageRole.Assistant,
        text = partialContent,
        turnId = turnId,
        modelId = modelId,
        generationSource = "chat"
    )

    fun streamingMessageId(turnId: String): Long = stableLong("stream:$turnId")

    private fun toFurnitureRun(value: RemoteFurnitureRun): FurnitureRun = FurnitureRun(
        actionId = value.id,
        actionKey = value.toolKey,
        label = value.label,
        success = value.status != "error",
        count = value.count,
        items = value.items.map { FurnitureItem(it.title, it.kind) },
        extraCount = value.extraCount,
        errorType = value.errorType.orEmpty()
    )

    private fun stableLong(value: String): Long {
        val bytes = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
        var result = 0L
        repeat(8) { index -> result = (result shl 8) or (bytes[index].toLong() and 0xffL) }
        return result and Long.MAX_VALUE
    }
}
