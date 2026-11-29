// EC-27 isolated migration rehearsal. Never attached to live history routes.
// A migration target is a separate disposable incremental conversation.
import {digestBytes} from './coast-archive-v2-chunks.js';
import {readHistoryShadowTurn} from './chat-history-shadow.js';
import {beginIncrementalRehearsal,stageIncrementalOperation,publishIncrementalOperation,readIncrementalTurn,INCREMENTAL_REHEARSAL_LIMITS} from './chat-history-incremental.js';
const enc=new TextEncoder();
const check=(ok,code)=>{if(!ok)throw Error(code);};
const valid=x=>typeof x==='string'&&x.length>0&&x.length<=200;
const q=(db,sql,...args)=>db.prepare(sql).bind(...args);
const hash=x=>digestBytes(enc.encode(x));
async function schema(db){
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_migration_runs (migration_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_revision TEXT NOT NULL, source_epoch TEXT NOT NULL, header_json TEXT NOT NULL, header_sha256 TEXT NOT NULL, total_turns INTEGER NOT NULL, total_messages INTEGER NOT NULL, target_id TEXT NOT NULL UNIQUE, target_revision TEXT, next_position INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0)').run();
}
async function sourceRoot(db,id,revision){
  const row=await q(db,'SELECT r.* FROM coast_history_shadow_roots r JOIN coast_history_shadow_verified v ON v.conversation_id=r.conversation_id AND v.source_revision=r.source_revision AND v.epoch=r.epoch WHERE r.conversation_id=? AND r.source_revision=?',id,revision).first();
  check(row&&await hash(row.header_json)===row.header_sha256,'migration_source_not_verified');
  return row;
}
async function runRow(db,id){return q(db,'SELECT * FROM coast_history_migration_runs WHERE migration_id=?',id).first();}
const sourceGate='EXISTS(SELECT 1 FROM coast_history_shadow_roots r JOIN coast_history_shadow_verified v ON v.conversation_id=r.conversation_id AND v.source_revision=r.source_revision AND v.epoch=r.epoch WHERE r.conversation_id=? AND r.source_revision=? AND r.epoch=?)';
const targetGate='EXISTS(SELECT 1 FROM coast_history_inc_heads h WHERE h.conversation_id=? AND h.revision=? AND h.next_position=?)';
function sameSource(row,root){
  check(root.epoch===row.source_epoch&&root.header_json===row.header_json&&root.header_sha256===row.header_sha256&&root.turn_count===row.total_turns&&root.message_count===row.total_messages,'migration_source_changed');
}
function progress(row){
  return {migration_id:row.migration_id,source_revision:row.source_revision,target_revision:row.target_revision,completed_turns:row.next_position,total_turns:row.total_turns,total_messages:row.total_messages,complete:row.complete===1,rehearsal_only:true,production_publication_pending:true};
}
export async function beginHistoryMigrationRehearsal(db,{migrationId,sourceId,sourceRevision}){
  check(valid(migrationId)&&valid(sourceId)&&typeof sourceRevision==='string'&&/^[0-9a-f]{64}$/.test(sourceRevision),'invalid_migration_identity');
  await schema(db);
  const prior=await runRow(db,migrationId);
  check(!prior?.cancelled,'migration_cancelled');
  const root=await sourceRoot(db,sourceId,sourceRevision);
  // Allocate a unique staging target. A replay resumes the existing run.
  await q(db,'INSERT OR IGNORE INTO coast_history_migration_runs(migration_id,source_id,source_revision,source_epoch,header_json,header_sha256,total_turns,total_messages,target_id) SELECT ?,?,?,?,?,?,?,?,? WHERE '+sourceGate,migrationId,sourceId,sourceRevision,root.epoch,root.header_json,root.header_sha256,root.turn_count,root.message_count,'migration-'+crypto.randomUUID(),sourceId,sourceRevision,root.epoch).run();
  let row=await runRow(db,migrationId);
  check(row&&row.source_id===sourceId&&row.source_revision===sourceRevision,'migration_id_reused_or_source_changed');sameSource(row,root);
  check(!row.cancelled,'migration_cancelled');
  if(!row.target_revision){
    const head=await beginIncrementalRehearsal(db,row.target_id,{migrationId});
    check(head.next_position===0,'migration_target_changed');
    await q(db,'UPDATE coast_history_migration_runs SET target_revision=? WHERE migration_id=? AND cancelled=0 AND target_revision IS NULL AND '+sourceGate,head.revision,migrationId,sourceId,sourceRevision,row.source_epoch).run();
    row=await runRow(db,migrationId);
  }
  check(!row.cancelled,'migration_cancelled');
  check(row.target_revision,'migration_initialization_unconfirmed');
  sameSource(row,await sourceRoot(db,sourceId,sourceRevision));
  return progress(row);
}
export async function stepHistoryMigrationRehearsal(db,migrationId){
  check(valid(migrationId),'invalid_migration_identity');
  const row=await runRow(db,migrationId);
  check(!row?.cancelled,'migration_cancelled');
  check(row?.target_revision,'migration_not_initialized');
  sameSource(row,await sourceRoot(db,row.source_id,row.source_revision));
  if(row.complete){await completedRun(db,migrationId);return progress(row);}
  if(row.next_position===row.total_turns){
    // Only the run's own current revision may be marked complete.
    const turns=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_turns WHERE conversation_id=? AND deleted=0',row.target_id).first();
    const messages=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=?',row.target_id).first();
    check(turns.n===row.total_turns&&messages.n===row.total_messages,'migration_final_count_mismatch');
    const result=await q(db,'UPDATE coast_history_migration_runs SET complete=1 WHERE migration_id=? AND cancelled=0 AND complete=0 AND next_position=total_turns AND target_revision=? AND '+sourceGate+' AND '+targetGate,migrationId,row.target_revision,row.source_id,row.source_revision,row.source_epoch,row.target_id,row.target_revision,row.total_turns).run();
    const current=await runRow(db,migrationId);
    check(!current.cancelled,'migration_cancelled');
    check(result.meta?.changes===1||current.complete===1,'migration_completion_unconfirmed');
    sameSource(current,await sourceRoot(db,row.source_id,row.source_revision));
    const head=await q(db,'SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',row.target_id).first();
    check(head?.revision===current.target_revision&&head.next_position===current.total_turns,'migration_target_changed');
    return progress(current);
  }
  const slot=await q(db,'SELECT turn_id,byte_length FROM coast_history_shadow_turns WHERE conversation_id=? AND position=?',row.source_id,row.next_position).first();
  check(slot&&slot.byte_length<=INCREMENTAL_REHEARSAL_LIMITS.turn_bytes,'migration_turn_missing_or_over_limit');
  const original=await readHistoryShadowTurn(db,row.source_id,row.source_revision,slot.turn_id);
  check(original.position===row.next_position,'migration_source_order_changed');
  sameSource(row,await sourceRoot(db,row.source_id,row.source_revision));
  const op={operationId:'migration-turn-'+row.next_position,baseRevision:row.target_revision,kind:'append',turnId:slot.turn_id,turn:original.turn};
  // The deterministic operation ID allows retry after publish but before checkpoint.
  const staged=await stageIncrementalOperation(db,row.target_id,op,0);
  for(let i=1;i<staged.part_count;i++)await stageIncrementalOperation(db,row.target_id,op,i);
  const receipt=await publishIncrementalOperation(db,row.target_id,op.operationId);
  const restored=await readIncrementalTurn(db,row.target_id,receipt.revision,slot.turn_id);
  check(restored.position===row.next_position&&JSON.stringify(restored.turn)===JSON.stringify(original.turn),'migration_turn_compare_failed');
  const result=await q(db,'UPDATE coast_history_migration_runs SET next_position=next_position+1,target_revision=? WHERE migration_id=? AND cancelled=0 AND complete=0 AND next_position=? AND target_revision=? AND '+sourceGate+' AND '+targetGate,receipt.revision,migrationId,row.next_position,row.target_revision,row.source_id,row.source_revision,row.source_epoch,row.target_id,receipt.revision,row.next_position+1).run();
  const current=await runRow(db,migrationId);
  check(!current.cancelled,'migration_cancelled');
  check(result.meta?.changes===1||(current.next_position===row.next_position+1&&current.target_revision===receipt.revision),'migration_checkpoint_unconfirmed');
  sameSource(current,await sourceRoot(db,row.source_id,row.source_revision));
  return progress(current);
}
export async function readCompletedHistoryMigrationRehearsal(db,migrationId){
  const row=await runRow(db,migrationId);
  check(!row?.cancelled,'migration_cancelled');
  check(row?.complete===1,'migration_not_complete');
  sameSource(row,await sourceRoot(db,row.source_id,row.source_revision));
  const head=await q(db,'SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',row.target_id).first();
  check(head?.revision===row.target_revision&&head.next_position===row.total_turns,'migration_target_changed');
  return {...progress(row),target_id:row.target_id,header:JSON.parse(row.header_json)};
}

// Independent, resumable verification of a completed rehearsal copy.
// This receipt is deliberately separate from the copy-complete checkpoint.
async function completedRun(db,id){
  check(valid(id),'invalid_migration_identity');
  const row=await runRow(db,id);check(!row?.cancelled,'migration_cancelled');check(row?.complete===1,'migration_not_complete');
  sameSource(row,await sourceRoot(db,row.source_id,row.source_revision));
  const head=await q(db,'SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',row.target_id).first();
  check(head?.revision===row.target_revision&&head.next_position===row.total_turns,'migration_target_changed');
  return row;
}
async function verificationSchema(db){
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_migration_checks (migration_id TEXT PRIMARY KEY, source_epoch TEXT NOT NULL, target_revision TEXT NOT NULL, check_epoch TEXT NOT NULL, checked_turns INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS coast_history_inc_message_turn ON coast_history_inc_message_ids(conversation_id,turn_id)').run();
}
async function verificationRow(db,id){return q(db,'SELECT * FROM coast_history_migration_checks WHERE migration_id=?',id).first();}
function checkBinding(row,v){
  check(v&&v.source_epoch===row.source_epoch&&v.target_revision===row.target_revision&&Number.isSafeInteger(v.checked_turns)&&v.checked_turns>=0&&v.checked_turns<=row.total_turns,'migration_verification_not_current');
}
function verificationProgress(row,v){
  return {...progress(row),checked_turns:v.checked_turns,verification_failed:v.failed===1,verified:v.verified===1&&v.failed===0&&v.checked_turns===row.total_turns};
}
const copyGate='EXISTS(SELECT 1 FROM coast_history_migration_runs m WHERE m.migration_id=? AND m.cancelled=0 AND m.complete=1 AND m.source_epoch=? AND m.target_revision=?)';
function gates(row){
  return [row.migration_id,row.source_epoch,row.target_revision,row.source_id,row.source_revision,row.source_epoch,row.target_id,row.target_revision,row.total_turns];
}
export async function beginHistoryMigrationVerification(db,migrationId,{restart=false}={}){
  const row=await completedRun(db,migrationId);await verificationSchema(db);
  const epoch=crypto.randomUUID();
  const base='INSERT INTO coast_history_migration_checks(migration_id,source_epoch,target_revision,check_epoch) SELECT ?,?,?,? WHERE '+copyGate+' AND '+sourceGate+' AND '+targetGate;
  const conflict=restart?' ON CONFLICT(migration_id) DO UPDATE SET source_epoch=excluded.source_epoch,target_revision=excluded.target_revision,check_epoch=excluded.check_epoch,checked_turns=0,failed=0,verified=0':' ON CONFLICT(migration_id) DO NOTHING';
  await q(db,base+conflict,migrationId,row.source_epoch,row.target_revision,epoch,...gates(row)).run();
  const current=await completedRun(db,migrationId),v=await verificationRow(db,migrationId);checkBinding(current,v);
  if(restart)check(v.check_epoch===epoch,'migration_verification_restarted');
  return verificationProgress(current,v);
}
function identities(turn){
  const users=turn.user.variants;
  const entries=users.map(v=>({message_id:v.id,role:'user',parent_id:''}));
  for(const [key,list] of Object.entries(turn.assistant.variantsByUserVariant))
    for(const v of list)entries.push({message_id:v.id,role:'assistant',parent_id:users[Number(key)]?.id??''});
  return entries;
}
async function verifyCopiedTurn(db,row,position){
  const source=await q(db,'SELECT turn_id,byte_length,sha256,part_count FROM coast_history_shadow_turns WHERE conversation_id=? AND position=?',row.source_id,position).first();
  check(source&&source.byte_length<=INCREMENTAL_REHEARSAL_LIMITS.turn_bytes,'migration_verification_source_missing');
  const original=await readHistoryShadowTurn(db,row.source_id,row.source_revision,source.turn_id);
  const copy=await readIncrementalTurn(db,row.target_id,row.target_revision,source.turn_id);
  check(original.position===position&&copy.position===position&&JSON.stringify(original.turn)===JSON.stringify(copy.turn),'migration_verification_turn_mismatch');
  const index=await q(db,'SELECT t.turn_id,t.deleted,o.byte_length,o.sha256,o.part_count FROM coast_history_inc_turns t JOIN coast_history_inc_ops o ON o.conversation_id=t.conversation_id AND o.op_id=t.op_id WHERE t.conversation_id=? AND t.position=?',row.target_id,position).first();
  check(index&&index.turn_id===source.turn_id&&index.deleted===0&&index.byte_length===source.byte_length&&index.sha256===source.sha256&&index.part_count===source.part_count,'migration_verification_index_mismatch');
  const actual=(await q(db,'SELECT message_id,role,parent_id FROM coast_history_inc_message_ids WHERE conversation_id=? AND turn_id=?',row.target_id,source.turn_id).all()).results||[];
  const expected=identities(original.turn),byId=new Map(actual.map(v=>[v.message_id,v]));
  check(actual.length===expected.length&&expected.every(v=>{const a=byId.get(v.message_id);return a?.role===v.role&&a.parent_id===v.parent_id;}),'migration_verification_identity_mismatch');
}
export async function stepHistoryMigrationVerification(db,migrationId){
  const row=await completedRun(db,migrationId);
  const v=await verificationRow(db,migrationId);checkBinding(row,v);
  check(v.failed===0,'migration_verification_restart_required');
  if(v.verified===1)return verificationProgress(row,v);
  const final=v.checked_turns===row.total_turns;
  try{
    if(!final)await verifyCopiedTurn(db,row,v.checked_turns);
    else{
      const turns=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_turns WHERE conversation_id=?',row.target_id).first();
      const messages=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=?',row.target_id).first();
      check(turns.n===row.total_turns&&messages.n===row.total_messages,'migration_verification_count_mismatch');
    }
  }catch(error){
    // A detected failure invalidates this scan, not a newer restarted scan.
    await q(db,'UPDATE coast_history_migration_checks SET failed=1,verified=0 WHERE migration_id=? AND check_epoch=?',migrationId,v.check_epoch).run();
    throw error;
  }
  const set=final?'verified=1':'checked_turns=checked_turns+1';
  const result=await q(db,'UPDATE coast_history_migration_checks SET '+set+' WHERE migration_id=? AND check_epoch=? AND checked_turns=? AND failed=0 AND verified=0 AND '+copyGate+' AND '+sourceGate+' AND '+targetGate,migrationId,v.check_epoch,v.checked_turns,...gates(row)).run();
  const current=await completedRun(db,migrationId),next=await verificationRow(db,migrationId);checkBinding(current,next);
  check(next.check_epoch===v.check_epoch,'migration_verification_restarted');
  check(next.failed===0&&(result.meta?.changes===1||(final?next.verified===1:next.checked_turns>v.checked_turns)),'migration_verification_checkpoint_unconfirmed');
  return verificationProgress(current,next);
}
export async function readVerifiedHistoryMigrationRehearsal(db,migrationId){
  const row=await completedRun(db,migrationId),v=await verificationRow(db,migrationId);checkBinding(row,v);
  check(v.verified===1&&v.failed===0&&v.checked_turns===row.total_turns,'migration_verification_incomplete');
  return {...verificationProgress(row,v),target_id:row.target_id,header:JSON.parse(row.header_json)};
}

// Cancellation is an explicit destructive action on a disposable target only.
// Keep the run ID as a tombstone so delayed initializers cannot resurrect it.
export async function cancelHistoryMigrationRehearsal(db,migrationId){
  check(valid(migrationId),'invalid_migration_identity');
  const row=await runRow(db,migrationId);check(row,'migration_not_initialized');
  check(row.target_id!==row.source_id&&/^migration-[a-f0-9-]{36}$/.test(row.target_id),'migration_target_not_disposable');
  await verificationSchema(db);
  const gate='EXISTS(SELECT 1 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND cancelled=1)';
  await db.batch([
    q(db,'UPDATE coast_history_migration_runs SET cancelled=1 WHERE migration_id=? AND target_id=?',migrationId,row.target_id),
    q(db,'DELETE FROM coast_history_inc_heads WHERE conversation_id=? AND '+gate,row.target_id,migrationId,row.target_id),
    q(db,'DELETE FROM coast_history_migration_checks WHERE migration_id=? AND '+gate,migrationId,migrationId,row.target_id)
  ]);
  const current=await runRow(db,migrationId);
  check(current.cancelled===1,'migration_cancellation_unconfirmed');
  return {migration_id:migrationId,cancelled:true,cleanup_pending:true,rehearsal_only:true};
}
const cleanupTables=['parts','ops','turns','message_ids'];
export async function cleanupCancelledHistoryMigration(db,migrationId,{limit=32}={}){
  check(valid(migrationId)&&Number.isSafeInteger(limit)&&limit>=1&&limit<=64,'invalid_migration_cleanup_limit');
  const row=await runRow(db,migrationId);
  check(row?.cancelled===1&&row.target_id!==row.source_id&&/^migration-[a-f0-9-]{36}$/.test(row.target_id),'migration_not_cancelled');
  const gate='EXISTS(SELECT 1 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND cancelled=1) AND NOT EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=?)';
  // Each invocation deletes at most one bounded batch, with no large BLOB reads.
  for(const table of cleanupTables){
    const name='coast_history_inc_'+table;
    const result=await q(db,'DELETE FROM '+name+' WHERE rowid IN (SELECT rowid FROM '+name+' WHERE conversation_id=? LIMIT ?) AND '+gate,row.target_id,limit,migrationId,row.target_id,row.target_id).run();
    if(result.meta?.changes>0)return {migration_id:migrationId,cancelled:true,removed:result.meta.changes,cleanup_pending:true,rehearsal_only:true};
  }
  const head=await q(db,'SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',row.target_id).first();
  check(!head,'migration_cleanup_target_changed');
  return {migration_id:migrationId,cancelled:true,removed:0,cleanup_pending:false,rehearsal_only:true};
}
