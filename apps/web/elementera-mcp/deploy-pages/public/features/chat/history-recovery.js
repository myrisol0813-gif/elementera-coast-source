// Device-only pending history journal. Never replay a provider request or
// silently overwrite server history from this journal. Separate tabs own
// separate slots. Explicit recovery export is not a normal portable archive.
const PREFIX='coast.history.pending.v1.';
export function createHistoryRecovery(storage,session=crypto.randomUUID()){
  const prefix=id=>PREFIX+encodeURIComponent(id)+':';
  const key=id=>prefix(id)+session;
  return {
    stage(id,snapshot){
      const ticket=crypto.randomUUID(),entry={version:1,conversation_id:id,ticket,saved_at:new Date().toISOString(),history:snapshot};
      storage.setItem(key(id),JSON.stringify(entry));
      return ticket;
    },
    confirm(id,ticket){
      const raw=storage.getItem(key(id));
      if(raw&&JSON.parse(raw).ticket===ticket)storage.removeItem(key(id));
    },
    list(id){
      const entries=[];
      for(let i=0;i<storage.length;i++){
        const slot=storage.key(i);
        if(!slot?.startsWith(prefix(id)))continue;
        const raw=storage.getItem(slot);
        if(!raw)continue;
        const entry=JSON.parse(raw);
        if(entry.version!==1||entry.conversation_id!==id||!Array.isArray(entry.history?.turns)||typeof entry.ticket!=='string')throw Error('history_recovery_invalid');
        entries.push({slot,entry});
      }
      return entries.sort((a,b)=>b.entry.saved_at.localeCompare(a.entry.saved_at));
    },
    removeConversation(id){
      // Explicit confirmed window deletion owns every local recovery slot for this ID.
      for(let i=storage.length-1;i>=0;i--){
        const slot=storage.key(i);
        if(slot?.startsWith(prefix(id)))storage.removeItem(slot);
      }
    },
    discard(id,entries){
      for(const {slot,entry} of entries){
        if(!slot.startsWith(prefix(id))||entry.conversation_id!==id)throw Error('history_recovery_scope');
        const raw=storage.getItem(slot);
        if(raw&&JSON.parse(raw).ticket===entry.ticket)storage.removeItem(slot);
      }
    }
  };
}
