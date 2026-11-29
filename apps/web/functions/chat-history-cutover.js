// EC-27 bridge from the existing canonical V4 row to a verified rehearsal.
// No route registers this module. Preflight is read-only; optional disposable freeze never switches authority.
import {digestBytes} from './coast-archive-v2-chunks.js';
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
export async function inspectHistoryCutoverCandidate(db,{conversationId,expectedRevision,migrationId}){
  check(validId(migrationId),'cutover_invalid_migration');
  const first=await legacySnapshot(db,conversationId,expectedRevision);
  const verified=await readVerifiedHistoryMigrationRehearsal(db,migrationId);
  check(verified.source_revision===first.revision,'cutover_candidate_source_mismatch');
  // Re-read the exact source and all known activity ledgers after target inspection.
  // This is observation, not a durable write freeze: a later writer can still race.
  const last=await legacySnapshot(db,conversationId,expectedRevision);
  check(last.raw===first.raw,'cutover_source_changed');
  return {conversation_id:conversationId,source_revision:expectedRevision,target_revision:verified.target_revision,
    total_turns:verified.total_turns,total_messages:verified.total_messages,preflight_passed:true,
    write_freeze_acquired:false,publication_allowed:false,rehearsal_only:true};
}

// Explicit disposable-database setup only. Never called by live schema initialization.
// SQLite triggers cover direct SQL writers, not just callers of chat-store.js.
export async function installHistoryFreezeRehearsal(db){
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_freeze_rehearsal (conversation_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, source_revision TEXT NOT NULL, migration_id TEXT NOT NULL, target_revision TEXT NOT NULL)').run();
  const frozen=(side,col)=>'EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal f WHERE f.conversation_id='+side+'.'+col+')';
  const specs=[];
  for(const [table,col] of [['conversation_states','conversation_id'],['conversations','id']]){
    specs.push([table,'INSERT',frozen('NEW',col)],[table,'UPDATE',frozen('OLD',col)+' OR '+frozen('NEW',col)],[table,'DELETE',frozen('OLD',col)]);
  }
  for(const table of ['chat_single_runs','chat_reply_runs','dream_tide_runs']){
    const guard=frozen('NEW','conversation_id')+(table==='chat_single_runs'?'':" AND NEW.status='running'");
    specs.push([table,'INSERT',guard],[table,'UPDATE',guard]);
  }
  // A failed statement rolls back its containing D1 batch.
  for(const [table,event,guard] of specs){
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
  const result=await db.prepare(`INSERT OR IGNORE INTO coast_history_freeze_rehearsal(conversation_id,token,source_revision,migration_id,target_revision)
    SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM conversations c JOIN conversation_states s ON s.conversation_id=c.id
      WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL AND s.state_json=?)
    AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)
    AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')
    AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')
    AND EXISTS(SELECT 1 FROM coast_history_migration_runs m
      JOIN coast_history_migration_checks v ON v.migration_id=m.migration_id AND v.source_epoch=m.source_epoch AND v.target_revision=m.target_revision
      JOIN coast_history_inc_heads h ON h.conversation_id=m.target_id AND h.revision=m.target_revision AND h.next_position=m.total_turns
      JOIN coast_history_shadow_roots r ON r.conversation_id=m.source_id AND r.source_revision=m.source_revision AND r.epoch=m.source_epoch
      JOIN coast_history_shadow_verified sv ON sv.conversation_id=r.conversation_id AND sv.source_revision=r.source_revision AND sv.epoch=r.epoch
      WHERE m.migration_id=? AND m.source_revision=? AND m.target_revision=? AND m.complete=1 AND m.cancelled=0 AND v.verified=1 AND v.failed=0 AND v.checked_turns=m.total_turns)`)
      .bind(conversationId,token,expectedRevision,migrationId,candidate.target_revision,conversationId,source.raw,conversationId,conversationId,conversationId,migrationId,expectedRevision,candidate.target_revision).run();
  check(result.meta?.changes===1,'cutover_freeze_conflict');
  return {...candidate,token,write_freeze_acquired:true,publication_allowed:false};
}
export async function releaseHistoryFreezeRehearsal(db,conversationId,token){
  check(validId(conversationId)&&validId(token),'cutover_invalid_freeze');
  const result=await db.prepare('DELETE FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND token=?').bind(conversationId,token).run();
  check(result.meta?.changes===1,'cutover_freeze_not_owned');
  return {conversation_id:conversationId,released:true,rehearsal_only:true};
}
