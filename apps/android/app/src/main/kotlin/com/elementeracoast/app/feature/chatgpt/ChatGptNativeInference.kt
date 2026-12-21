package com.elementeracoast.app.feature.chatgpt

import com.elementeracoast.app.core.network.CoastApiClient
import com.elementeracoast.app.core.network.CoastApiErrorKind
import com.elementeracoast.app.core.network.CoastApiException
import com.elementeracoast.app.core.remote.RemoteChatRequest
import com.elementeracoast.app.core.remote.RemoteDeskSlip
import com.elementeracoast.app.core.remote.RemoteFurnitureRun
import com.elementeracoast.app.core.remote.RemoteNativeChatContext
import com.elementeracoast.app.core.remote.RemoteNativeToolResult
import com.elementeracoast.app.core.network.TurnToolPolicy
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

internal sealed interface NativeChatEvent {
    data class Delta(val text: String) : NativeChatEvent
    data class Tool(val id: String, val name: String, val ok: Boolean) : NativeChatEvent
    data class Completed(
        val text: String,
        val usage: NativeChatUsage,
        val deskSlip: RemoteDeskSlip,
        val furnitureRuns: List<RemoteFurnitureRun>,
        val requestedReasoningEffort: String? = null,
        val returnedReasoningEffort: String? = null,
        val ordinaryToolCalls: Int = 0,
        val continueRequested: Boolean = false,
        val sequenceStopReason: String? = null
    ) : NativeChatEvent
}

/**
 * Read instruction strings only from system/developer messages. User content can be
 * a multimodal array (text + image); calling jsonPrimitive on it throws.
 */
internal fun nativeSystemInstructions(messages: List<JsonElement>): String =
    messages.mapNotNull { message ->
        val obj = message as? JsonObject ?: return@mapNotNull null
        val role = (obj["role"] as? JsonPrimitive)?.contentOrNull
        if (role !in listOf("system", "developer")) return@mapNotNull null
        (obj["content"] as? JsonPrimitive)?.contentOrNull
    }.joinToString("\n\n")

/** Convert the Coast message-parts contract to Responses input without dropping images. */
internal fun normalizeNativeInput(obj: JsonObject): JsonObject {
    val content = obj["content"]
    if (content !is JsonArray) return obj
    return buildJsonObject {
        put("role", obj["role"] ?: JsonPrimitive("user"))
        put("content", buildJsonArray {
            content.forEach { part ->
                val item = part as? JsonObject ?: throw CoastApiException(
                    CoastApiErrorKind.Request, "unsupported_native_input",
                    "图片或文字附件结构不完整。"
                )
                when ((item["type"] as? JsonPrimitive)?.contentOrNull) {
                    "text" -> add(buildJsonObject {
                        put("type", "input_text")
                        put("text", (item["text"] as? JsonPrimitive)?.contentOrNull.orEmpty())
                    })
                    "image_url" -> {
                        val url = ((item["image_url"] as? JsonObject)?.get("url") as? JsonPrimitive)
                            ?.contentOrNull.orEmpty()
                        if (!url.startsWith("data:image/") && !url.startsWith("https://")) {
                            throw CoastApiException(CoastApiErrorKind.Request,
                                "unsupported_native_image_url", "图片附件缺少有效的图像地址。")
                        }
                        add(buildJsonObject { put("type", "input_image"); put("image_url", url) })
                    }
                    else -> throw CoastApiException(
                        CoastApiErrorKind.Request, "unsupported_native_input",
                        "此附件格式不被当前 ChatGPT 模型接受。"
                    )
                }
            }
        })
    }
}

/** Keep trusted image readback outside the function-call output. */
internal fun nativeSavedImageContinuation(name:String,result:RemoteNativeToolResult):Pair<Boolean,List<JsonObject>> {
    if(name !in setOf("image_generate","sticker_send")||!result.ok)return false to emptyList()
    val receipt=runCatching{Json.parseToJsonElement(result.output).jsonObject}.getOrNull()
    if(receipt?.get("ok")?.jsonPrimitive?.booleanOrNull!=true||receipt["status"]?.jsonPrimitive?.contentOrNull!="saved")return false to emptyList()
    return true to if(name=="image_generate")result.privateContinuation.take(1).map(::normalizeNativeInput)else emptyList()
}

internal data class NativeCoastToolCall(val callId: String, val name: String)

/** The namespace remains attached to every replayed tool result in stateless Responses turns. */
internal fun parseNativeCoastToolCall(tool: JsonObject): NativeCoastToolCall {
    val namespace = tool["namespace"]?.jsonPrimitive?.contentOrNull
    val rawName = tool["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
    val name = rawName.removePrefix("coast.")
    val callId = tool["call_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
    if ((namespace != null && namespace != "coast") || callId.isBlank() || name.isBlank()) {
        throw CoastApiException(CoastApiErrorKind.Decode, "invalid_tool_call", "ChatGPT 工具调用信息不完整或不属于当前 Coast 工具清单。")
    }
    return NativeCoastToolCall(callId, name)
}

internal fun nativeCoastToolOutput(call: NativeCoastToolCall, output: String): JsonObject = buildJsonObject {
    put("type", "function_call_output")
    put("call_id", call.callId)
    put("name", call.name)
    put("namespace", "coast")
    put("output", output)
}

/**
 * The completed Responses payload is the authoritative source of message text and tool calls.
 * Some successful streams omit output_text.delta events even though the final message has text.
 */
internal data class NativeResponseOutput(
    val items: JsonArray,
    val toolCalls: List<JsonObject>,
    val finalText: String,
    val hasReasoning: Boolean
)

/**
 * A completed Responses event is not guaranteed to repeat its output list. Capture full
 * output_item.done frames, which include completed function arguments, as a fallback.
 */
internal fun readNativeResponseOutput(
    response: JsonObject,
    streamedItems: Map<Int, JsonObject> = emptyMap()
): NativeResponseOutput {
    val finalItems = response["output"] as? JsonArray
    val items = if (finalItems != null && finalItems.isNotEmpty()) finalItems
        else JsonArray(streamedItems.toSortedMap().values.toList())
    val objects = items.mapNotNull { it as? JsonObject }
    val toolCalls = objects.filter { it["type"]?.jsonPrimitive?.contentOrNull == "function_call" }
    val finalText = objects
        .filter { it["type"]?.jsonPrimitive?.contentOrNull == "message" }
        .flatMap { (it["content"] as? JsonArray)?.toList().orEmpty() }
        .mapNotNull { it as? JsonObject }
        .filter { it["type"]?.jsonPrimitive?.contentOrNull == "output_text" }
        .joinToString("") { it["text"]?.jsonPrimitive?.contentOrNull.orEmpty() }
    return NativeResponseOutput(
        items, toolCalls, finalText,
        objects.any { it["type"]?.jsonPrimitive?.contentOrNull == "reasoning" }
    )
}

/** Never emit a duplicate of text that was already streamed to the UI. */
internal fun missingNativeFinalText(streamed: String, finalText: String): String =
    if (finalText.startsWith(streamed)) finalText.drop(streamed.length) else ""

/** Ignore partial output_item.added frames: only done frames are safe to execute. */
internal fun completedNativeStreamItem(event: JsonObject): Pair<Int, JsonObject>? {
    if (event["type"]?.jsonPrimitive?.contentOrNull != "response.output_item.done") return null
    val index = event["output_index"]?.jsonPrimitive?.intOrNull ?: return null
    val item = event["item"] as? JsonObject ?: return null
    if (item["status"]?.jsonPrimitive?.contentOrNull == "incomplete") return null
    return index to item
}

/** Only structural, provider-supplied metadata is exposed in errors; never content or args. */
internal fun nativeOutputKinds(output: NativeResponseOutput): String =
    output.items.mapNotNull { (it as? JsonObject)?.get("type")?.jsonPrimitive?.contentOrNull }
        .map { kind -> when (kind) {
            "message", "function_call", "reasoning", "program", "program_output",
            "tool_search_call", "tool_search_output" -> kind
            else -> "other"
        } }.distinct().take(6).joinToString(",").ifBlank { "none" }

/**
 * Hosted search is opt-in per user query. Never inject a hosted search into ordinary
 * requests for models whose account policy may not allow it.
 */
internal fun requestsNativeWebSearch(userText: String): Boolean =
    Regex(
        "联网|上网.{0,5}(搜|查|找)|网上.{0,5}(搜|查|找)|网页搜索|搜索网页|网络搜索|搜索新闻|搜索最新|搜索一下|搜一下|帮我搜索|帮我搜|search the web|web search",
        RegexOption.IGNORE_CASE
    ).containsMatchIn(userText)

/** Preserve provider-supplied URL citations without showing internal tool arguments. */
internal fun nativeWebSearchSources(output: NativeResponseOutput): List<String> {
    val sources = mutableListOf<String>()
    val objects = output.items.mapNotNull { it as? JsonObject }
    objects.forEach { item ->
        when (item["type"]?.jsonPrimitive?.contentOrNull) {
            "message" -> (item["content"] as? JsonArray).orEmpty().forEach { content ->
                val body = content as? JsonObject ?: return@forEach
                (body["annotations"] as? JsonArray).orEmpty().forEach { annotation ->
                    val obj = annotation as? JsonObject ?: return@forEach
                    obj["url"]?.jsonPrimitive?.contentOrNull?.let(sources::add)
                }
            }
            "web_search_call" -> {
                val action = item["action"] as? JsonObject
                (action?.get("sources") as? JsonArray).orEmpty().forEach { source ->
                    val obj = source as? JsonObject ?: return@forEach
                    obj["url"]?.jsonPrimitive?.contentOrNull?.let(sources::add)
                }
            }
        }
    }
    return sources.mapNotNull { raw ->
        runCatching {
            val uri = java.net.URI(raw)
            if (uri.scheme !in listOf("https", "http") || uri.host.isNullOrBlank()) null
            else raw.take(1400)
        }.getOrNull()
    }.distinct().take(6)
}

internal fun nativeVisionCount(input: JsonArray): Int =
    input.sumOf { message ->
        val body = (message as? JsonObject)?.get("content") as? JsonArray
        body.orEmpty().count { (it as? JsonObject)?.get("type")?.jsonPrimitive?.contentOrNull == "input_image" }
    }

/** A strictly structural failure report: never surface exception messages or raw model payloads. */
internal fun diagnoseNativeInferenceFailure(
    error: Exception, stage: String, imageCount: Int, requestCharsK: Int
): CoastApiException {
    val failure = when (error) {
        is java.net.SocketTimeoutException -> "timeout"
        is java.net.UnknownHostException -> "dns"
        is javax.net.ssl.SSLException -> "tls"
        is java.io.EOFException -> "connection_closed"
        is java.net.SocketException -> "connection"
        is java.io.IOException -> "io"
        else -> "processing"
    }
    val description = when (failure) {
        "timeout" -> "请求等待超时"
        "dns" -> "域名解析失败"
        "tls" -> "安全连接失败"
        "connection_closed" -> "连接提前断开"
        "connection", "io" -> "网络传输失败"
        else -> "处理模型数据时发生异常"
    }
    val validStage = stage.takeIf { it in setOf(
        "authorization", "input_preparation", "openai_request",
        "openai_response", "openai_stream", "output_processing", "coast_tool_execution"
    ) } ?: "unknown"
    return CoastApiException(
        if (error is java.io.IOException) CoastApiErrorKind.Network else CoastApiErrorKind.Decode,
        "chatgpt_plan_${failure}_${validStage}",
        "ChatGPT ${description}（阶段=${validStage}；图片数=${imageCount.coerceAtLeast(0)}；请求长度约=${requestCharsK.coerceAtLeast(0)}K字符）。未传输私密错误细节。",
        cause = error
    )
}

/** A plan route has no enforceable output cap: stop before another request
 * when a complete upstream usage receipt is absent or the soft budget is spent. */
internal data class NativePlanSequence(val mayContinue:Boolean,val toolBudget:Int,val tokenBudget:Int){
    init{require(toolBudget in 0..128 && tokenBudget in 1..1000000)}
    fun canRequest(usage:NativeChatUsage)=usage.reported&&usage.input>=0&&usage.output>=0&&
        usage.input<tokenBudget.toLong()&&usage.output<tokenBudget.toLong()-usage.input
}
internal fun nativeSequenceUsageComplete(usage:JsonObject?):Boolean {
    val input=(usage?.get("input_tokens") as? JsonPrimitive)?.takeUnless{it.isString}?.longOrNull
    val output=(usage?.get("output_tokens") as? JsonPrimitive)?.takeUnless{it.isString}?.longOrNull
    return input!=null&&output!=null&&input>=0&&output>=0&&input<=Long.MAX_VALUE-output
}
internal fun addNativeSequenceUsage(previous:NativeChatUsage,raw:JsonObject?):NativeChatUsage {
    if(!previous.reported||!nativeSequenceUsageComplete(raw))return previous.copy(reported=false)
    return runCatching{
        val value=requireNotNull(raw)
        val input=value.getValue("input_tokens").jsonPrimitive.long
        val output=value.getValue("output_tokens").jsonPrimitive.long
        val cached=((value["input_tokens_details"] as? JsonObject)?.get("cached_tokens") as? JsonPrimitive)?.longOrNull?.coerceIn(0,input)?:0
        val next=NativeChatUsage(Math.addExact(previous.input,input),Math.addExact(previous.cached,cached),Math.addExact(previous.output,output),true)
        Math.addExact(next.input,next.output)
        next
    }.getOrElse{previous.copy(reported=false)}
}
internal fun nativeContinueArgumentsValid(arguments:String):Boolean =
    runCatching{Json.parseToJsonElement(arguments).jsonObject.isEmpty()}.getOrDefault(false)
private fun nativeContinueTool()=buildJsonObject{
    put("type","function");put("name","continue_reply")
    put("description","仅当确实希望当前回复保存后再独立生成一条时调用。不调用即结束。")
    putJsonObject("parameters"){put("type","object");putJsonObject("properties"){};put("additionalProperties",false)}
    put("strict",false)
}

internal data class NativeChatUsage(
    val input: Long = 0,
    val cached: Long = 0,
    val output: Long = 0,
    val reported: Boolean = false
)

/** All inference is local-to-OpenAI; Coast receives neither OAuth access nor refresh tokens. */
internal class ChatGptNativeInference(
    private val accessToken: suspend ()->String,
    private val coast: CoastApiClient?,
    client: OkHttpClient = OkHttpClient()
) {
    constructor(account:ChatGptPlanRepository,coast:CoastApiClient,client:OkHttpClient=OkHttpClient()):this({account.accessTokenForInference()},coast,client)
    private val http = client.newBuilder().readTimeout(120, TimeUnit.SECONDS).build()
    private val json = Json { ignoreUnknownKeys = true }

    fun stream(
        model: String,
        request: RemoteChatRequest,
        prepared: RemoteNativeChatContext,
        reasoningEffort: String? = null,
        sequence: NativePlanSequence? = null,
        localTool: ((String,String,String)->RemoteNativeToolResult)? = null
    ): Flow<NativeChatEvent> = callbackFlow {
        val activeCall = AtomicReference<Call?>()
        val job = launch(Dispatchers.IO) {
            var stage = "authorization"
            var imageCount = 0
            var requestKiB = 0
            try {
                val access = accessToken()
                stage = "input_preparation"
                val voiceToolAvailable = prepared.tools.any { item ->
                    (item as? JsonObject)?.get("name")?.jsonPrimitive?.contentOrNull == "voice_create"
                }
                val instructions = nativeSystemInstructions(prepared.modelMessages) +
                    if (voiceToolAvailable) "\\n用户明确要求合成或留存语音时，使用 coast.voice_create 工具。没有成功的真实工具结果时，不得声称已生成语音，不得编造音频 URL 或输出占位变量。" else ""
                var generatedImageSaved=false
                val history = mutableListOf<JsonElement>()
                prepared.modelMessages.forEach { message ->
                    val obj = message.jsonObject
                    if (obj["role"]?.jsonPrimitive?.contentOrNull !in listOf("system", "developer")) {
                        history.add(normalizeNativeInput(obj))
                    }
                }
                imageCount = nativeVisionCount(JsonArray(history))
                // Evaluate the user's real message, not a rewritten/assembled model context item.
                val searchEnabled = sequence == null && (request.messages.lastOrNull()
                    ?.takeIf { it.role == "user" }
                    ?.content?.let(::requestsNativeWebSearch) ?: false)
                val searchSources = linkedSetOf<String>()
                var didSearch = false
                var returnedReasoningEffort: String? = null
                val text = StringBuilder()
                val runs = mutableListOf<RemoteFurnitureRun>()
                var desk = prepared.deskSlip
                var usageTotal = NativeChatUsage(reported=sequence!=null)
                var callsMade = 0
                var controlSeen = false
                var wantsMore = false
                val normalLimit = minOf(TurnToolPolicy.normalize(request.settings["toolCallLimit"]?.toIntOrNull()), (prepared.limitations?.maxToolsPerTurn ?: 12).coerceIn(1,TurnToolPolicy.MAX_CALLS))
                val toolLimit = if(sequence==null) normalLimit else minOf(normalLimit,sequence.toolBudget)
                val maxRounds = toolLimit + if(sequence?.mayContinue==true) 1 else 0
                for (round in 0..maxRounds) {
                    val finalOnly = if(sequence==null) TurnToolPolicy.finalOnly(round,callsMade,toolLimit) else round==maxRounds
                    val exposed = if(sequence==null) prepared.tools else JsonArray(
                        (if(!finalOnly&&callsMade<toolLimit) prepared.tools else emptyList()) +
                        (if(!finalOnly&&sequence.mayContinue&&!controlSeen) listOf(nativeContinueTool()) else emptyList())
                    )
                    val body = buildJsonObject {
                        put("model", model)
                        put("input", JsonArray(history))
                        put("store", false)
                        put("stream", true)
                        if (reasoningEffort != null) put("reasoning", buildJsonObject {
                            put("effort", reasoningEffort)
                        })
                        // Preserve stateless reasoning across tool-call continuation on older Responses backends.
                        put("include", buildJsonArray { add("reasoning.encrypted_content") })
                        val sequenceNote=if(sequence!=null) "\n本次属于真实连续回复的一条。只有确实需要另一条独立回复才使用 continue_reply；本条仍须正常完成。套餐 token 为软预算。供应商托管搜索在连续回复中暂未开放；若有前端联网工具可按授权调用，否则不得声称已搜索。" else ""
                        if (instructions.isNotBlank() || finalOnly || sequence!=null) put("instructions", instructions + sequenceNote + if (finalOnly) "\n本轮工具额度已结束。仅根据已取得的结果正常完成正文，不再调用工具。" else "")
                        // A direct request to search must use search, not merely offer it as optional.
                        // Force only the provider-hosted tool; this never selects Coast write tools.
                        if (searchEnabled && round == 0) put("tool_choice", buildJsonObject {
                            put("type", "web_search")
                        })
                        if (!finalOnly && (exposed.isNotEmpty() || searchEnabled)) put("tools", buildJsonArray {
                            if (exposed.isNotEmpty()) add(buildJsonObject {
                                put("type", "namespace")
                                put("name", "coast")
                                put("description", "前端授权工具：记忆、日记、日历、书房、语音生成和开发工具。语音创建请使用 voice_create，未执行不能声称完成。")
                                put("tools", JsonArray(exposed.map{ item ->
                                    val tool=item.jsonObject
                                    if(tool["type"]?.jsonPrimitive?.contentOrNull=="function") JsonObject(tool+("strict" to JsonPrimitive(false))) else tool
                                }))
                            })
                            if (searchEnabled) add(buildJsonObject { put("type", "web_search") })
                        })
                    }
                    val payload = body.toString()
                    requestKiB = payload.length / 1024 // character count only; no private content logged
                    stage = "openai_request"
                    val call = http.newCall(Request.Builder()
                        .url("https://api.openai.com/v1/responses")
                        .header("Authorization", "Bearer " + access)
                        .header("Accept", "text/event-stream")
                        .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                        .build())
                    activeCall.set(call)
                    var completed: JsonObject? = null
                    val streamedItems = mutableMapOf<Int, JsonObject>()
                    val roundText = StringBuilder()
                    call.execute().use { response ->
                        stage = "openai_response"
                        if (!response.isSuccessful) throw CoastApiException(
                            CoastApiErrorKind.Model,
                            "chatgpt_plan_http_" + response.code,
                            (if (round > 0) "ChatGPT 接收工具结果后无法继续（HTTP " else "ChatGPT 未接受请求（HTTP ") +
                                response.code + "）。" + if (searchEnabled && response.code in listOf(400, 403))
                                "本轮请求包含网页搜索，当前模型或账号可能不支持；可换模型或不请求联网。"
                            else "请检查模型权限或本轮工具调用。",
                            response.code
                        )
                        stage = "openai_stream"
                        response.body?.charStream()?.buffered()?.use { reader ->
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (!line.startsWith("data: ")) continue
                                val raw = line.removePrefix("data: ").trim()
                                if (raw == "[DONE]") break
                                val event = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull()
                                    ?: continue
                                completedNativeStreamItem(event)?.let { (index, item) ->
                                    streamedItems[index] = item
                                }
                                when (event["type"]?.jsonPrimitive?.contentOrNull) {
                                    "response.output_text.delta" -> {
                                        val delta = event["delta"]?.jsonPrimitive?.contentOrNull.orEmpty()
                                        text.append(delta)
                                        roundText.append(delta)
                                        send(NativeChatEvent.Delta(delta))
                                    }
                                    "response.completed" -> completed = event["response"] as? JsonObject
                                    "response.failed" -> {
                                        val error = (event["response"] as? JsonObject)?.get("error") as? JsonObject
                                        val code = error?.get("code")?.jsonPrimitive?.contentOrNull.orEmpty()
                                        throw CoastApiException(
                                            CoastApiErrorKind.Model,
                                            code.ifBlank { "chatgpt_plan_failed" }.take(80),
                                            "ChatGPT 返回失败；请检查账户额度或模型权限。"
                                        )
                                    }
                                    "response.incomplete" -> throw CoastApiException(
                                        CoastApiErrorKind.Stream, "chatgpt_plan_incomplete", "模型回复未完整结束。"
                                    )
                                }
                            }
                        }
                    }
                    activeCall.set(null)
                    stage = "output_processing"
                    val response = completed ?: throw CoastApiException(
                        CoastApiErrorKind.Stream, "chatgpt_plan_incomplete", "ChatGPT 回复流提前中断。"
                    )
                    returnedReasoningEffort = (response["reasoning"] as? JsonObject)
                        ?.get("effort")?.jsonPrimitive?.contentOrNull ?: returnedReasoningEffort
                    val usage = response["usage"] as? JsonObject
                    val detail = usage?.get("input_tokens_details") as? JsonObject
                    usageTotal = if(sequence!=null)addNativeSequenceUsage(usageTotal,usage) else usageTotal.copy(
                        input = usageTotal.input + (usage?.get("input_tokens")?.jsonPrimitive?.longOrNull ?: 0),
                        cached = usageTotal.cached + (detail?.get("cached_tokens")?.jsonPrimitive?.longOrNull ?: 0),
                        output = usageTotal.output + (usage?.get("output_tokens")?.jsonPrimitive?.longOrNull ?: 0),
                        reported = usageTotal.reported || usage != null
                    )
                    val output = readNativeResponseOutput(response, streamedItems)
                    val finishedSearch: (JsonObject) -> Boolean = { item ->
                        item["type"]?.jsonPrimitive?.contentOrNull == "web_search_call" &&
                            item["status"]?.jsonPrimitive?.contentOrNull !in listOf("failed", "incomplete")
                    }
                    if (output.items.mapNotNull { it as? JsonObject }.any(finishedSearch)
                        || streamedItems.values.any(finishedSearch)) {
                        didSearch = true
                    }
                    searchSources.addAll(nativeWebSearchSources(output))
                    if (streamedItems.isNotEmpty()) {
                        searchSources.addAll(nativeWebSearchSources(
                            readNativeResponseOutput(buildJsonObject { }, streamedItems)
                        ))
                    }
                    val missingText = missingNativeFinalText(roundText.toString(), output.finalText)
                    if (missingText.isNotEmpty()) {
                        text.append(missingText)
                        send(NativeChatEvent.Delta(missingText))
                    }
                    val pending = output.toolCalls
                    val budgetStop=sequence!=null&&!sequence.canRequest(usageTotal)
                    val stopReason=if(budgetStop){
                        if(!usageTotal.reported)"套餐未报告完整用量；已停止追加回复。"
                        else "套餐累计软预算已达到；已停止追加回复。"
                    }else if(sequence!=null&&finalOnly&&pending.isNotEmpty())"本条工具轮次已结束；额外调用未执行。" else null
                    if (pending.isEmpty() || finalOnly || budgetStop) {
                        if (pending.isNotEmpty() && sequence==null) {
                            text.append(TurnToolPolicy.LIMIT_NOTICE)
                            send(NativeChatEvent.Delta(TurnToolPolicy.LIMIT_NOTICE))
                        }
                        if (text.isBlank()&&!generatedImageSaved) {
                            if(stopReason!=null)throw CoastApiException(CoastApiErrorKind.Model,"plan_sequence_budget",stopReason)
                            val detail = when {
                                output.hasReasoning -> "只有推理输出"
                                output.items.isNotEmpty() -> "没有可显示的正文或可执行工具"
                                else -> "没有返回任何输出项目"
                            }
                            val guidance = when {
                                callsMade > 0 -> "工具可能已执行；请先核对朋友圈或工具记录，勿直接重发。"
                                prepared.tools.isEmpty() -> "前端本轮未向模型提供工具，请检查后端工具权限。"
                                else -> "本轮未收到可执行的工具调用，请保留本轮回执供排查。"
                            }
                            val status = response["status"]?.jsonPrimitive?.contentOrNull ?: "unknown"
                            throw CoastApiException(
                                CoastApiErrorKind.Model, "chatgpt_plan_empty",
                                "ChatGPT $detail。$guidance（状态=$status；工具数=${prepared.tools.size}；流输出项=${streamedItems.size}；类型=${nativeOutputKinds(output)}）"
                            )
                        }
                        if (didSearch) {
                            send(NativeChatEvent.Tool("web_search", "网页搜索", true))
                            if (searchSources.isNotEmpty()) {
                                val references = searchSources.joinToString("\n") { "- $it" }
                                val supplement = "\n\n搜索来源：\n$references"
                                text.append(supplement)
                                send(NativeChatEvent.Delta(supplement))
                            }
                        }
                        if (searchEnabled && !didSearch) {
                            send(NativeChatEvent.Tool("web_search", "模型未执行本轮请求的网页搜索", false))
                            val warning = "\n\n提示：本轮虽已向模型提供网页搜索工具，但模型未实际调用，以上内容不属于实时搜索结果。"
                            text.append(warning)
                            send(NativeChatEvent.Delta(warning))
                        }
                        if (imageCount > 0) send(NativeChatEvent.Tool("vision_input", "图片已递入模型输入 $imageCount 张（不代表模型已识别）", true))
                        send(NativeChatEvent.Completed(
                            text.toString(), usageTotal, desk, runs,
                            reasoningEffort, returnedReasoningEffort, callsMade,
                            sequence?.mayContinue==true && wantsMore && stopReason==null, stopReason
                        ))
                        break
                    }
                    history.addAll(output.items)
                    val privateImages=mutableListOf<JsonObject>()
                    for (tool in pending) {
                        stage = "coast_tool_execution"
                        val requestedTool = parseNativeCoastToolCall(tool)
                        val callId = requestedTool.callId
                        val name = requestedTool.name
                        if(sequence!=null&&name=="continue_reply"){
                            val valid=!controlSeen&&sequence.mayContinue&&nativeContinueArgumentsValid(tool["arguments"]?.jsonPrimitive?.contentOrNull.orEmpty())
                            controlSeen=true
                            if(valid)wantsMore=true
                            history.add(nativeCoastToolOutput(requestedTool,if(valid) """{"ok":true,"continue_requested":true}""" else """{"ok":false,"reason":"invalid_or_duplicate_control"}"""))
                            continue
                        }
                        val params = buildJsonObject {
                            put("id", callId)
                            put("type", "function")
                            put("function", buildJsonObject {
                                put("name", name)
                                put("arguments", tool["arguments"]?.jsonPrimitive?.contentOrNull ?: "{}")
                            })
                        }
                        if (!TurnToolPolicy.canExecute(callsMade, toolLimit)) {
                            history.add(nativeCoastToolOutput(requestedTool, TurnToolPolicy.LIMIT_RECEIPT))
                            send(NativeChatEvent.Tool(callId, name, false))
                            continue
                        }
                        val result = if(localTool!=null){
                            callsMade++
                            localTool(callId,name,tool["arguments"]?.jsonPrimitive?.contentOrNull ?: "{}")
                        }else requireNotNull(coast).executeNativeChatGptTool(request, params, callsMade++)
                        runs.addAll(result.furnitureRuns)
                        // A tool preview is not the original delivered context. Preserve the actual input receipt in a sequence.
                        if(localTool!=null)desk=result.deskSlip
                        else desk=mergeToolReceipt(desk,result.deskSlip,sequence!=null)
                        send(NativeChatEvent.Tool(callId, name, result.ok))
                        history.add(nativeCoastToolOutput(requestedTool, result.output))
                        val (imageSaved,images)=nativeSavedImageContinuation(name,result)
                        if(imageSaved){generatedImageSaved=true;privateImages.addAll(images)}
                        if(sequence!=null&&name=="sticker_send"&&result.ok)generatedImageSaved=true
                    }
                    history.addAll(privateImages)
                    imageCount=nativeVisionCount(JsonArray(history))
                }
            } catch (cancelled: CancellationException) {
                close()
                throw cancelled
            } catch (error: Exception) {
                val diagnosed = if (error is CoastApiException) error
                    else diagnoseNativeInferenceFailure(error, stage, imageCount, requestKiB)
                close(diagnosed)
                return@launch
            } finally {
                activeCall.getAndSet(null)?.cancel()
                close()
            }
        }
        awaitClose { activeCall.getAndSet(null)?.cancel(); job.cancel() }
    }

}


// Keep the exact sent snapshot and unknown desk fields. Online tool calls
// rebuild a preview per call, while the local session already accumulates.
internal fun mergeToolReceipt(previous:RemoteDeskSlip,latest:RemoteDeskSlip,group:Boolean):RemoteDeskSlip {
    val origin=if(group)previous else latest
    val previousResults=previous.workbench.toolResults
    val incoming=latest.workbench.toolResults
    val tools=if(incoming.take(previousResults.size)==previousResults)incoming else previousResults+incoming
    val furniture=(previous.workbench.furniture+latest.workbench.furniture).distinct()
    val bench=origin.workbench.copy(toolResults=tools,furniture=furniture,usedCount=furniture.size,
        status=latest.workbench.status)
    val raw=origin.archivedJson?.let{source->
        val saved=source["workbench"] as? JsonObject?:JsonObject(emptyMap())
        val merged=buildJsonObject{
            saved.forEach{(key,v)->put(key,v)}
            put("tool_results",Json.encodeToJsonElement(tools))
            put("furniture",JsonArray(furniture.map(::JsonPrimitive)))
            put("used_count",furniture.size);put("status",bench.status)
        }
        val snapshot=previous.archivedJson?.get("reality_context")
        JsonObject(source+("workbench" to merged)+(if(snapshot!=null)mapOf("reality_context" to snapshot)else emptyMap()))
    }
    return origin.copy(workbench=bench,realityContext=previous.realityContext,archivedJson=raw)
}
