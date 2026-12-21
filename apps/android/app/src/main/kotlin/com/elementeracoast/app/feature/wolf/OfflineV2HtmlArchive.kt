package com.elementeracoast.app.feature.wolf

import com.elementeracoast.app.core.model.ReplySegments
import com.elementeracoast.app.core.local.*
import kotlinx.serialization.json.*
import java.io.File
import java.io.OutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** The reading copy is derived from the same verified objects as V2, never from
 * the obsolete lightweight snapshot. No restoration or live data writes. */
internal object OfflineV2HtmlArchive {
    private fun JsonElement?.obj()=this as? JsonObject ?: JsonObject(emptyMap())
    private fun JsonElement?.arr()=this as? JsonArray ?: JsonArray(emptyList())
    private fun JsonObject.s(k:String)=(this[k] as? JsonPrimitive)?.contentOrNull.orEmpty()
    private fun esc(s:String)=s.replace("&","&amp;").replace("<","&lt;").replace(">","&gt;").replace("\"","&quot;").replace("'","&#39;")
    private val labels=mapOf("notebook" to "全局摘录","rest_furniture" to "房间布置","rest_journal" to "休憩札记、周期与互动","chat" to "聊天","attachments" to "附件","voice" to "语音","vault" to "收藏","library" to "书房","calendar" to "日历","daily" to "日常","thinking_soil" to "整理纸条","thinking_soil_history" to "整理纸条历史","user_portrait" to "用户画像","self_portrait" to "自我画像","tools" to "工具历史")
    private val extensions=mapOf("image/png" to "png","image/jpeg" to "jpg","image/webp" to "webp","image/gif" to "gif","audio/mpeg" to "mp3","audio/wav" to "wav","audio/ogg" to "ogg","audio/mp4" to "m4a","video/mp4" to "mp4","text/plain" to "txt","application/pdf" to "pdf")
    private val style="body{font:15px/1.75 system-ui,sans-serif;background:#f6f4ef;color:#3d454b;margin:0}main{max-width:780px;margin:auto;padding:22px 16px}article,section{background:#fffdf9;padding:16px;margin:13px 0;border-radius:7px;box-shadow:0 2px 8px #3331}article.user{background:#eef3f5}p,pre{white-space:pre-wrap;overflow-wrap:anywhere}pre{font:12px/1.6 monospace}small{color:#737a80}a{color:#496c82}img,audio,video{display:block;max-width:100%;margin:10px 0}img{max-height:65vh;object-fit:contain}.cover{width:110px;aspect-ratio:2/3;object-fit:cover;box-shadow:3px 3px 0 #ded7c7}.book{display:flex;gap:16px;align-items:start}blockquote{margin:8px 0;padding-left:12px;border-left:2px solid #b7a784}summary{cursor:pointer}li{margin:6px 0}"
    private fun page(title:String,body:String)= "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:; media-src 'self' file:\"><title>"+esc(title)+"</title><style>"+style+"</style></head><body><main>"+body+"</main></body></html>"
    private fun time(s:String)=s.toLongOrNull()?.let { java.time.Instant.ofEpochMilli(it).toString() } ?: s
    private data class Item(val row:ArchiveV2Record,val kind:String,val data:JsonObject,val index:Int) {
        val path get()="records/$index.html"
        val jsonPath get()="records/$index.json"
    }
    private data class Media(val id:String,val path:String,val mime:String,val name:String)
    private fun media(m:Media,prefix:String="../"):String {
        val url=esc(prefix+m.path);val name=esc(m.name)
        return "<a href=\"$url\" download>$name</a>"+when(m.mime){
            "image/png","image/jpeg","image/webp","image/gif"->"<img loading=\"lazy\" src=\"$url\" alt=\"$name\">"
            "audio/mpeg","audio/wav","audio/ogg","audio/mp4"->"<audio controls preload=\"none\" src=\"$url\"></audio>"
            "video/mp4"->"<video controls preload=\"none\" src=\"$url\"></video>"
            else->""
        }
    }
    fun write(source:File,output:OutputStream,device:JsonElement?=null):List<String> {
        val parent=requireNotNull(source.parentFile)
        val temp=java.nio.file.Files.createTempDirectory(parent.toPath(),"html-verified-").toFile()
        try {
            val stage=ArchiveV2Stage(temp,"objects")
            val manifest=ArchiveV2ZipReader.stage(source,stage)
            val objects=manifest.objects.associateBy { it.objectSha256 }
            val warnings=mutableListOf<String>()
            // A journal group has one readable root. Verify and reconstruct
            // its exact ordered shards with the same reader as restoration.
            val journal=ArchiveV2Journal.read(manifest,stage)
            val files=manifest.records.mapIndexedNotNull { i,r->
                if(r.module=="rest_journal"&&r.id!=ArchiveV2Journal.ID)return@mapIndexedNotNull null
                val d=objects.getValue(r.recordObject)
                val record=Json.parseToJsonElement(stage.verify(d,d.size).readText()).jsonObject
                val data=if(r.module=="rest_journal")requireNotNull(journal)else record.getValue("data").jsonObject
                // Keep only indices and small metadata in memory; full text is read
                // from staged records again when generating individual pages.
                Item(r,record.getValue("kind").jsonPrimitive.content,JsonObject(data.filterKeys { it !in setOf("history","history_json","body","dream_tide") }),i+1)
            }
            fun full(item:Item):JsonObject {
                if(item.row.module=="rest_journal")return requireNotNull(journal)
                val d=objects.getValue(item.row.recordObject)
                return Json.parseToJsonElement(stage.verify(d,d.size).readText()).jsonObject.getValue("data").jsonObject
            }
            val mediaByRecord=mutableMapOf<String,List<Media>>()
            val mediaByHash=mutableMapOf<String,String>()
            val attachments=mutableMapOf<String,Media>();val voices=mutableMapOf<String,Media>()
            val chapters=files.filter{it.kind=="library_chapters"}.groupBy{it.data.s("book_id")}
            val notes=files.filter{it.kind=="library_notes"}.groupBy{it.data.s("book_id")}
            val books=files.filter{it.kind=="library_books"}
            val covers=files.filter{it.kind=="library_covers"}.associateBy{it.data.s("book_id")}
            val progress=files.filter{it.kind=="library_progress"}.groupBy{it.data.s("book_id")}
            val chatLinks=files.filter{it.row.module=="chat"}.associateBy{it.row.id}
            val byRecord=files.associateBy{it.row.module+"/"+it.row.id}
            fun key(item:Item)=item.row.module+"/"+item.row.id
            fun title(item:Item):String=when(item.kind){
                "device_records"->"唱片柜"
                "local_chat","chat"->item.data["conversation"].obj().s("title").ifBlank{item.row.id}
                "library_books","library_chapters"->item.data.s("title").ifBlank{item.kind}
                "library_notes"->when(item.data.s("kind")){"highlight"->"划线";"annotation"->"批注";else->"读后感"}
                "vault_stickers"->"表情包 · "+item.data.s("description").take(45)
                "rest_furniture"->item.data.s("name").ifBlank{item.row.id}
                "vault_treasures"->item.data.s("display_name").ifBlank{item.data.s("kind")+" · "+item.data.s("source_id")}
                else->item.data.s("name").ifBlank{item.data.s("title").ifBlank{item.kind+" · "+item.row.id}}
            }
            ZipOutputStream(output).use { zip->
                fun text(path:String,body:String){zip.putNextEntry(ZipEntry(path));zip.write(body.encodeToByteArray());zip.closeEntry()}
                for(item in files){
                    val own=mutableListOf<Media>()
                    for(hash in item.row.mediaObjects){
                        val d=objects.getValue(hash)
                        val musicAsset=if(item.kind=="device_records")item.data["tracks"].arr().flatMap{listOf(it.obj()["cover"].obj(),it.obj()["audio"].obj())}.find{it.s("hash")==hash}else null
                        val mime=musicAsset?.s("mime")?:item.data.s("mime").ifBlank{if(item.kind=="voice")"audio/mpeg" else "application/octet-stream"}
                        val path=mediaByHash[hash]?:("media/"+(mediaByHash.size+1)+"."+(extensions[mime]?:"bin")).also { path->
                            val original=stage.verify(d,d.size)
                            zip.putNextEntry(ZipEntry(path));original.inputStream().use{it.copyTo(zip)};zip.closeEntry()
                            mediaByHash[hash]=path
                        }
                        own.add(Media(item.data.s("id").ifBlank{item.row.id},path,mime,item.data.s("name").ifBlank{title(item)}))
                    }
                    mediaByRecord[key(item)]=own
                    val first=own.firstOrNull()
                    if(first!=null&&item.kind=="attachment")attachments[item.data.s("conversation_id")+":"+item.data.s("id")]=first
                    if(first!=null&&item.kind=="voice")voices[item.data.s("conversation_id")+":"+item.data.s("id")]=first
                }
                for(item in files){
                    val data=full(item)
                    val header="<a href=\"../index.html\">返回归档</a><h1>"+esc(title(item))+"</h1>"
                    val body=when {
                        item.kind=="device_records"->buildString{
                            val sky=com.elementeracoast.app.feature.records.RecordSky.from(data["settings"].obj().s("sky"))
                            append("<p>播放背景 · "+sky.title+"</p>")
                            val tracks=data["tracks"].arr().map{it.obj()}
                            val titles=tracks.associate{it.s("id") to it.s("title")}
                            for(p in data["playlists"].arr().map{it.obj()}){
                                append("<section><h2>"+esc(p.s("name"))+"</h2><ol>")
                                p["track_ids"].arr().forEach{append("<li>"+esc(titles[it.jsonPrimitive.content].orEmpty())+"</li>")}
                                append("</ol></section>")
                            }
                            for(t in tracks){
                                append("<article><h2>"+esc(t.s("title"))+"</h2><small>"+esc(t.s("artist"))+" · "+esc(t.s("version"))+"</small>")
                                if(t.s("favorite")=="true")append("<p>我的收藏</p>")
                                for(asset in listOf(t["cover"].obj(),t["audio"].obj())){
                                    val index=item.row.mediaObjects.indexOf(asset.s("hash"))
                                    mediaByRecord[key(item)]?.getOrNull(index)?.let{file->
                                        val crop=asset["crop"].obj()
                                        if(crop.isEmpty())append(media(file)) else {
                                            val pos=(crop.s("x").toFloat()*100).toString()+"% "+(crop.s("y").toFloat()*100)+"%"
                                            val scale=crop.s("zoom").toFloat()
                                            append("<a href='../"+esc(file.path)+"' download>下载原件</a><div style='width:180px;height:180px;overflow:hidden'><img style='margin:0;width:100%;height:100%;object-fit:cover;object-position:$pos;transform-origin:$pos;transform:scale($scale)' src='../"+esc(file.path)+"' alt='封面'></div>")
                                        }
                                    }
                                }
                                if(t["audio"].obj().isEmpty()&&t.s("builtin")!="true")append("<p>未附音频，请重新定位原件。</p>")
                                append("<pre>"+esc(t.s("lyrics_text").ifEmpty{t["lyrics"].arr().joinToString("\n"){it.obj().s("at_ms")+" ms · "+it.obj().s("text")}})+"</pre>")
                                for(v in t["reviews"].arr().map{it.obj()})append("<small>"+esc(v.s("author")+" · "+v.s("model_version")+" · "+v.s("created_at"))+"</small><p>"+esc(v.s("body"))+"</p>")
                                append("</article>")
                            }
                        }
                        item.row.module=="chat"->{
                            val conv=data["conversation"].obj()
                            val history=(data["history"]?:data["history_json"]).let { if(it is JsonPrimitive)Json.parseToJsonElement(it.content).obj() else it.obj() }
                            val renderedVoices=mutableSetOf<String>()
                            fun variant(v:JsonObject,role:String,label:String)=buildString{
                                append("<article class=\"$role\"><small>"+esc(if(v.s("generation_source")=="dream_tide")"自主消息 · "+v.s("model_id") else label)+" · "+esc(v.s("id"))+" · "+esc(time(v.s("created_at")))+"</small><p>"+esc(if(role=="assistant")ReplySegments.plain(v.s("content")) else v.s("content"))+"</p>")
                                for(a in v["attachments"].arr()){
                                    val ref=a.obj();val m=attachments[conv.s("id")+":"+ref.s("id")]
                                    if(m!=null)append(media(m)) else {append("<p>原件未归档："+esc(ref.s("name"))+"</p>");warnings.add("聊天附件未匹配："+ref.s("id"))}
                                }
                                for(ref in v["voice_ids"].arr()){
                                    val id=ref.jsonPrimitive.content;val m=voices[conv.s("id")+":"+id]
                                    if(m!=null){renderedVoices.add(id);append(media(m))}else{append("<p>语音原件未归档："+esc(id)+"</p>");warnings.add("聊天语音未匹配："+id)}
                                }
                                v["desk_slip"]?.takeIf{it!=JsonNull}?.let{append("<details><summary>历史桌面</summary><pre>"+esc(it.toString())+"</pre></details>")}
                                if(v["usage"]!=null||v["model_echo"]!=null)append("<details><summary>模型回波与用量</summary><pre>"+esc(JsonObject(v.filterKeys{it in setOf("usage","model_echo")}).toString())+"</pre></details>")
                                append("</article>")
                            }
                            buildString {
                                history["turns"].arr().forEachIndexed{j,t->
                                    val turn=t.obj();append("<section><h2>第 "+(j+1)+" 轮</h2>")
                                    turn["user"].obj()["variants"].arr().forEachIndexed{k,v->append(variant(v.obj(),"user","用户变体 "+(k+1)))}
                                    turn["assistant"].obj()["variantsByUserVariant"].obj().forEach{(k,vs)->
                                        val groups=linkedMapOf<String,Int>()
                                        vs.arr().forEachIndexed{l,v->
                                            val obj=v.obj();val seq=obj["reply_sequence"].obj();val sid=seq.s("id")
                                            val version=groups.getOrPut(if(sid.isBlank())"single:$l" else "group:$sid"){groups.size+1}
                                            val label="分支 $k · 版本 $version"+if(sid.isNotBlank())" · 连续回复 "+((seq["index"]?.jsonPrimitive?.intOrNull?:0)+1)+" · 组 "+sid else ""
                                            append(variant(obj,"assistant",label))
                                        }
                                    }
                                    append("</section>")
                                }
                                data["dream_tide"]?.takeIf{it!=JsonNull}?.let{raw->
                                    val d=raw.obj()
                                    append("<section><h2>自主唤醒 · 历史归档</h2><p>仅供阅读，归档不包含唤醒授权。</p>")
                                    d["settings"]?.takeIf{it!=JsonNull}?.let{append("<details><summary>唤醒设置（未授权草稿）</summary><pre>"+esc(it.toString())+"</pre></details>")}
                                    append("<h3>自主手记</h3>")
                                    for(n in d["notes"].arr().map{it.obj()}){
                                        append("<article><small>"+esc(time(n.s("created_at")))+" · "+esc(n.s("model_id"))+"</small><p>"+esc(n.s("body"))+"</p>")
                                        for(r in d["replies"].arr().map{it.obj()}.filter{it.s("claim_id")==n.s("claim_id")})
                                            append("<p><small>回复 · "+esc(time(r.s("created_at")))+"</small>\n"+esc(r.s("body"))+"</p>")
                                        append("</article>")
                                    }
                                    append("<h3>活动记录</h3>")
                                    for(r in d["runs"].arr().map{it.obj()}){
                                        val claim=r.s("claim_id")
                                        val receipt=buildJsonObject{
                                            put("result",r["result_json"]?:JsonNull)
                                            put("steps",JsonArray(d["steps"].arr().filter{it.obj().s("claim_id")==claim}))
                                            put("tools",JsonArray(d["tools"].arr().filter{it.obj().s("claim_id")==claim}))
                                        }
                                        append("<article><small>"+esc(time(r.s("started_at")))+" · "+esc(r.s("model_id"))+"</small><p>"+esc(if(r.s("kind")=="daily")"固定唤醒" else "额外唤醒")+" · "+esc(r.s("status"))+"</p><details><summary>历史回执</summary><pre>"+esc(receipt.toString())+"</pre></details></article>")
                                    }
                                    append("</section>")
                                }
                                val linked=files.filter{it.kind=="voice"&&it.data.s("conversation_id")==conv.s("id")&&it.data.s("id") !in renderedVoices}
                                if(linked.isNotEmpty())append("<section><h2>本窗口语音</h2>"+linked.joinToString(""){v->mediaByRecord[key(v)].orEmpty().joinToString(""){media(it)}}+"</section>")
                            }
                        }
                        item.kind=="library_books"->buildString {
                            val id=data.s("id");val cover=covers[id]?.let{mediaByRecord[key(it)]?.firstOrNull()}
                            append("<section class=\"book\">")
                            if(cover!=null)append("<img class=\"cover\" src=\"../"+esc(cover.path)+"\" alt=\"封面\">")
                            append("<div><h2>"+esc(data.s("title"))+"</h2><small>"+esc(data.s("format"))+"</small></div></section>")
                            append("<section><h2>阅读位置</h2>")
                            for(pr in progress[id].orEmpty())append("<p>"+esc(pr.data.s("author"))+" · 第 "+((pr.data.s("chapter_index").toIntOrNull()?:0)+1)+" 分段</p>")
                            if(progress[id].isNullOrEmpty())append("<p>暂无记录</p>")
                            append("</section><section><h2>目录</h2><ul>")
                            for(ch in chapters[id].orEmpty().sortedBy{it.data.s("chapter_index").toIntOrNull()?:0})append("<li><a href=\""+ch.index+".html\">"+esc(title(ch))+"</a></li>")
                            append("</ul></section><section><h2>书页间的笔迹</h2>")
                            for(n in notes[id].orEmpty().sortedByDescending{it.data.s("created_at").toLongOrNull()?:0}) {
                                val v=full(n)
                                val ch=chapters[id].orEmpty().firstOrNull{it.data.s("chapter_index")==v.s("chapter_index")}
                                val para=v.s("paragraph_index").toIntOrNull()
                                append("<article><small>"+esc(v.s("author"))+" · "+esc(title(n))+" · "+esc(time(v.s("created_at")))+"</small>")
                                if(v.s("updated_at")!=v.s("created_at"))append("<small> · 编辑于 "+esc(time(v.s("updated_at")))+"</small>")
                                if(v.s("quote").isNotBlank())append("<blockquote>"+esc(v.s("quote"))+"</blockquote>")
                                append("<p>"+esc(v.s("body"))+"</p>")
                                if(ch!=null&&para!=null)append("<a href=\""+ch.index+".html#p-"+para+"\">回到原文</a>") else if(v.s("kind")=="reflection")append("<small>整本书的读后感</small>")
                                append("</article>")
                            }
                            append("</section>")
                        }
                        item.kind=="library_chapters"->buildString {
                            val id=data.s("book_id")
                            books.firstOrNull{it.data.s("id")==id}?.let{append("<a href=\""+it.index+".html\">返回阅读档案</a>")}
                            data.s("body").split(Regex("\\n\\s*\\n")).map{it.trim()}.filter{it.isNotEmpty()}.forEachIndexed{i,para->append("<p id=\"p-$i\">"+esc(para)+"</p>")}
                        }
                        item.kind=="vault_stickers"->buildString {
                            val m=attachments[data.s("conversation_id")+":"+data.s("attachment_id")]
                            append("<article><small>"+(if(data.s("author")=="assistant")"模型添加" else "屋主添加")+" · "+(if(data.s("enabled")=="1")"已启用" else "已停用")+" · "+esc(time(data.s("created_at")))+"</small><p>"+esc(data.s("description"))+"</p>")
                            if(m!=null)append(media(m)) else {append("<p>原件未归档。</p>");warnings.add("表情包原件未匹配："+data.s("id"))}
                            append("</article>")
                        }
                        item.kind=="rest_journal"->buildString {
                            append("<section><h2>休憩与摘录设置</h2><p>只读历史，不恢复授权或重放互动。</p><pre>"+esc(data.getValue("settings").toString())+"</pre></section>")
                            append("<section><h2>周期</h2>")
                            for(c in data.getValue("cycles").jsonArray.map{it.jsonObject})append("<article><small>"+esc(time(c.s("started_at")))+" · "+esc(c.s("id"))+"</small><p>"+esc(c.s("reason"))+" · "+esc(c.s("initial_emotion"))+" · "+esc(c.s("initial_energy"))+"</p><p>"+esc(c.s("final_reason").ifBlank{"尚未结束"})+"</p></article>")
                            append("</section><section><h2>札记</h2>")
                            for(n in data.getValue("notes").jsonArray.map{it.jsonObject}){
                                append("<article id=\"note-"+esc(n.s("id"))+"\"><small>"+esc(time(n.s("created_at")))+" · "+esc(n.s("model"))+" · "+esc(n.s("kind"))+"</small><p>"+esc(n.s("body"))+"</p><small>"+esc(n.s("turn_id"))+"</small>")
                                val chat=chatLinks[n.s("conversation_id")]
                                if(chat!=null)append("<a href=\""+chat.index+".html\">来源窗口</a>")else append("<small>来源窗口未归档</small>")
                                append("</article>")
                            }
                            append("</section><section><h2>互动与礼物</h2>")
                            for(e in data.getValue("events").jsonArray.map{it.jsonObject})append("<article><small>"+esc(time(e.s("created_at")))+" · "+esc(e.s("actor"))+" · "+esc(e.s("kind"))+"</small><p>"+esc(e.s("value"))+" "+esc(e.s("body"))+"</p><small>"+esc(if(e.s("actor")=="model")when(e.s("kind")){"behavior"->"模型动作记录，不重放";"anchor"->"模型家具动作";else->"模型表情"} else if(e["delivered_at"]==JsonNull)"待传递" else "已传递")+"</small></article>")
                            append("</section>")
                        }
                        item.kind=="vault_treasures"->buildString {
                            append("<article><small>"+esc(data.s("kind"))+" · "+esc(time(data.s("created_at")))+"</small><p>"+esc(data.s("excerpt"))+"</p><p>"+esc(data.s("notes"))+"</p>")
                            val lookup=data.s("conversation_id")+":"+data.s("source_id")
                            val m=if(data.s("kind")=="audio")voices[lookup] else attachments[lookup]
                            if(m!=null)append(media(m))
                            chatLinks[data.s("conversation_id")]?.let{append("<a href=\""+it.index+".html\">回到来源窗口</a>")}
                            append("</article>")
                        }
                        item.kind=="notebook"->"<section><small>"+esc(data.s("model")+" · "+data.s("window_title")+" · "+time(data.s("created_at"))+" · "+data.s("status")+" · #"+data.s("seq"))+"</small><p>"+esc(data.s("body"))+"</p></section>"
                        else->"<section><pre>"+esc(data.toString())+"</pre>"+mediaByRecord[key(item)].orEmpty().joinToString(""){media(it)}+"</section>"
                    }
                    val deps=item.row.dependencies.mapNotNull{byRecord[it]}.joinToString(""){"<li><a href=\""+it.index+".html\">"+esc(title(it))+"</a></li>"}
                    text(item.path,page(title(item),header+body+(if(deps.isNotEmpty())"<details><summary>关联资料</summary><ul>$deps</ul></details>" else "")+"<p><a href=\""+item.index+".json\">结构化记录</a></p>"))
                    text(item.jsonPath,buildJsonObject{put("kind",item.kind);put("data",data)}.toString())
                }
                val nav=manifest.modules.joinToString(""){module->
                    val rows=files.filter{it.row.module==module.module}
                    val shown=if(module.module=="library")rows.filter{it.kind=="library_books"} else rows
                    "<section><h2>"+esc(labels[module.module]?:module.module)+"</h2><small>"+module.count+" 项 · "+esc(module.coverage)+"</small><ul>"+shown.joinToString(""){"<li><a href=\""+it.path+"\">"+esc(title(it))+"</a></li>"}+"</ul></section>"
                }
                if(device!=null)text("device.json",device.toString())
                val meta=buildJsonObject{
                    put("format","elementera-coast-offline-html");put("version",2);put("restore_supported",false);put("workspace",manifest.workspace);put("exported_at",manifest.exportedAt);put("device_settings",device!=null)
                    put("source_coverage",Json.encodeToJsonElement(kotlinx.serialization.builtins.ListSerializer(ArchiveV2Coverage.serializer()),manifest.modules))
                    put("warnings",JsonArray(warnings.distinct().map(::JsonPrimitive)))
                    put("excluded_modules",JsonArray(manifest.modules.filter{it.coverage=="unavailable"}.map{JsonPrimitive(it.module)}))
                    put("media",JsonArray(mediaByHash.map{(h,path)->buildJsonObject{put("object_sha256",h);put("path",path)}}))
                    put("records",JsonArray(files.map{item->buildJsonObject{put("module",item.row.module);put("id",item.row.id);put("kind",item.kind);put("path",item.path);put("json",item.jsonPath);put("media",JsonArray(mediaByRecord[key(item)].orEmpty().map{JsonPrimitive(it.path)}))}}))
                }
                text("manifest.json",meta.toString());text("data.json",meta.toString())
                text("index.html",page("离线归档","<h1>离线资料</h1><p>由已校验的 V2 记录生成 · 只读，不是恢复包。</p><p>"+esc(manifest.exportedAt)+"</p><p>partial 表示源采集范围尚未声明完整；空记录与未采集不同。</p><p><a href=\"manifest.json\">归档清单</a>"+(if(device!=null)" · <a href=\"device.json\">本机设置</a>" else "")+"</p>"+warnings.distinct().joinToString(""){"<p>"+esc(it)+"</p>"}+nav))
            }
            return warnings.distinct()
        }finally{temp.deleteRecursively()}
    }
}
