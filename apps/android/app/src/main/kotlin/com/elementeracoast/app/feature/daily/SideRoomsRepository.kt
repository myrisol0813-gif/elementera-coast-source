package com.elementeracoast.app.feature.daily

import android.content.Context
import com.elementeracoast.app.core.auth.AndroidKeystoreAuthStore
import com.elementeracoast.app.core.network.CoastApiConfig
import com.elementeracoast.app.core.network.CoastApiException
import com.elementeracoast.app.core.network.CoastApiErrorKind
import com.elementeracoast.app.core.network.CoastHttpClient
import com.elementeracoast.app.core.network.coastErrorKind
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder

/**
 * Native counterpart of the Coast PWA calendar, voice and library frontends.
 * Same canonical API, same owner auth cookie, no independent local database.
 */
class SideRoomsRepository(private val config: CoastApiConfig, private val client: okhttp3.OkHttpClient) {
    private val json = Json { ignoreUnknownKeys = true }
    private fun encode(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    private fun path(value: String): String = encode(value)
    private val contentType = "application/json; charset=utf-8".toMediaType()

    private suspend fun request(path: String, method: String = "GET", payload: JsonElement? = null): JsonObject =
        withContext(Dispatchers.IO) {
            val builder = Request.Builder().url(config.url(path))
            when (method) {
                "POST" -> builder.post((payload ?: JsonObject(emptyMap())).toString().toRequestBody(contentType))
                "PATCH" -> builder.patch((payload ?: JsonObject(emptyMap())).toString().toRequestBody(contentType))
                "PUT" -> builder.put((payload ?: JsonObject(emptyMap())).toString().toRequestBody(contentType))
                "DELETE" -> builder.delete()
                else -> builder.get()
            }
            try {
                client.newCall(builder.build()).execute().use { response ->
                    val raw = response.body?.string().orEmpty()
                    val objectValue = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull()
                    if (!response.isSuccessful || objectValue?.get("ok")?.toString() == "false") {
                        val error = objectValue?.get("error") as? JsonObject
                        val type = error?.get("type")?.jsonPrimitive?.contentOrNull ?: "request_failed"
                        val message = error?.get("message")?.jsonPrimitive?.contentOrNull
                            ?: "前端请求失败（${response.code}）。"
                        throw CoastApiException(coastErrorKind(response.code, type), type, message, response.code)
                    }
                    objectValue ?: throw CoastApiException(CoastApiErrorKind.Decode, "invalid_json", "前端没有返回可读取的 JSON。")
                }
            } catch (error: CoastApiException) {
                throw error
            } catch (error: IOException) {
                throw CoastApiException(CoastApiErrorKind.Network, "network_unreachable", "无法连接前端后端。", cause = error)
            }
        }

    suspend fun calendar(month: String): JsonObject = request("/api/calendar/entries?month=${encode(month)}")
    suspend fun allCalendar(): JsonObject = request("/api/calendar/entries?all=1")
    suspend fun pinnedCalendar(today: String): JsonObject = request("/api/calendar/entries?pinned=1&today=${encode(today)}")
    suspend fun saveCalendar(id: String?, input: JsonObject): JsonObject =
        request(id?.let { "/api/calendar/entries/${path(it)}" } ?: "/api/calendar/entries",
            if (id == null) "POST" else "PATCH", input)
    suspend fun deleteCalendar(id: String) { request("/api/calendar/entries/${path(id)}", "DELETE") }


    suspend fun bookCover(id: String): ByteArray = withContext(Dispatchers.IO) {
        try {
            client.newCall(Request.Builder().url(config.url("/api/library/books/${path(id)}/cover"))
                .get().build()).execute().use { response ->
                if(!response.isSuccessful) throw CoastApiException(
                    coastErrorKind(response.code,"cover_unavailable"),"cover_unavailable",
                    "封面暂时无法读取。",response.code)
                val length=response.body?.contentLength() ?: -1L
                if(length>600*1024)throw IllegalArgumentException("封面超出 600 KB。")
                val bytes=response.body?.bytes() ?: ByteArray(0)
                if(bytes.isEmpty() || bytes.size>600*1024)throw IllegalArgumentException("封面无效或超出 600 KB。")
                bytes
            }
        } catch(error: CoastApiException) { throw error }
        catch(error: IOException) { throw CoastApiException(
            CoastApiErrorKind.Network,"cover_network_failed","无法读取前端封面。",cause=error) }
    }
    suspend fun saveBookCover(id: String, jpeg: ByteArray) = withContext(Dispatchers.IO) {
        require(jpeg.isNotEmpty() && jpeg.size <= 600*1024) { "封面不能超过 600 KB。" }
        val url=config.url("/api/library/books/${path(id)}/cover")
        val request=Request.Builder().url(url).put(jpeg.toRequestBody("image/jpeg".toMediaType())).build()
        try {
            client.newCall(request).execute().use { response ->
                val text=response.body?.string().orEmpty()
                val reply=runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
                if(!response.isSuccessful || reply?.get("ok")?.toString()=="false") {
                    val error=reply?.get("error") as? JsonObject
                    val reason=error?.get("message")?.jsonPrimitive?.contentOrNull ?: "无法保存书籍封面。"
                    throw CoastApiException(coastErrorKind(response.code,"cover_failed"),"cover_failed",reason,response.code)
                }
            }
        }catch(error: CoastApiException) { throw error }
        catch(error: IOException) { throw CoastApiException(CoastApiErrorKind.Network,
            "cover_network_failed","封面没有传到前端。",cause=error) }
    }

    suspend fun books(): JsonObject = request("/api/library/books")
    suspend fun book(id: String): JsonObject = request("/api/library/books/${path(id)}")
    // A bounded in-memory chapter cache; no disk copy of the user's private books.
    private val chapterCache = object : LinkedHashMap<String, JsonObject>(8, .75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, JsonObject>): Boolean =
            size > 5
    }

    suspend fun fullChapter(id: String, index: Int): JsonObject {
        val key="$id:$index"
        synchronized(chapterCache) { chapterCache[key] }?.let { return it }
        val response=request("/api/library/books/${path(id)}/chapters/$index/text")
        synchronized(chapterCache) { chapterCache[key]=response }
        return response
    }
    suspend fun chapter(id: String, index: Int, start: Int = 0): JsonObject =
        request("/api/library/books/${path(id)}/chapters/$index?start=$start&limit=12")
    suspend fun notes(id: String): JsonObject = request("/api/library/books/${path(id)}/notes")
    suspend fun importBook(payload: JsonObject, onProgress: (Int, Int) -> Unit = { _, _ -> }): JsonObject {
        config.localTransport?.let{local->return withContext(Dispatchers.IO){local.importLocalBook(payload)}}
        val chapters = (payload["chapters"] as? kotlinx.serialization.json.JsonArray)?.map {
            it as? JsonObject ?: throw IllegalArgumentException("书籍章节格式错误。")
        } ?: throw IllegalArgumentException("书籍没有正文。")
        val total = chapters.sumOf { (it["body"]?.jsonPrimitive?.contentOrNull ?: "").trim().length }
        val metadata = kotlinx.serialization.json.buildJsonObject {
            put("title", payload["title"] ?: kotlinx.serialization.json.JsonPrimitive(""))
            put("format", payload["format"] ?: kotlinx.serialization.json.JsonPrimitive(""))
            put("chapters_count", kotlinx.serialization.json.JsonPrimitive(chapters.size))
            put("total_chars", kotlinx.serialization.json.JsonPrimitive(total))
        }
        val draft = request("/api/library/imports", "POST", metadata)
        val id = draft["import"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull
            ?: throw IllegalStateException("书房未返回导入编号。")
        try {
            var cursor = 0
            while (cursor < chapters.size) {
                val group = mutableListOf<JsonObject>()
                var chars = 0
                while (cursor + group.size < chapters.size && group.size < 8) {
                    val item = chapters[cursor + group.size]
                    val count = item["body"]?.jsonPrimitive?.contentOrNull.orEmpty().trim().length
                    if (count > 120000) throw IllegalArgumentException("章节超过单批上传上限。")
                    if (group.isNotEmpty() && chars + count > 120000) break
                    group.add(item)
                    chars += count
                }
                val next = kotlinx.serialization.json.buildJsonObject {
                    put("start_index", kotlinx.serialization.json.JsonPrimitive(cursor))
                    put("chapters", kotlinx.serialization.json.JsonArray(group))
                }
                val address = "/api/library/imports/${path(id)}/chapters"
                val uploaded = try { request(address, "POST", next) }
                    catch (error: Exception) {
                        // Idempotent repeat after a dropped connection; never send different data.
                        request(address, "POST", next)
                    }
                cursor = uploaded["progress"]?.jsonObject?.get("next_index")?.jsonPrimitive?.intOrNull
                    ?: throw IllegalStateException("分批上传没有返回保存位置。")
                onProgress(cursor, chapters.size)
            }
            return request("/api/library/imports/${path(id)}/finish", "POST")["book"]?.jsonObject
                ?: throw IllegalStateException("书房未确认整本书保存完成。")
        } catch (error: Exception) {
            try { request("/api/library/imports/${path(id)}", "DELETE") } catch (_: Exception) { }
            throw error
        }
    }
    suspend fun deleteBook(id: String) {
        request("/api/library/books/${path(id)}", "DELETE")
        synchronized(chapterCache) { chapterCache.keys.removeAll { it.startsWith("$id:") } }
    }
    suspend fun progress(id: String, index: Int, paragraph: Int) {
        request("/api/library/books/${path(id)}/progress", "POST",
            kotlinx.serialization.json.buildJsonObject { put("chapter_index", kotlinx.serialization.json.JsonPrimitive(index)); put("paragraph_index", kotlinx.serialization.json.JsonPrimitive(paragraph)) })
    }
    suspend fun writeNote(bookId: String, payload: JsonObject): JsonObject =
        request("/api/library/books/${path(bookId)}/notes", "POST", payload)
    suspend fun editNote(id: String, payload: JsonObject): JsonObject =
        request("/api/library/notes/${path(id)}", "PATCH", payload)
    suspend fun deleteNote(id: String) { request("/api/library/notes/${path(id)}", "DELETE") }

    suspend fun voiceClips(conversationId: String): JsonObject =
        request("/api/voice/clips?conversation_id=${encode(conversationId)}")
    suspend fun generateVoice(payload: JsonObject): JsonObject = request("/api/voice/clips", "POST", payload)
    suspend fun audio(id: String): ByteArray = withContext(Dispatchers.IO) {
        try {
            client.newCall(Request.Builder().url(config.url("/api/voice/clips/${path(id)}/audio")).get().build()).execute().use { response ->
                if (!response.isSuccessful) throw CoastApiException(coastErrorKind(response.code, "voice_unavailable"), "voice_unavailable", "这段声音暂时无法播放。", response.code)
                val bytes = response.body?.bytes() ?: ByteArray(0)
                if (bytes.isEmpty() || bytes.size > 4 * 1024 * 1024) throw CoastApiException(CoastApiErrorKind.Decode, "voice_bytes_invalid", "语音文件不完整或超过 4 MB。")
                bytes
            }
        } catch (error: CoastApiException) { throw error }
        catch (error: IOException) { throw CoastApiException(CoastApiErrorKind.Network, "voice_network_failed", "无法连接前端声音存储。", cause = error) }
    }

    // Shared Coast Vault API. No local duplicate database and no paid audio regeneration.
    suspend fun importRikkaWindow(value:JsonObject):JsonObject=request("/api/rikkahub/import","POST",value)
    suspend fun projectSettings(id:String):JsonObject=request("/api/chat/projects/"+path(id)+"/settings")
    suspend fun saveProjectSettings(id:String,instructions:String,mode:String):JsonObject=request("/api/chat/projects/"+path(id)+"/settings","PUT",JsonObject(mapOf(
        "instructions" to kotlinx.serialization.json.JsonPrimitive(instructions),"instruction_mode" to kotlinx.serialization.json.JsonPrimitive(mode))))
    suspend fun chatProjects(): JsonObject = request("/api/chat/projects")
    suspend fun saveChatProject(id:String?,name:String):JsonObject =
        request(id?.let{"/api/chat/projects/"+path(it)}?:"/api/chat/projects",if(id==null)"POST" else "PATCH",JsonObject(mapOf("name" to kotlinx.serialization.json.JsonPrimitive(name))))
    suspend fun deleteChatProject(id:String):JsonObject=request("/api/chat/projects/"+path(id),"DELETE")
    suspend fun moveChatProject(cid:String,pid:String?):JsonObject=request("/api/chat/projects/membership","PUT",JsonObject(mapOf(
        "conversation_id" to kotlinx.serialization.json.JsonPrimitive(cid),
        "project_id" to (pid?.let{kotlinx.serialization.json.JsonPrimitive(it)}?:kotlinx.serialization.json.JsonNull)
    )))
    suspend fun createProjectConversation(id:String):JsonObject=request("/api/chat/projects/conversation","POST",JsonObject(mapOf("project_id" to kotlinx.serialization.json.JsonPrimitive(id))))
    suspend fun chatPartitions(): JsonObject = request("/api/chat/partitions")
    suspend fun saveChatPartition(id:String?,name:String):JsonObject =
        request(id?.let{"/api/chat/partitions/"+path(it)}?:"/api/chat/partitions",if(id==null)"POST" else "PATCH",JsonObject(mapOf("name" to kotlinx.serialization.json.JsonPrimitive(name))))
    suspend fun deleteChatPartition(id:String):JsonObject=request("/api/chat/partitions/"+path(id),"DELETE")
    suspend fun moveChatPartition(cid:String,pid:String?):JsonObject=request("/api/chat/partitions/membership","PUT",JsonObject(mapOf(
        "conversation_id" to kotlinx.serialization.json.JsonPrimitive(cid),
        "partition_id" to (pid?.let{kotlinx.serialization.json.JsonPrimitive(it)}?:kotlinx.serialization.json.JsonNull)
    )))

    suspend fun chatSearch(query: String, cursor: String = ""): JsonObject =
        request("/api/chat/search?q=" + encode(query) + "&cursor=" + encode(cursor))

    suspend fun vaultUploadSticker(name:String,mime:String,description:String,bytes:ByteArray):JsonObject=withContext(Dispatchers.IO){
        require(bytes.size in 1..8*1024*1024&&mime in setOf("image/png","image/jpeg","image/webp")&&description.trim().length in 1..500)
        val request=Request.Builder().url(config.url("/api/coast-vault/stickers/upload"))
            .header("X-Sticker-Name",encode(name)).header("X-Sticker-Description",encode(description.trim()))
            .header("Content-Type",mime).post(bytes.toRequestBody(mime.toMediaType())).build()
        client.newCall(request).execute().use{response->
            val data=runCatching{json.parseToJsonElement(response.body?.string().orEmpty()).jsonObject}.getOrNull()
            if(!response.isSuccessful||data?.get("ok")?.toString()!="true")throw IllegalStateException("上传未确认完成，请刷新目录核对。")
            requireNotNull(data)
        }
    }
    suspend fun vaultStickers(query:String="",cursor:String=""):JsonObject =
        request("/api/coast-vault/stickers?q="+encode(query)+"&cursor="+encode(cursor))
    suspend fun vaultRegisterSticker(cid:String,aid:String,description:String):JsonObject =
        request("/api/coast-vault/stickers","POST",kotlinx.serialization.json.buildJsonObject{
            put("conversation_id",cid);put("attachment_id",aid);put("description",description)
        })
    suspend fun vaultUpdateSticker(id:String,description:String?=null,enabled:Boolean?=null):JsonObject =
        request("/api/coast-vault/stickers/"+path(id),"PATCH",kotlinx.serialization.json.buildJsonObject{
            if(description!=null)put("description",description)
            if(enabled!=null)put("enabled",enabled)
        })
    suspend fun vaultRemoveSticker(id:String):JsonObject=request("/api/coast-vault/stickers/"+path(id),"DELETE")

    suspend fun vaultDreamOrigin(cid:String,mediaId:String):JsonObject =
        request("/api/chat/dream-tide/activity?conversation_id="+encode(cid)+"&media_id="+encode(mediaId))

    suspend fun vaultMedia(kind: String = "all", query: String = "", cursor: String = ""): JsonObject =
        request("/api/coast-vault/media?kind=" + encode(kind) + "&q=" + encode(query) + "&cursor=" + encode(cursor))

    suspend fun vaultTreasures(
        kind: String = "all", query: String = "", cursor: String = "",
        conversationId: String = "", turnId: String = "", treasureId:String=""
    ): JsonObject = request(
        "/api/coast-vault/treasures?kind=" + encode(kind) + "&q=" + encode(query) +
            "&cursor=" + encode(cursor) + "&conversation_id=" + encode(conversationId) +
            "&turn_id=" + encode(turnId)+(if(treasureId.isNotBlank())"&treasure_id="+encode(treasureId)else "")
    )

    internal suspend fun confirmFurnitureSource(kind:String,id:String){
        require(id.matches(Regex("[A-Za-z0-9_.:-]{1,160}")))
        val found=when(kind){
            "library"->book(id)["book"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull==id
            "vault"->(vaultTreasures(treasureId=id)["items"] as? kotlinx.serialization.json.JsonArray)?.singleOrNull()?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull==id
            else->false
        }
        require(found){"关联原文不存在或不可访问；家具引用保留。"}
    }

    suspend fun vaultSave(
        kind: String, conversationId: String, sourceId: String, notes: String,
        paragraphIndices: List<Int>? = null
    ): JsonObject =
        request("/api/coast-vault/treasures", "POST", kotlinx.serialization.json.buildJsonObject {
            put("kind", kotlinx.serialization.json.JsonPrimitive(kind))
            put("conversation_id", kotlinx.serialization.json.JsonPrimitive(conversationId))
            put("source_id", kotlinx.serialization.json.JsonPrimitive(sourceId))
            put("notes", kotlinx.serialization.json.JsonPrimitive(notes))
            if (paragraphIndices != null) put("paragraph_indices",
                kotlinx.serialization.json.JsonArray(paragraphIndices.map {
                    kotlinx.serialization.json.JsonPrimitive(it)
                }))
        })

    suspend fun vaultRenameImage(conversationId: String, sourceId: String, displayName: String): JsonObject =
        request("/api/coast-vault/media-labels", "PATCH", kotlinx.serialization.json.buildJsonObject {
            put("kind", kotlinx.serialization.json.JsonPrimitive("image"))
            put("conversation_id", kotlinx.serialization.json.JsonPrimitive(conversationId))
            put("source_id", kotlinx.serialization.json.JsonPrimitive(sourceId))
            put("display_name", kotlinx.serialization.json.JsonPrimitive(displayName))
        })

    suspend fun vaultChangeNote(treasureId: String, notes: String): JsonObject =
        request("/api/coast-vault/treasures/" + path(treasureId), "PATCH",
            kotlinx.serialization.json.buildJsonObject {
                put("notes", kotlinx.serialization.json.JsonPrimitive(notes))
            })

    suspend fun vaultRemove(treasureId: String): JsonObject =
        request("/api/coast-vault/treasures/" + path(treasureId), "DELETE")

    suspend fun vaultAttachment(id: String, conversationId: String): ByteArray = withContext(Dispatchers.IO) {
        val location = "/api/chat/attachments/" + path(id) + "?conversation_id=" + encode(conversationId) + "&inline=1"
        try {
            client.newCall(Request.Builder().url(config.url(location)).get().build()).execute().use { response ->
                if (!response.isSuccessful) throw CoastApiException(
                    coastErrorKind(response.code, "attachment_unavailable"),
                    "attachment_unavailable", "原附件暂时不可读取。", response.code
                )
                val length = response.body?.contentLength() ?: -1L
                if (length > 8 * 1024 * 1024) throw CoastApiException(
                    CoastApiErrorKind.Decode, "attachment_too_large", "附件超出 8 MB。")
                val bytes = response.body?.bytes() ?: ByteArray(0)
                if (bytes.isEmpty() || bytes.size > 8 * 1024 * 1024) throw CoastApiException(
                    CoastApiErrorKind.Decode, "attachment_invalid", "附件为空或不完整。")
                bytes
            }
        } catch (error: CoastApiException) { throw error }
        catch (error: IOException) { throw CoastApiException(
            CoastApiErrorKind.Network, "attachment_network_failed", "无法下载原附件。", cause = error
        ) }
    }

    companion object {
        fun production(context: Context): SideRoomsRepository {
            val app = context.applicationContext
            val config = CoastApiConfig.production()
            return SideRoomsRepository(config, CoastHttpClient(config, AndroidKeystoreAuthStore(app)).client)
        }
    }
}
