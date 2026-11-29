// EC-27 bridge from the existing canonical V4 row to a verified rehearsal.
// No route registers this module. Read-only; never claims a lock or switches authority.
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
