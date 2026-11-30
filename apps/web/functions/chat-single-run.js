import {selectedHeadGate} from './chat-history-writable.js';
import {ensureChatSchema} from './chat-store.js';

// Durable admission for a single server-side chat request. No provider calls
// are made here. All competing ledgers are checked in one SQL statement.
const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const changed=r=>r?.meta?.changes===1;
const valid=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const STALE_MS=30*60*1000;
const liveWindow="SELECT 1 FROM conversations WHERE id=? AND user_id='owner' AND room_type IN ('main','radio') AND deleted_at IS NULL";
export async function acquireSingleChatRun(db,cid,now=Date.now(),{selected=null}={}){
  if(!valid(cid)||!Number.isSafeInteger(now))throw new TypeError('invalid chat claim');
  await ensureChatSchema(db);
  const table=await stmt(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first();
  if(selected&&(!table||selected.conversation_id!==cid))return null;
  const gate=selected?selectedHeadGate(selected):table?{sql:'NOT EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=?)',args:[cid]}:null;
  const authority=gate?' AND '+gate.sql:'';
  const claimId=crypto.randomUUID();
  const r=await stmt(db,`INSERT OR IGNORE INTO chat_single_runs(conversation_id,claim_id,started_at,updated_at)
    SELECT ?,?,?,? WHERE EXISTS(${liveWindow})
    AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')
    AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')${authority}`,
    cid,claimId,now,now,cid,cid,cid,...(gate?.args||[])).run();
  return changed(r)?{conversationId:cid,claimId}:null;
}
export async function heartbeatSingleChatRun(db,claim,now=Date.now()){
  await ensureChatSchema(db);
  return changed(await stmt(db,"UPDATE chat_single_runs SET updated_at=MAX(updated_at,?) WHERE conversation_id=? AND claim_id=?",now,claim.conversationId,claim.claimId).run());
}
export async function releaseSingleChatRun(db,claim){
  await ensureChatSchema(db);
  return changed(await stmt(db,"DELETE FROM chat_single_runs WHERE conversation_id=? AND claim_id=?",claim.conversationId,claim.claimId).run());
}
// A dead process may leave a lease. Recovery clears only a stale lease,
// never restarts the associated request or releases a newer claim.
export async function recoverSingleChatRuns(db,now=Date.now(),staleMs=STALE_MS){
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(staleMs)||staleMs<=0)throw new TypeError('invalid recovery boundary');
  await ensureChatSchema(db);
  const r=await stmt(db,"DELETE FROM chat_single_runs WHERE updated_at<?",now-staleMs).run();
  return r.meta.changes;
}
export async function isSingleChatRunActive(db,cid){
  await ensureChatSchema(db);
  return !!await stmt(db,"SELECT 1 FROM chat_single_runs WHERE conversation_id=?",cid).first();
}

/** Keep a server-side lease alive until the actual request finishes. A lost
 * heartbeat aborts execution rather than silently allowing another owner. */
export function maintainSingleChatRun(db,claim,externalSignal){
  const controller=new AbortController();
  const abort=()=>controller.abort();
  if(externalSignal?.aborted)abort();
  else externalSignal?.addEventListener('abort',abort,{once:true});
  let pending=null,closed=null;
  const timer=setInterval(()=>{
    if(pending||closed)return;
    pending=heartbeatSingleChatRun(db,claim).then(ok=>{if(!ok)abort();},abort).finally(()=>{pending=null;});
  },60*1000);
  return {signal:controller.signal,abort,close(){
    if(!closed){
      clearInterval(timer);
      externalSignal?.removeEventListener('abort',abort);
      closed=(async()=>{if(pending)await pending;return releaseSingleChatRun(db,claim);})();
    }
    return closed;
  }};
}

export async function hasSingleChatClaim(db,cid,claimId){
  if(!valid(cid)||!valid(claimId))return false;
  await ensureChatSchema(db);
  return !!await stmt(db,"SELECT 1 FROM chat_single_runs WHERE conversation_id=? AND claim_id=?",cid,claimId).first();
}
