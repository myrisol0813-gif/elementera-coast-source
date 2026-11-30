// EC-27 bridge from the existing canonical V4 row to a verified rehearsal.
// No route registers this module. Preflight and read selection are disposable rehearsals; no live authority switch.
import {ensureHistoryWriteLedgers} from './chat-store.js';
import {digestBytes} from './coast-archive-v2-chunks.js';
import {beginHistoryShadow,planHistorySegments} from './chat-history-shadow.js';
import {readIncrementalPage,readIncrementalTurn} from './chat-history-incremental.js';
import {readVerifiedHistoryMigrationRehearsal} from './chat-history-migration.js';
const check=(ok,code)=>{if(!ok)throw Error(code);};
const validId=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const pendingMedia=new Set(['image_pending','image_tool_ready','image_saved','sticker_tool_ready','sticker_saved']);
const enc=new TextEncoder();
async function legacySnapshot(db,conversationId,expectedRevision){
  check(validId(conversationId)&&typeof expectedRevision==='string'&&/^[a-f0-9]{64}$/.test(expectedRevision),'cutover_invalid_source');
  // Deliberately bypass normalizing/recovering readers: preflight must not mutate.
  const row=await db.prepare(`SELECT s.state_json,
    EXISTS(SELECT 1 FROM chat_single_runs r WHERE r.conversation_id=c.id) AS single_running,
    EXISTS(SELECT 1 FROM chat_reply_runs r WHERE r.conversation_id=c.id AND r.status='running') AS reply_running,
    EXISTS(SELECT 1 FROM dream_tide_runs r WHERE r.conversation_id=c.id AND r.status='running') AS dream_running
    FROM conversations c JOIN conversation_states s ON s.conversation_id=c.id
    WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL`).bind(conversationId).first();
  check(typeof row?.state_json==='string','cutover_source_missing');
  const revision=await digestBytes(enc.encode(row.state_json));
  check(revision===expectedRevision,'cutover_source_changed');
  check(!row.single_running&&!row.reply_running&&!row.dream_running,'cutover_active_run');
  const state=JSON.parse(row.state_json);
  check(state?.version===4&&Array.isArray(state.turns),'cutover_source_not_v4');
  for(const turn of state.turns)for(const v of Object.values(turn.assistant?.variantsByUserVariant||{}).flat()){
    check(!pendingMedia.has(v?.finish_reason),'cutover_media_pending');
  }
  return {raw:row.state_json,revision};
}
// Explicit input capture for an offline rehearsal runner; no raw text in receipts.
export async function captureLegacyHistoryForRehearsal(db,{conversationId,expectedRevision}){
  return legacySnapshot(db,conversationId,expectedRevision);
}
// Capture provenance before staging the shadow, not by attaching an arbitrary
// already-completed migration with an equal digest. No live entry point calls this.
export async function beginBoundHistoryCutoverRehearsal(db,{conversationId,expectedRevision,migrationId}){
  check(validId(migrationId)&&!migrationId.startsWith('archive-publication-'),'cutover_invalid_migration');
  const source=await legacySnapshot(db,conversationId,expectedRevision);
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_cutover_bindings (migration_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, source_revision TEXT NOT NULL, shadow_id TEXT NOT NULL UNIQUE)').run();
  // A reserved random shadow identity is never supplied by the caller.
  await db.prepare(`INSERT OR IGNORE INTO coast_history_cutover_bindings(migration_id,conversation_id,source_revision,shadow_id)
    SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM conversation_states s JOIN conversations c ON c.id=s.conversation_id
      WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL AND s.state_json=?)`)
    .bind(migrationId,conversationId,expectedRevision,'cutover-'+crypto.randomUUID(),conversationId,source.raw).run();
  const binding=await cutoverBinding(db,{conversationId,expectedRevision,migrationId});
  const plan=await beginHistoryShadow(db,binding.shadow_id,source.raw);
  return {shadow_id:binding.shadow_id,source_revision:source.revision,plan,rehearsal_only:true};
}
async function cutoverBinding(db,{conversationId,expectedRevision,migrationId}){
  const b=await db.prepare('SELECT * FROM coast_history_cutover_bindings WHERE migration_id=?').bind(migrationId).first();
  check(b&&b.conversation_id===conversationId&&b.source_revision===expectedRevision,'cutover_binding_mismatch');
  return b;
}
export async function inspectHistoryCutoverCandidate(db,{conversationId,expectedRevision,migrationId}){
  check(validId(migrationId)&&!migrationId.startsWith('archive-publication-'),'cutover_invalid_migration');
  const first=await legacySnapshot(db,conversationId,expectedRevision);
  const binding=await cutoverBinding(db,{conversationId,expectedRevision,migrationId});
  const verified=await readVerifiedHistoryMigrationRehearsal(db,migrationId);
  const run=await db.prepare('SELECT source_id,target_id FROM coast_history_migration_runs WHERE migration_id=?').bind(migrationId).first();
  check(run?.source_id===binding.shadow_id,'cutover_binding_mismatch');
  check(verified.source_revision===first.revision,'cutover_candidate_source_mismatch');
  // Re-read the exact source and all known activity ledgers after target inspection.
  // This is observation, not a durable write freeze: a later writer can still race.
  const last=await legacySnapshot(db,conversationId,expectedRevision);
  check(last.raw===first.raw,'cutover_source_changed');
  return {conversation_id:conversationId,source_revision:expectedRevision,target_revision:verified.target_revision,
    total_turns:verified.total_turns,total_messages:verified.total_messages,shadow_id:binding.shadow_id,target_id:run.target_id,preflight_passed:true,
    write_freeze_acquired:false,publication_allowed:false,rehearsal_only:true};
}

// Explicit disposable-database setup only. Never called by live schema initialization.
// SQLite triggers cover direct SQL writers, not just callers of chat-store.js.
export async function installHistoryFreezeRehearsal(db,{archiveOnly=false}={}){
  await ensureHistoryWriteLedgers(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_freeze_rehearsal (conversation_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, source_revision TEXT NOT NULL, migration_id TEXT NOT NULL UNIQUE, target_revision TEXT NOT NULL, shadow_id TEXT NOT NULL UNIQUE, target_id TEXT NOT NULL UNIQUE, read_side TEXT NOT NULL, selection_epoch TEXT NOT NULL, history_updated_at INTEGER NOT NULL DEFAULT 0)').run();
  const frozen=(side,col)=>'EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal f WHERE f.conversation_id='+side+'.'+col+')';
  const specs=[];
  for(const [table,col] of [['conversation_states','conversation_id'],['conversations','id'],['coast_history_write_receipts','conversation_id'],['coast_history_write_identities','conversation_id']]){
    specs.push([table,'INSERT',frozen('NEW',col)],[table,'UPDATE',frozen('OLD',col)+' OR '+frozen('NEW',col)],[table,'DELETE',frozen('OLD',col)]);
  }
  for(const table of ['chat_single_runs','chat_reply_runs','dream_tide_runs']){
    const guard=frozen('NEW','conversation_id')+(table==='chat_single_runs'?'':" AND NEW.status='running'")+(['chat_single_runs','chat_reply_runs','dream_tide_runs'].includes(table)?" AND NOT EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=NEW.conversation_id AND read_side='incremental_write')":"");
    specs.push([table,'INSERT',guard],[table,'UPDATE',guard]);
  }
  // Freeze the verified shadow, target, verification receipt and source binding
  // as well as the legacy row. Release by token before any cleanup or restart.
  for(const [table,col,field] of [
    ['coast_history_cutover_bindings','migration_id','migration_id'],
    ['coast_history_migration_runs','migration_id','migration_id'],
    ['coast_history_migration_checks','migration_id','migration_id'],
    ...['roots','turns','parts','verified'].map(t=>['coast_history_shadow_'+t,'conversation_id','shadow_id']),
    ...['heads','ops','parts','turns','message_ids','retired_turns'].map(t=>['coast_history_inc_'+t,'conversation_id','target_id'])
  ]){
    const blocked=side=>'EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal f WHERE f.'+field+'='+side+'.'+col+(field==='target_id'?" AND f.read_side<>'incremental_write'":'')+')';
    specs.push([table,'INSERT',blocked('NEW')],[table,'UPDATE',blocked('OLD')+' OR '+blocked('NEW')],[table,'DELETE',blocked('OLD')]);
  }
  // A failed statement rolls back its containing D1 batch.
  for(const [table,event,guard] of specs){
    if(archiveOnly&&!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first())continue;
    await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_freeze_"+table+"_"+event.toLowerCase()+" BEFORE "+event+" ON "+table+" WHEN "+guard+" BEGIN SELECT RAISE(ABORT,'history_frozen_rehearsal'); END").run();
  }
}
export async function acquireHistoryFreezeRehearsal(db,args){
  const {conversationId,expectedRevision,migrationId}=args;
  const candidate=await inspectHistoryCutoverCandidate(db,args);
  const source=await legacySnapshot(db,conversationId,expectedRevision);
  const token=crypto.randomUUID();
  // The old row and activity ledgers are checked again atomically at admission.
  // Bind the independently verified migration to the exact window, not only its digest.
  const result=await db.prepare(`INSERT OR IGNORE INTO coast_history_freeze_rehearsal(conversation_id,token,source_revision,migration_id,target_revision,shadow_id,target_id,read_side,selection_epoch)
    SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM conversations c JOIN conversation_states s ON s.conversation_id=c.id
      WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL AND s.state_json=?)
    AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)
    AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')
    AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')
    AND EXISTS(SELECT 1 FROM coast_history_migration_runs m
      JOIN coast_history_cutover_bindings b ON b.migration_id=m.migration_id AND b.shadow_id=m.source_id AND b.source_revision=m.source_revision
      JOIN coast_history_migration_checks v ON v.migration_id=m.migration_id AND v.source_epoch=m.source_epoch AND v.target_revision=m.target_revision
      JOIN coast_history_inc_heads h ON h.conversation_id=m.target_id AND h.revision=m.target_revision AND h.next_position=m.total_turns
      JOIN coast_history_shadow_roots r ON r.conversation_id=m.source_id AND r.source_revision=m.source_revision AND r.epoch=m.source_epoch
      JOIN coast_history_shadow_verified sv ON sv.conversation_id=r.conversation_id AND sv.source_revision=r.source_revision AND sv.epoch=r.epoch
      WHERE b.conversation_id=? AND m.migration_id=? AND m.source_id=? AND m.target_id=? AND m.source_revision=? AND m.target_revision=? AND m.complete=1 AND m.cancelled=0 AND v.verified=1 AND v.failed=0 AND v.checked_turns=m.total_turns)`)
      .bind(conversationId,token,expectedRevision,migrationId,candidate.target_revision,candidate.shadow_id,candidate.target_id,'legacy',token,conversationId,source.raw,conversationId,conversationId,conversationId,conversationId,migrationId,candidate.shadow_id,candidate.target_id,expectedRevision,candidate.target_revision).run();
  check(result.meta?.changes===1,'cutover_freeze_conflict');
  return {...candidate,token,selection_epoch:token,read_side:'legacy',write_freeze_acquired:true,publication_allowed:false};
}
export async function releaseHistoryFreezeRehearsal(db,conversationId,token){
  check(validId(conversationId)&&validId(token),'cutover_invalid_freeze');
  const result=await db.prepare("DELETE FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND token=? AND read_side='legacy'").bind(conversationId,token).run();
  check(result.meta?.changes===1,'cutover_freeze_not_owned');
  return {conversation_id:conversationId,released:true,rehearsal_only:true};
}

async function selectedFreeze(db,{conversationId,token,selectionEpoch}){
  check(validId(conversationId)&&validId(token)&&validId(selectionEpoch),'cutover_invalid_selection');
  const row=await db.prepare('SELECT * FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND token=? AND selection_epoch=?').bind(conversationId,token,selectionEpoch).first();
  check(row&&['legacy','incremental'].includes(row.read_side),'cutover_selection_changed');
  return row;
}
// Disposable immutable read view; live chat routes never consult this pointer.
export async function selectFrozenHistoryReadSide(db,args,side){
  check(['legacy','incremental'].includes(side),'cutover_invalid_selection');
  const row=await selectedFreeze(db,args);
  check(row.read_side!==side,'cutover_selection_already_active');
  if(side==='incremental'){
    const receipt=await inspectHistoryCutoverCandidate(db,{conversationId:row.conversation_id,expectedRevision:row.source_revision,migrationId:row.migration_id});
    check(receipt.target_id===row.target_id&&receipt.shadow_id===row.shadow_id&&receipt.target_revision===row.target_revision,'cutover_candidate_changed');
  }
  const epoch=crypto.randomUUID();
  const result=await db.prepare('UPDATE coast_history_freeze_rehearsal SET read_side=?,selection_epoch=? WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side=?').bind(side,epoch,row.conversation_id,row.token,row.selection_epoch,row.read_side).run();
  check(result.meta?.changes===1,'cutover_selection_changed');
  return {conversation_id:row.conversation_id,token:row.token,selection_epoch:epoch,read_side:side,rehearsal_only:true,read_only:true,publication_allowed:false};
}
export async function readFrozenHistoryPage(db,args,{before=null,limit=50}={}){
  const row=await selectedFreeze(db,args);
  check(Number.isSafeInteger(limit)&&limit>=1&&limit<=100,'invalid_incremental_page_limit');
  let page,header;
  if(row.read_side==='incremental'){
    const verified=await readVerifiedHistoryMigrationRehearsal(db,row.migration_id);
    check(verified.target_id===row.target_id&&verified.target_revision===row.target_revision,'cutover_candidate_changed');
    page=await readIncrementalPage(db,row.target_id,{revision:row.target_revision,before,limit});
    header=verified.header;
  }else{
    const source=await legacySnapshot(db,row.conversation_id,row.source_revision);
    const plan=await planHistorySegments(source.raw);
    const end=before===null?plan.turns.length:before;
    check(Number.isSafeInteger(end)&&end>=0&&end<=plan.turns.length,'invalid_incremental_cursor');
    const start=Math.max(0,end-limit);
    page={total_turns:plan.turns.length,next_before:start>0?start:null,turns:plan.turns.slice(start,end).map(t=>({turn_id:t.id,position:t.position,byte_length:t.bytes,sha256:t.sha256,part_count:t.parts}))};
    header=JSON.parse(plan.header_json);
  }
  await selectedFreeze(db,args);
  return {selection_epoch:row.selection_epoch,read_side:row.read_side,total_turns:page.total_turns,next_before:page.next_before,turns:page.turns,header,rehearsal_only:true,read_only:true};
}
export async function readFrozenHistoryTurn(db,args,turnId){
  check(typeof turnId==='string'&&turnId.length>0&&turnId.length<=200,'invalid_incremental_read');
  const row=await selectedFreeze(db,args);
  let result;
  if(row.read_side==='incremental')result=await readIncrementalTurn(db,row.target_id,row.target_revision,turnId);
  else{
    const source=await legacySnapshot(db,row.conversation_id,row.source_revision);
    const turns=JSON.parse(source.raw).turns,position=turns.findIndex(t=>t.id===turnId);
    check(position>=0,'incremental_turn_missing');
    result={position,turn:turns[position]};
  }
  await selectedFreeze(db,args);
  return {selection_epoch:row.selection_epoch,read_side:row.read_side,position:result.position,turn:result.turn,rehearsal_only:true,read_only:true};
}

 // Explicit disposable rehearsal transition. The old source stays frozen;
 // a changed target cannot be selected back to legacy by the read-only API.
export async function beginWritableHistoryRehearsal(db,args){
  const row=await selectedFreeze(db,args);
  check(row.read_side==='incremental','cutover_selection_changed');
  const verified=await inspectHistoryCutoverCandidate(db,{conversationId:row.conversation_id,expectedRevision:row.source_revision,migrationId:row.migration_id});
  check(verified.target_id===row.target_id&&verified.target_revision===row.target_revision,'cutover_candidate_changed');
  const original=await legacySnapshot(db,row.conversation_id,row.source_revision);
  const historyUpdatedAt=Date.parse(JSON.parse(original.raw).updated_at);
  check(Number.isSafeInteger(historyUpdatedAt)&&historyUpdatedAt>0,'cutover_invalid_history_timestamp');
  const epoch=crypto.randomUUID();
  // Preserve the pre-cutover identity ledger, including retired IDs which
  // are not present in the migrated visible history. Old receipts stay in
  // their immutable owner ledger and are consulted by the new write route.
  const gate="EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side='incremental_write' AND target_revision=?)";
  const result=await db.batch([
    db.prepare(`UPDATE coast_history_freeze_rehearsal SET read_side='incremental_write',selection_epoch=?,history_updated_at=? WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side='incremental' AND target_revision=?
      AND NOT EXISTS(SELECT 1 FROM coast_history_write_identities a JOIN coast_history_inc_message_ids b ON a.message_id=b.message_id WHERE a.conversation_id=? AND b.conversation_id=? AND (a.turn_id<>b.turn_id OR a.role<>b.role OR a.parent_id<>b.parent_id))`).bind(epoch,historyUpdatedAt,row.conversation_id,row.token,row.selection_epoch,row.target_revision,row.conversation_id,row.target_id),
    db.prepare("INSERT OR IGNORE INTO coast_history_inc_message_ids(conversation_id,message_id,turn_id,role,parent_id) SELECT ?,message_id,turn_id,role,parent_id FROM coast_history_write_identities WHERE conversation_id=? AND "+gate).bind(row.target_id,row.conversation_id,row.conversation_id,row.token,epoch,row.target_revision),
    db.prepare("UPDATE coast_history_freeze_rehearsal SET selection_epoch=NULL WHERE "+gate+" AND EXISTS(SELECT 1 FROM coast_history_write_identities a WHERE a.conversation_id=? AND NOT EXISTS(SELECT 1 FROM coast_history_inc_message_ids b WHERE b.conversation_id=? AND b.message_id=a.message_id AND b.turn_id=a.turn_id AND b.role=a.role AND b.parent_id=a.parent_id))").bind(row.conversation_id,row.token,epoch,row.target_revision,row.conversation_id,row.target_id)
  ]);
  check(result[0]?.meta?.changes===1,'cutover_identity_conflict');
  return {conversation_id:row.conversation_id,selection_epoch:epoch,rehearsal_only:true,read_side:'incremental_write'};
}
