package com.elementeracoast.app.core.local

import kotlinx.serialization.json.*

/** Same V2 group contract as the web collector. Only the root is restorable. */
internal object ArchiveV2Journal {
    const val ID="rest-home-owner"
    const val FORMAT="journal-shards-v1"
    const val OBJECT_BYTES=1800000L
    const val GROUP_BYTES=64L*1024*1024
    private const val ROWS=16
    val sections=listOf("notes","cycles","events","turns")
    data class Part(val id:String,val section:String,val index:Int,val offset:Int,val count:Int)
    data class Link(val id:String,val objectHash:String)
    private fun JsonObject.s(k:String)=getValue(k).jsonPrimitive.content
    private fun exact(v:JsonObject,keys:List<String>)=v.keys==keys.toSet()
    private fun plan(counts:JsonObject):List<Part>{
        require(exact(counts,sections))
        val parts=sections.flatMap{section->
            val count=counts.getValue(section).jsonPrimitive.int
            require(count in 0..8192*ROWS)
            (0 until count step ROWS).map{offset->Part("journal-part:"+section+":"+offset/ROWS,section,offset/ROWS,offset,minOf(ROWS,count-offset))}
        }
        require(parts.size<8192){"休憩札记分片数量超过归档容量；未截断。"}
        return parts
    }
    fun objectSize(kind:String,data:JsonObject)=buildJsonObject{put("kind",kind);put("data",data)}.toString().encodeToByteArray().size.toLong()
    fun bindRoot(root:JsonObject,parts:List<Link>):JsonObject{
        require(root.s("id")==ID&&root.s("format")==FORMAT)
        val expected=plan(root.getValue("counts").jsonObject)
        require(expected.map{it.id}==parts.map{it.id}&&parts.all{it.objectHash.matches(Regex("[a-f0-9]{64}"))})
        return JsonObject(root+("parts" to JsonArray(parts.map{buildJsonObject{put("id",it.id);put("object",it.objectHash)}})))
    }
    fun split(value:JsonObject,write:(String,String,JsonObject,List<String>)->ArchiveV2Object){
        require(value.s("id")==ID&&exact(value,listOf("id","settings","active_cycle_id")+sections))
        val counts=buildJsonObject{for(s in sections)put(s,value.getValue(s).jsonArray.size)}
        var bytes=0L;val links=plan(counts).map{p->
            val rows=value.getValue(p.section).jsonArray.subList(p.offset,p.offset+p.count)
            val part=buildJsonObject{put("id",p.id);put("group",ID);put("section",p.section);put("index",p.index);put("rows",JsonArray(rows))}
            require(objectSize("rest_journal_part",part)<=OBJECT_BYTES)
            val d=write(p.id,"rest_journal_part",part,emptyList());bytes+=d.size
            require(d.size<=OBJECT_BYTES&&bytes<=GROUP_BYTES);Link(p.id,d.objectSha256)
        }
        val root=bindRoot(buildJsonObject{put("id",ID);put("format",FORMAT);put("settings",value.getValue("settings"));put("active_cycle_id",value.getValue("active_cycle_id"));put("counts",counts)},links)
        require(objectSize("rest_journal",root)<=OBJECT_BYTES&&bytes+objectSize("rest_journal",root)<=GROUP_BYTES)
        write(ID,"rest_journal",root,links.map{"rest_journal/"+it.id})
    }
    fun read(manifest:ArchiveV2Manifest,stage:ArchiveV2Stage):JsonObject?{
        val records=manifest.records.filter{it.module=="rest_journal"}
        if(records.isEmpty())return null
        val r=records.single{it.id==ID};require(r.mediaObjects.isEmpty())
        val objects=manifest.objects.associateBy{it.objectSha256}
        fun load(record:ArchiveV2Record):JsonObject {
            val d=objects.getValue(record.recordObject);require(d.size<=OBJECT_BYTES)
            return Json.parseToJsonElement(stage.verify(d,OBJECT_BYTES).readBytes().decodeToString(throwOnInvalidSequence=true)).jsonObject
        }
        val raw=load(r);require(exact(raw,listOf("kind","data"))&&raw.s("kind")=="rest_journal")
        val root=raw.getValue("data").jsonObject
        if(root["format"]!=JsonPrimitive(FORMAT)){require(r.dependencies.isEmpty()&&records.size==1);return root}
        require(exact(root,listOf("id","format","settings","active_cycle_id","counts","parts"))&&root.s("id")==ID)
        val plan=plan(root.getValue("counts").jsonObject);val links=root.getValue("parts").jsonArray.map{it.jsonObject}
        require(links.size==plan.size&&records.size==links.size+1&&r.dependencies==plan.map{"rest_journal/"+it.id})
        val byId=records.associateBy{it.id};val result=sections.associateWith{mutableListOf<JsonElement>()}
        var size=objects.getValue(r.recordObject).size
        for((i,expected) in plan.withIndex()){
            val link=links[i];require(exact(link,listOf("id","object"))&&link.s("id")==expected.id)
            val part=byId.getValue(expected.id);require(part.recordObject==link.s("object")&&part.mediaObjects.isEmpty()&&part.dependencies.isEmpty())
            size+=objects.getValue(part.recordObject).size;require(size<=GROUP_BYTES){"休憩札记整组恢复最多64 MiB；未截断。"}
            val envelope=load(part);require(exact(envelope,listOf("kind","data"))&&envelope.s("kind")=="rest_journal_part")
            val v=envelope.getValue("data").jsonObject
            require(exact(v,listOf("id","group","section","index","rows"))&&v.s("id")==expected.id&&v.s("group")==ID&&v.s("section")==expected.section&&v.getValue("index").jsonPrimitive.int==expected.index)
            val rows=v.getValue("rows").jsonArray;require(rows.size==expected.count);result.getValue(expected.section).addAll(rows)
        }
        return buildJsonObject{put("id",ID);put("settings",root.getValue("settings"));put("active_cycle_id",root.getValue("active_cycle_id"));for(s in sections)put(s,JsonArray(result.getValue(s)))}
    }
}
