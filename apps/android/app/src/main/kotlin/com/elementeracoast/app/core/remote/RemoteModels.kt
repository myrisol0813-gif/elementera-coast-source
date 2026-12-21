package com.elementeracoast.app.core.remote

import com.elementeracoast.app.core.model.ConversationContextSettings
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class RemoteSessionInfo(
    val kind: String = "",
    @SerialName("issued_at") val issuedAt: String? = null,
    val persistence: String = "",
    @SerialName("expires_at") val expiresAtIso: String? = null
)

@Serializable
data class RemoteAccountInfo(
    val type: String = "",
    @SerialName("display_name") val displayName: String = ""
)

@Serializable
data class RemoteSessionResponse(
    val ok: Boolean = false,
    val authenticated: Boolean = false,
    @SerialName("expires_at") val legacyExpiresAt: Long = 0L,
    val session: RemoteSessionInfo = RemoteSessionInfo(),
    val account: RemoteAccountInfo = RemoteAccountInfo()
) {
    val expiresAt: Long
        get() = session.expiresAtIso
            ?.let { value -> runCatching { java.time.Instant.parse(value).epochSecond }.getOrNull() }
            ?.takeIf { it > 0L }
            ?: legacyExpiresAt
    val persistsUntilLogout: Boolean get() = session.persistence == "until_logout"
}

@Serializable
data class RemoteProfileResponse(val ok: Boolean = false, val profile: RemoteProfile = RemoteProfile())

@Serializable
data class RemoteProfile(
    @SerialName("assistant_avatar_dataurl") val assistantAvatarDataUrl: String = "",
    @SerialName("current_chat_model") val currentChatModel: String = "",
    @SerialName("current_image_model") val currentImageModel: String = "",
    @SerialName("model_box") val modelBox: RemoteModelBox = RemoteModelBox(),
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    @SerialName("updated_at") val updatedAt: Long? = null
)

@Serializable
data class RemoteModelBox(
    val chat: List<String> = emptyList(),
    val free: List<String> = emptyList(),
    val image: List<String> = emptyList()
)

@Serializable
data class RemoteDailyProfileResponse(
    val ok: Boolean = false,
    val profile: RemoteDailyProfile = RemoteDailyProfile()
)

@Serializable
data class RemoteDailyProfile(
    @SerialName("owner_avatar_dataurl") val ownerAvatarDataUrl: String = "",
    @SerialName("model_partner_avatar_dataurl") val modelPartnerAvatarDataUrl: String = "",
    @SerialName("moment_cover_dataurl") val momentCoverDataUrl: String = "",
    @SerialName("model_partner_display_name") val modelPartnerDisplayName: String = "模型伙伴",
    @SerialName("updated_at") val updatedAt: String? = null
)

@Serializable
data class RemoteConversation(
    val id: String,
    val title: String = "新聊天",
    @SerialName("room_type") val roomType: String = "main",
    @SerialName("created_at") val createdAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
    val source: String = "coast",
    @SerialName("source_window_id") val sourceWindowId: String? = null,
    @SerialName("deleted_at") val deletedAt: String? = null,
    @SerialName("title_manual") val titleManual: Boolean = false,
    @SerialName("title_generated_at") val titleGeneratedAt: String? = null,
    @SerialName("title_model_id") val titleModelId: String? = null
)

@Serializable
data class RemoteConversationListResponse(
    val ok: Boolean = false,
    val conversations: List<RemoteConversation> = emptyList()
)

@Serializable
data class RemoteConversationResponse(
    val ok: Boolean = false,
    val conversation: RemoteConversation
)

@Serializable
data class RemoteHistoryResponse(
    val ok: Boolean = false,
    val source: String = "",
    val history: RemoteHistory = RemoteHistory()
)

@Serializable
data class RemoteHistory(
    val version: Int = 4,
    @SerialName("updated_at") val updatedAt: String = "",
    @SerialName("context_settings") val contextSettings: ConversationContextSettings = ConversationContextSettings(),
    val turns: List<RemoteTurn> = emptyList(),
    @SerialName("conversation_id") val conversationId: String? = null,
    // Source database write clock, distinct from the history document clock.
    @SerialName("archive_storage_updated_at") val archiveStorageUpdatedAt: Long? = null,
    // Editing base supplied by the authoritative history response, not a local clock.
    @SerialName("history_revision") val historyRevision: String? = null
)

@Serializable
data class RemoteTurn(
    val id: String,
    @SerialName("turn_type") val turnType: String? = null,
    @SerialName("model_id") val modelId: String? = null,
    val user: RemoteUserBranch = RemoteUserBranch(),
    val assistant: RemoteAssistantBranches = RemoteAssistantBranches(),
    @SerialName("wake_activity_id") val wakeActivityId: String? = null
)

@Serializable
data class RemoteUserBranch(
    val active: Int = 0,
    val variants: List<RemoteVariant> = emptyList()
)

@Serializable
data class RemoteAssistantBranches(
    @SerialName("activeByUserVariant") val activeByUserVariant: Map<String, Int> = emptyMap(),
    @SerialName("variantsByUserVariant") val variantsByUserVariant: Map<String, List<RemoteVariant>> = emptyMap()
)


@Serializable
data class RemoteImageGeneration(
    @SerialName("message_id") val messageId: String,
    val provider: String,
    @SerialName("requested_model") val requestedModel: String,
    val prompt: String,
    @SerialName("reported_model") val reportedModel: String? = null,
    @SerialName("cost_usd") val costUsd: Double? = null
)

@Serializable
data class RemoteStickerDelivery(@SerialName("message_id") val messageId:String,@SerialName("sticker_id") val stickerId:String)

@Serializable
data class RemoteAttachment(
    val id: String,
    val type: String = "file",
    val name: String = "附件",
    val mime: String = "application/octet-stream",
    val size: Long = 0L,
    @SerialName("storage_key") val storageKey: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("image_generation") val imageGeneration: RemoteImageGeneration? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    @SerialName("sticker_delivery") val stickerDelivery: RemoteStickerDelivery? = null
)

@Serializable
data class RemoteAttachmentResponse(
    val ok: Boolean = false,
    val attachment: RemoteAttachment
)

@Serializable
data class RemoteReplySequence(val id:String,val index:Int)

@Serializable
data class RemoteRestHomeIntent(val cycle_id:String,val kind:String){
    fun valid()=cycle_id.matches(Regex("[A-Za-z0-9_.:-]{1,160}"))&&kind in setOf("visit","recall")
}

@Serializable
data class RemoteVariant(
    val id: String,
    val content: String = "",
    @SerialName("created_at") val createdAt: String = "",
    val liked: Boolean = false,
    val favorite: Boolean = false,
    val hidden: Boolean = false,
    @SerialName("model_id") val modelId: String? = null,
    @SerialName("finish_reason") val finishReason: String? = null,
    @SerialName("generation_source") val generationSource: String? = null,
    @SerialName("message_source") val messageSource: String? = null,
    @SerialName("display_author") val displayAuthor: String? = null,
    @SerialName("errorDetail") val errorDetail: String? = null,
    val attachments: List<RemoteAttachment> = emptyList(),
    @SerialName("furniture_runs") val furnitureRuns: List<RemoteFurnitureRun> = emptyList(),
    @SerialName("desk_slip") @Serializable(with = RemoteDeskSlipWireSerializer::class) val deskSlip: RemoteDeskSlip? = null,
    val usage: RemoteModelUsage? = null,
    @SerialName("model_echo") val modelEcho: RemoteModelMetadata? = null,
    @SerialName("input_type") val inputType: String? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    @SerialName("rest_home_intent") val restHomeIntent:RemoteRestHomeIntent?=null,
    @SerialName("source_model_label") val sourceModelLabel: String? = null,
    @SerialName("dogtalk_snapshot_id") val dogtalkSnapshotId: String? = null,
    @SerialName("archive_retained_desk_slip") val archiveRetainedDeskSlip: Boolean = false,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    @SerialName("reply_sequence") val replySequence: RemoteReplySequence? = null,
    @OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.NEVER)
    @SerialName("voice_ids") val voiceIds: List<String> = emptyList()
)

@Serializable
data class RemoteFurnitureRun(
    val id: String,
    @SerialName("tool_key") val toolKey: String = "",
    val label: String = "",
    val status: String = "success",
    val count: Int = 1,
    val items: List<RemoteFurnitureItem> = emptyList(),
    @SerialName("extra_count") val extraCount: Int = 0,
    @SerialName("error_type") val errorType: String? = null
)

@Serializable
data class RemoteFurnitureItem(val title: String = "", val kind: String = "")

@Serializable
data class RemoteChatMessage(val role: String, val content: String)

@Serializable
data class RemoteRealityBattery(
    val percent: Int,
    val charging: Boolean? = null
)

@Serializable
data class RemoteRealityLocation(
    val label: String = ""
)

@Serializable
data class RemoteRealityApp(
    val name: String = ""
)

@Serializable
data class RemoteRealityAppUsage(
    val name: String = "",
    val minutes: Int = 0
)

@Serializable
data class RemoteRealitySteps(
    val count: Int,
    val basis: String = ""
)

@Serializable
data class RemoteRealityContext(
    val timezone: String = "",
    val battery: RemoteRealityBattery? = null,
    val location: RemoteRealityLocation? = null,
    @SerialName("recent_app") val recentApp: RemoteRealityApp? = null,
    @SerialName("app_usage") val appUsage: List<RemoteRealityAppUsage> = emptyList(),
    val steps: RemoteRealitySteps? = null,
    val weather: RemoteRealityWeather? = null,
    @SerialName("foreground_input") val foregroundInput:RemoteForegroundInput?=null,
    val playback:RemotePlayback?=null
)

@Serializable
data class RemoteForegroundInput(val seconds:Int,@SerialName("conversation_id") val conversationId:String,@SerialName("turn_id") val turnId:String,@SerialName("user_variant_id") val userVariantId:String,val model:String){
    fun matches(cid:String,tid:String,uid:String,modelId:String)=seconds in 1..600&&cid.isNotBlank()&&tid.isNotBlank()&&uid.isNotBlank()&&modelId.isNotBlank()&&conversationId==cid&&turnId==tid&&userVariantId==uid&&model==modelId
}

@Serializable
data class RemoteRealityWeather(
    val city: String = "",
    val summary: String = ""
)

@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
@Serializable
data class RemoteChatRequest(
    @SerialName("conversation_id") val conversationId: String,
    @SerialName("source_turn_id") val sourceTurnId: String,
    @SerialName("message_id") val messageId: String = "",
    val model: String,
    val messages: List<RemoteChatMessage>,
    @SerialName("attachment_ids") val attachmentIds: List<String> = emptyList(),
    @SerialName("local_date") val localDate: String,
    @SerialName("local_datetime") val localDateTime: String,
    @SerialName("reality_context") val realityContext: RemoteRealityContext? = null,
    val settings: Map<String, String> = emptyMap(),
    @SerialName("cross_window") val crossWindow: RemoteCrossWindowRequest? = null,
    @kotlinx.serialization.EncodeDefault(kotlinx.serialization.EncodeDefault.Mode.ALWAYS)
    val stream: Boolean = true,
    @SerialName("client_info") val clientInfo: String = "native_android",
    @SerialName("image_tool_enabled") val imageToolEnabled: Boolean = false,
    @SerialName("image_model_id") val imageModelId: String? = null,
    @SerialName("reply_sequence_id") val replySequenceId:String?=null,
    @SerialName("user_variant_id") val userVariantId:String?=null,
    @SerialName("native_single_claim") val nativeSingleClaim:String?=null
)

@Serializable
data class RemoteLandingLetterRequest(
    @SerialName("conversation_id") val conversationId: String,
    val model: String,
    @SerialName("letter_text") val letterText: String,
    @SerialName("local_date") val localDate: String,
    @SerialName("local_datetime") val localDateTime: String,
    val settings: Map<String, String> = emptyMap(),
    @SerialName("client_info") val clientInfo: String = "native_android"
)

@Serializable
data class RemoteLandingLetterResponse(
    val ok: Boolean = false,
    val assistant: RemoteVariant? = null,
    val conversation: RemoteConversation? = null,
    val history: RemoteHistory? = null,
    val model: String = "",
    val usage: RemoteModelUsage? = null,
    @SerialName("finish_reason") val finishReason: String? = null
)

@Serializable
data class RemoteModelCatalogItem(
    val id: String,
    val name: String = "",
    @SerialName("reasoning_efforts") val reasoningEfforts: List<String> = emptyList()
)

@Serializable
data class RemoteModelGroups(
    @SerialName("openai_chat") val openAiChat: List<RemoteModelCatalogItem> = emptyList(),
    @SerialName("openai_image") val openAiImage: List<RemoteModelCatalogItem> = emptyList(),
    @SerialName("free_test") val freeTest: List<RemoteModelCatalogItem> = emptyList()
)

@Serializable
data class RemoteModelCatalogResponse(
    val ok: Boolean = false,
    val groups: RemoteModelGroups = RemoteModelGroups(),
    @SerialName("updated_at") val updatedAt: String = ""
)
