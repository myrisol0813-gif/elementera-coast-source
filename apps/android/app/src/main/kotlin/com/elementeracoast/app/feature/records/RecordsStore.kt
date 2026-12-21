package com.elementeracoast.app.feature.records

import android.content.Context
import java.util.UUID
import kotlinx.serialization.encodeToString
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.*

internal class RecordsStore(context: Context) {
    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences("records-v1", Context.MODE_PRIVATE)
    private val json = Json { ignoreUnknownKeys = true }
    fun sky() = RecordSky.from(prefs.getString("sky",null))
    fun setSky(sky:RecordSky) { prefs.edit().putString("sky",sky.id).apply() }
    fun sidebarVisible() = prefs.getBoolean("sidebar",true)
    fun setSidebarVisible(value:Boolean) { prefs.edit().putBoolean("sidebar",value).apply() }
    fun preferences() = prefs
    private val builtins:List<RecordTrack> by lazy { app.assets.open("records/daisy-catalog.json").bufferedReader().use{reader->
        json.parseToJsonElement(reader.readText()).jsonArray.map{v->
            val row=v.jsonObject
            json.decodeFromJsonElement(RecordTrack.serializer(),JsonObject(row+("uri" to JsonPrimitive("asset:///records/"+row.getValue("file").jsonPrimitive.content))))
        }
    } }
    fun pristine(id:String)=builtins.find{it.id==id}==tracks().find{it.id==id}
    fun tracks(): List<RecordTrack> {
        val saved=prefs.getString("tracks",null)?.let{json.decodeFromString<List<RecordTrack>>(it)}.orEmpty()
        return builtins.map{t->saved.find{it.id==t.id}?.copy(uri=t.uri,duration_ms=t.duration_ms)?:t}+saved.filter{t->builtins.none{it.id==t.id}}
    }
    fun addReview(id:String,body:String,model:String?=null):RecordReview = synchronized(prefs) {
        val text=body.trim();require(text.isNotEmpty()&&text.length<=4000){"曲评需为1–4000字"}
        val rows=tracks();require(rows.any{it.id==id}){"曲目不存在"}
        val review=RecordReview(UUID.randomUUID().toString(),id,if(model==null)"owner" else "model",model_version=model,created_at=java.time.Instant.now().toString(),body=text)
        saveTracks(rows.map{if(it.id==id)it.copy(reviews=it.reviews+review)else it})
        review
    }
    fun saveTracks(tracks: List<RecordTrack>) { check(prefs.edit().putString("tracks",json.encodeToString(tracks)).commit()) }
    fun update(id:String,change:(RecordTrack)->RecordTrack) = synchronized(prefs) {
        val rows=tracks()
        require(rows.any{it.id==id}){"曲目不存在"}
        saveTracks(rows.map{if(it.id==id)change(it)else it})
    }
    fun saveLyrics(id: String, text: String) {
        require(text.length<=1000000&&'\u0000' !in text){"歌词文本无效或过长"}
        val lines=RecordsContract.parseLrc(text)
        require(lines.all{it.text.length<=100000}){"单行过长"}
        update(id){it.copy(lyrics_kind=if(lines.isNotEmpty())"timed" else if(text.isBlank())"none" else "plain",lyrics=lines,lyrics_text=text)}
    }
    fun removeImported(id:String):RecordTrack = synchronized(prefs) {
        val all=tracks()
        val old=all.single{it.id==id}
        require(!old.uri.startsWith("asset:")){"内置曲目不能删除"}
        val next=all.filterNot{it.id==id}
        val lists=playlists().map{it.copy(track_ids=it.track_ids-id)}
        val queue=prefs.getString("queue",null)?.let{json.decodeFromString<List<String>>(it)}.orEmpty()-id
        val edit=prefs.edit().putString("tracks",json.encodeToString(next))
            .putString("playlists",json.encodeToString(lists)).putString("queue",json.encodeToString(queue))
        if(lastId()==id)edit.putString("lastId",queue.firstOrNull()).putLong("position",0L)
        check(edit.commit()){"曲库未能保存"}
        old
    }
    fun playlists(): List<RecordPlaylist> = prefs.getString("playlists",null)?.let{json.decodeFromString<List<RecordPlaylist>>(it)}.orEmpty()
    fun savePlaylist(id:String?, name:String, ids:List<String>):RecordPlaylist {
        val title=name.trim();require(title.isNotEmpty()&&title.length<=100){"歌单名称需为1–100字"}
        val old=playlists();require(id==null||old.any{it.id==id}){"歌单不存在"}
        val keys=ids.distinct();val known=tracks().map{it.id}.toSet();require(keys.all{it in known}){"歌单含有不存在的曲目"}
        val next=RecordPlaylist(id?:UUID.randomUUID().toString(),title,keys)
        check(prefs.edit().putString("playlists",json.encodeToString(old.filterNot{it.id==next.id}+next)).commit())
        return next
    }
    fun deletePlaylist(id:String) { check(prefs.edit().putString("playlists",json.encodeToString(playlists().filterNot{it.id==id})).commit()) }
    // The portable queue retains metadata-only tracks. Only the actual
    // Media3 queue excludes entries which have no located audio.
    fun savedQueue():List<String> {
        val all=tracks().map{it.id}
        val ids=prefs.getString("queue",null)?.let{json.decodeFromString<List<String>>(it)}
        return ids?.filter{it in all}?.distinct()?:all
    }
    fun restoredQueue():List<RecordTrack> {
        val playable=tracks().filter{it.uri.isNotBlank()}
        return savedQueue().mapNotNull{id->playable.find{it.id==id}}.ifEmpty{playable}
    }
    fun savePlayback(id:String,position:Long,queue:List<String>) {
        val keys=tracks().map{it.id}.toSet();if(id !in keys)return
        prefs.edit().putString("lastId",id).putLong("position",position.coerceAtLeast(0)).putString("queue",json.encodeToString(queue.filter{it in keys})).apply()
    }
    fun lastId() = prefs.getString("lastId",null)
    fun lastPosition() = prefs.getLong("position",0)
}
