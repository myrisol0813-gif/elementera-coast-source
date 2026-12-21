package com.elementeracoast.app.core.local

import kotlinx.serialization.Serializable
import kotlinx.serialization.SerialName

@Serializable
data class ArchiveV2Coverage(val module: String, val coverage: String, val count: Int)
@Serializable
data class ArchiveV2Record(
    val module: String, val id: String,
    @SerialName("record_object") val recordObject: String,
    @SerialName("media_objects") val mediaObjects: List<String>,
    val dependencies: List<String>
)
@Serializable
data class ArchiveV2Manifest(
    val format: String, val version: Int, val workspace: String,
    @SerialName("application_id") val applicationId: String,
    @SerialName("exported_at") val exportedAt: String,
    val modules: List<ArchiveV2Coverage>, val records: List<ArchiveV2Record>, val objects: List<ArchiveV2Object>
)
data class ArchiveV2ManifestSummary(val bytes: Long, val records: Int, val objects: Int, val declaredComplete: Boolean)
object ArchiveV2Manifests {
    val modules = listOf("chat","attachments","dogtalk_records","dogtalk_snapshots","voice","memory_entries","memory_pockets","thinking_soil","thinking_soil_history","calendar","daily","model_profile","user_portrait","self_portrait","worldbook","custom_instructions","vault","library","appearance","tools","chat_layout","rest_journal","rest_furniture","notebook")
    const val REST_HOME_ID="rest-home-owner"
    private val id = Regex("[A-Za-z0-9_.:-]{1,200}")
    /** Match cloud restore group boundaries, then include declared dependencies.
     * Never include unrelated archive objects; each choice gets its own staging session. */
    fun forRestore(m:ArchiveV2Manifest,kind:String,recordId:String):ArchiveV2Manifest{
        require(kind !in setOf("appearance","rest_journal")||recordId==REST_HOME_ID&&m.applicationId=="com.elementeracoast.source")
        val module=if(kind=="book")"library" else kind
        val rootId=if(kind=="book")"library_books:"+ArchiveV2Chunks.digest(kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive(recordId))).toString().encodeToByteArray()) else recordId
        val rootKey="$module/$rootId"
        val indexed=m.records.associateBy { it.module+"/"+it.id }
        require(rootKey in indexed){"所选资料不在归档清单中。"}
        if(kind=="appearance")require(indexed.getValue(rootKey).let{it.dependencies.isEmpty()&&it.mediaObjects.isEmpty()})
        val keep=linkedSetOf(rootKey)
        val chatChildren=setOf("attachments","voice","dogtalk_records","dogtalk_snapshots","thinking_soil","thinking_soil_history")
        for(r in m.records){
            val companion=when(kind){
                "chat"->r.module in chatChildren&&rootKey in r.dependencies
                "book"->r.module=="library"&&rootKey in r.dependencies
                "daily"->r.module=="daily"&&rootKey in r.dependencies
                "user_portrait","self_portrait"->r.module==module
                else->false
            }
            if(companion)keep.add(r.module+"/"+r.id)
        }
        val pending=java.util.ArrayDeque(keep)
        while(pending.isNotEmpty())for(dep in indexed.getValue(pending.removeFirst()).dependencies){
            require(dep in indexed&&indexed.getValue(dep).module!="appearance"){"归档依赖不完整。"}
            if(keep.add(dep))pending.addLast(dep)
        }
        val rows=m.records.filter { it.module+"/"+it.id in keep }
        val used=rows.flatMap { listOf(it.recordObject)+it.mediaObjects }.toSet()
        val counts=rows.groupingBy { it.module }.eachCount()
        val result=m.copy(records=rows,objects=m.objects.filter { it.objectSha256 in used },modules=m.modules.map {
            val count=counts[it.module]?:0
            it.copy(coverage=if(count==0)"unavailable" else "partial",count=count)
        })
        validate(result)
        return result
    }
    /** Use the server's existing manifest capability contract. Never drop a record to fit it. */
    fun forCloud(m:ArchiveV2Manifest,advertised:List<String>):ArchiveV2Manifest {
        require(advertised.distinct().size==advertised.size&&advertised.all{it in modules}){"在线归档模块声明未确认。"}
        require(m.records.all{it.module in advertised}){"当前在线工作区不支持所选资料；原归档保留，未上传。"}
        val existing=m.modules.associateBy{it.module}
        val result=m.copy(modules=advertised.map{existing[it]?:ArchiveV2Coverage(it,"unavailable",0)})
        validate(result)
        return result
    }
    fun validate(m: ArchiveV2Manifest,maxBytes: Long=3L*1024*1024*1024,maxObjects: Int=8192,maxRecords: Int=100000): ArchiveV2ManifestSummary {
        require(m.format=="elementera-coast-archive" && m.version==2 && m.workspace in setOf("local","backend") &&
            m.applicationId in setOf("com.elementeracoast.app","com.elementeracoast.source"))
        require(runCatching { java.time.Instant.parse(m.exportedAt) }.isSuccess)
        val declared=m.modules.map{it.module}.toSet()
        require(m.modules.size==declared.size&&(modules.toSet().containsAll(declared)&&declared.containsAll(modules.toSet()-setOf("chat_layout","rest_journal","rest_furniture","notebook"))))
        require(m.modules.all { it.coverage in setOf("complete","partial","unavailable") && it.count>=0 })
        require(m.objects.size<=maxObjects && m.records.size<=maxRecords)
        val objects=m.objects.associateBy { it.objectSha256 };require(objects.size==m.objects.size)
        var bytes=0L
        m.objects.forEach { ArchiveV2Chunks.validate(it,maxBytes);require(it.size<=maxBytes-bytes);bytes+=it.size }
        val records=m.records.associateBy { it.module+"/"+it.id };require(records.size==m.records.size)
        val used=mutableSetOf<String>()
        val counts=m.records.groupingBy { it.module }.eachCount()
        for(r in m.records) {
            require(r.module in declared && id.matches(r.id) && r.recordObject in objects &&
                r.mediaObjects.distinct().size==r.mediaObjects.size && r.mediaObjects.all { it in objects })
            require(r.dependencies.distinct().size==r.dependencies.size && r.dependencies.all { it.length<=250 && it!=r.module+"/"+r.id && it in records })
            used.add(r.recordObject);used.addAll(r.mediaObjects)
        }
        require(used.size==objects.size)
        require(m.modules.all { it.count==(counts[it.module]?:0) && (it.coverage!="unavailable"||it.count==0) })
        return ArchiveV2ManifestSummary(bytes,records.size,objects.size,declared.size==modules.size&&m.modules.all { it.coverage=="complete" })
    }
}
