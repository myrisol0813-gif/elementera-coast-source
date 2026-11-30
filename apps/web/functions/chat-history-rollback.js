// Disposable rollback only. Never called by the normal HTTP router.
import {normalizeState,ensureHistoryWriteLedgers} from './chat-store.js';
import {getWritableHistoryRehearsal,selectedHistoryRevision,selectedHistoryUpdatedAt,isPublishedArchiveSelection} from './chat-history-writable.js';
import {readIncrementalOrdinalPage,readIncrementalTurn,readPublishedIncrementalOperation} from './chat-history-incremental.js';
import {digestBytes} from './coast-archive-v2-chunks.js';
const enc=new TextEncoder(),hash=x=>digestBytes(enc.encode(x)),q=(db,s,...a)=>db.prepare(s).bind(...a);
const check=(ok,code)=>{if(!ok)throw Error(code);};
export const ROLLBACK_LIMITS=Object.freeze({legacy_bytes:1500000,receipt_bytes:128*1024,operations:128});
async function selection(db,args){
  const r=await getWritableHistoryRehearsal(db,args.conversationId);
  check(r&&r.token===args.token&&r.selection_epoch===args.selectionEpoch&&r.target_revision===args.expectedTargetRevision,'rollback_selection_changed');
  return r;
}
export async function restoreLegacyHistoryRehearsal(db,args){
  const s=await selection(db,args),cid=s.conversation_id,target=s.target_id,rev=s.target_revision;
  check(!isPublishedArchiveSelection(s),'archive_publication_has_no_legacy_rollback');
  const old=await q(db,'SELECT state_json FROM conversation_states WHERE conversation_id=?',cid).first();
  check(old&&await hash(old.state_json)===s.source_revision,'rollback_source_changed');
  const header=await q(db,'SELECT header_json,header_sha256 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND source_revision=? AND complete=1 AND cancelled=0',s.migration_id,target,s.source_revision).first();
  check(header&&await hash(header.header_json)===header.header_sha256,'rollback_header_changed');
  const turns=[];let before=null,total=null,bytes=enc.encode(header.header_json).length+32;
  do{
    const p=await readIncrementalOrdinalPage(db,target,{revision:rev,before,limit:100});
    total??=p.total_turns;check(total===p.total_turns,'rollback_directory_changed');
    const page=[];
    for(const m of p.turns){
      bytes+=m.byte_length+1;check(bytes<=ROLLBACK_LIMITS.legacy_bytes,'rollback_legacy_capacity');
      const t=await readIncrementalTurn(db,target,rev,m.turn_id);
      check(await hash(JSON.stringify(t.turn))===m.sha256,'rollback_turn_digest');
      page.push(t.turn);
    }
    turns.unshift(...page);before=p.next_before;
  }while(before!==null);
  check(turns.length===total,'rollback_directory_changed');
  const updatedAt=selectedHistoryUpdatedAt(s),stamp=Date.parse(updatedAt),state={...JSON.parse(header.header_json),updated_at:updatedAt,turns};
  const raw=JSON.stringify(state);
  check(enc.encode(raw).length<=ROLLBACK_LIMITS.legacy_bytes,'rollback_legacy_capacity');
  // A legacy read must not silently strip new data, branches, or metadata.
  check(JSON.stringify(normalizeState(state))===raw,'rollback_legacy_representation_loss');
  const ops=(await q(db,"SELECT op_id FROM coast_history_inc_ops WHERE conversation_id=? AND published_revision IS NOT NULL AND op_id LIKE 'owner-%' LIMIT ?",target,ROLLBACK_LIMITS.operations+1).all()).results||[];
  check(ops.length<=ROLLBACK_LIMITS.operations,'rollback_receipt_capacity');
  const receipts=[];
  for(const o of ops){
    const p=await readPublishedIncrementalOperation(db,target,o.op_id);
    const base_revision=await selectedHistoryRevision(s,p.base_revision);
    receipts.push({id:o.op_id.slice(6),base:base_revision,revision:await selectedHistoryRevision(s,p.published_revision),sha:await hash(JSON.stringify({kind:p.kind,turn_id:p.turn_id,base_revision,turn:p.turn}))});
  }
  const encoded=JSON.stringify(receipts);check(enc.encode(encoded).length<=ROLLBACK_LIMITS.receipt_bytes,'rollback_receipt_capacity');
  await ensureHistoryWriteLedgers(db);
  for(const ddl of [
    'CREATE TABLE IF NOT EXISTS coast_history_rollback_receipts (token TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,target_revision TEXT NOT NULL,legacy_revision TEXT NOT NULL)'
  ])await db.prepare(ddl).run();
  const legacyRevision=await hash(raw),token=s.token,gate='EXISTS(SELECT 1 FROM coast_history_rollback_receipts WHERE token=? AND conversation_id=? AND target_revision=? AND legacy_revision=?)';
  const ga=[token,cid,rev,legacyRevision];
  const requireChanges=n=>q(db,'UPDATE coast_history_rollback_receipts SET legacy_revision=NULL WHERE '+gate+' AND changes()<>?',...ga,n);
  const result=await db.batch([
    q(db,`INSERT INTO coast_history_rollback_receipts(token,conversation_id,target_revision,legacy_revision)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal f JOIN coast_history_inc_heads h ON h.conversation_id=f.target_id AND h.revision=f.target_revision
      WHERE f.token=? AND f.conversation_id=? AND f.selection_epoch=? AND f.target_id=? AND f.target_revision=? AND f.read_side='incremental_write')
      AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?) AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)
      AND NOT EXISTS(SELECT 1 FROM coast_history_write_receipts r JOIN json_each(?) j ON r.operation_id=json_extract(j.value,'$.id') WHERE r.conversation_id=?)
      AND NOT EXISTS(SELECT 1 FROM coast_history_write_identities a JOIN coast_history_inc_message_ids b ON a.message_id=b.message_id WHERE a.conversation_id=? AND b.conversation_id=? AND (a.turn_id<>b.turn_id OR a.role<>b.role OR a.parent_id<>b.parent_id))`,...ga,token,cid,s.selection_epoch,target,rev,cid,old.state_json,cid,cid,cid,encoded,cid,cid,target),
    q(db,"DELETE FROM coast_history_freeze_rehearsal WHERE token=? AND conversation_id=? AND selection_epoch=? AND target_revision=? AND read_side='incremental_write' AND "+gate,token,cid,s.selection_epoch,rev,...ga),
    requireChanges(1),
    q(db,'UPDATE conversation_states SET state_json=?,updated_at=? WHERE conversation_id=? AND state_json=? AND '+gate,raw,stamp,cid,old.state_json,...ga),
    requireChanges(1),
    q(db,"INSERT OR IGNORE INTO coast_history_write_identities(conversation_id,message_id,turn_id,role,parent_id) SELECT ?,message_id,turn_id,role,parent_id FROM coast_history_inc_message_ids WHERE conversation_id=? AND "+gate,cid,target,...ga),
    q(db,`INSERT INTO coast_history_write_receipts(conversation_id,operation_id,request_sha,base_revision,revision,nonce) SELECT ?,json_extract(j.value,'$.id'),json_extract(j.value,'$.sha'),json_extract(j.value,'$.base'),json_extract(j.value,'$.revision'),? FROM json_each(?) j WHERE `+gate,cid,token,encoded,...ga),
    requireChanges(receipts.length),
    q(db,"UPDATE conversations SET updated_at=? WHERE id=? AND user_id='owner' AND deleted_at IS NULL AND "+gate,stamp,cid,...ga),
    requireChanges(1)
  ]);
  check(result[0]?.meta?.changes===1,'rollback_admission_conflict');
  return {rehearsal_only:true,conversation_id:cid,history_revision:legacyRevision,total_turns:turns.length,restored_receipts:receipts.length};
}
