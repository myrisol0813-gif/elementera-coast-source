package com.elementeracoast.app.core.local

import com.elementeracoast.app.core.remote.RemoteHistory
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import java.util.UUID

/** Separate device-only journal. Supply a dedicated no-backup store, never
 * the authoritative workspace or the ordinary archive store. No replay. */
class PendingHistoryJournal(private val store:LocalPersistence) {
    @Serializable data class Entry(val ticket:String,val conversationId:String,val history:RemoteHistory)
    private val json=Json { ignoreUnknownKeys=false; explicitNulls=false; encodeDefaults=true }
    private val codec=ListSerializer(Entry.serializer())
    private fun key(id:String):String {
        require(id.isNotBlank())
        return "pending-history-v1."+id
    }
    private fun read(s:LocalPersistence,id:String):List<Entry> {
        val raw=s.get(key(id))
        if(raw.isBlank())return emptyList()
        return json.decodeFromString(codec,raw).also{rows->
            check(rows.all{it.conversationId==id}&&rows.map{it.ticket}.distinct().size==rows.size)
        }
    }
    private fun write(s:LocalPersistence,id:String,rows:List<Entry>){
        if(rows.isEmpty()){
            s.remove(key(id))
            check(s.get(key(id)).isBlank())
        }else{
            val encoded=json.encodeToString(codec,rows)
            s.put(key(id),encoded)
            check(s.get(key(id))==encoded)
        }
    }
    fun list(id:String):List<Entry> = store.readConsistent{read(it,id)}
    fun stage(id:String,history:RemoteHistory):Entry = store.readConsistent{s->
        require(history.conversationId==null||history.conversationId==id)
        val entry=Entry(UUID.randomUUID().toString(),id,history)
        write(s,id,read(s,id)+entry)
        entry
    }
    /** Claim a save slot and write the snapshot within the same store lock. */
    fun stageIfEmpty(id:String,history:RemoteHistory):Entry?=store.readConsistent{s->
        if(read(s,id).isNotEmpty())null else {
            require(history.conversationId==null||history.conversationId==id)
            Entry(UUID.randomUUID().toString(),id,history).also{write(s,id,listOf(it))}
        }
    }
    /** A receipt/discard can remove only the exact observed tickets. */
    fun clear(id:String,tickets:Set<String>)=store.readConsistent{s->
        val old=read(s,id)
        val next=old.filterNot{it.ticket in tickets}
        if(next!=old)write(s,id,next)
    }
}
