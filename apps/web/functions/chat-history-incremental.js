// EC-27 rehearsal only. Separate tables; no live route or automatic migration.
import {digestBytes} from './coast-archive-v2-chunks.js';
import {HISTORY_SEGMENT_BYTES} from './chat-history-shadow.js';
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true});
const check=(ok,code)=>{if(!ok)throw Error(code);};
const identity=x=>typeof x==='string'&&x.length>0&&x.length<=200;
const bytes=x=>enc.encode(x);
const asBytes=x=>x instanceof ArrayBuffer?new Uint8Array(x):ArrayBuffer.isView(x)?new Uint8Array(x.buffer,x.byteOffset,x.byteLength):Uint8Array.from(x);
const MAX_TURN_BYTES=16*1024*1024, MAX_IDS_BYTES=128*1024;
export const INCREMENTAL_REHEARSAL_LIMITS={turn_bytes:MAX_TURN_BYTES,message_ids_bytes:MAX_IDS_BYTES,part_bytes:HISTORY_SEGMENT_BYTES};
const q=(db,sql,...args)=>db.prepare(sql).bind(...args);
export async function ensureIncrementalSchema(db){
  for(const sql of [
    'CREATE TABLE IF NOT EXISTS coast_history_inc_heads (conversation_id TEXT PRIMARY KEY, revision TEXT NOT NULL, next_position INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_ops (conversation_id TEXT NOT NULL, op_id TEXT NOT NULL, base_revision TEXT NOT NULL, kind TEXT NOT NULL, turn_id TEXT NOT NULL, byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL, part_count INTEGER NOT NULL, message_ids TEXT NOT NULL, part_hashes TEXT NOT NULL, published_revision TEXT, prune_started INTEGER NOT NULL DEFAULT 0, pruned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(conversation_id,op_id))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_parts (conversation_id TEXT NOT NULL, op_id TEXT NOT NULL, part_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(conversation_id,op_id,part_index))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_turns (conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL, op_id TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(conversation_id,turn_id), UNIQUE(conversation_id,position))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_retired_turns (conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, original_position INTEGER, PRIMARY KEY(conversation_id,turn_id))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_message_ids (conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL, role TEXT NOT NULL, parent_id TEXT NOT NULL, PRIMARY KEY(conversation_id,message_id))'
  ])await db.prepare(sql).run();
}
export async function beginIncrementalRehearsal(db,id,{migrationId=null,archiveSessionId=null}={}){
  check(identity(id),'invalid_incremental_id');await ensureIncrementalSchema(db);
  if(migrationId!==null){
    check(identity(migrationId),'invalid_migration_identity');
    await q(db,'INSERT OR IGNORE INTO coast_history_inc_heads(conversation_id,revision,next_position) SELECT ?,?,0 WHERE EXISTS(SELECT 1 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND cancelled=0)',id,crypto.randomUUID(),migrationId,id).run();
  }else if(archiveSessionId!==null){
    check(id.startsWith('archive-restore-')&&identity(archiveSessionId),'invalid_archive_restore_identity');
    await q(db,"INSERT OR IGNORE INTO coast_history_inc_heads(conversation_id,revision,next_position) SELECT ?,?,0 WHERE EXISTS(SELECT 1 FROM coast_archive_segmented_targets t JOIN coast_archive_sessions s ON s.id=t.session_id WHERE t.target_id=? AND t.session_id=? AND s.expires_at>?)",id,crypto.randomUUID(),id,archiveSessionId,Date.now()).run();
  }else{
    // Migration and archive targets can only be initialized by their owner.
    check(!id.startsWith('migration-')&&!id.startsWith('archive-restore-'),'incremental_reserved_id');
    await q(db,'INSERT OR IGNORE INTO coast_history_inc_heads(conversation_id,revision,next_position) VALUES(?,?,0)',id,crypto.randomUUID()).run();
  }
  const head=await q(db,'SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(head,'incremental_initialization_unconfirmed');return head;
}
async function describe(input){
  const {operationId,baseRevision,kind,turnId,turn}=input;
  check(identity(operationId)&&identity(baseRevision)&&identity(turnId)&&['append','replace','delete'].includes(kind),'invalid_incremental_operation');
  let data=new Uint8Array(),ids=[];
  if(kind==='delete'){check(turn==null,'unexpected_incremental_turn');}
  else{
    check(turn?.id===turnId&&Array.isArray(turn.user?.variants)&&turn.assistant?.variantsByUserVariant&&typeof turn.assistant.variantsByUserVariant==='object'&&!Array.isArray(turn.assistant.variantsByUserVariant),'invalid_incremental_turn');
    // Branch slots are positional in V4. Persist the parent user ID instead:
    // deleting a preceding user variant may renumber a slot without moving a reply.
    const users=turn.user.variants;
    ids=users.map(v=>({id:v?.id,role:'user',parent_id:''}));
    for(const [key,variants] of Object.entries(turn.assistant.variantsByUserVariant)){
      const index=Number(key);
      check(Number.isSafeInteger(index)&&index>=0&&String(index)===key&&index<Math.max(1,users.length)&&Array.isArray(variants),'invalid_incremental_branches');
      for(const v of variants)ids.push({id:v?.id,role:'assistant',parent_id:users[index]?.id??''});
    }
    check(ids.every(v=>identity(v.id)&&(v.parent_id===''||identity(v.parent_id)))&&new Set(ids.map(v=>v.id)).size===ids.length,'invalid_or_duplicate_message_id');
    data=bytes(JSON.stringify(turn));check(data.length<=MAX_TURN_BYTES,'incremental_turn_too_large');
  }
  const messageIds=JSON.stringify(ids);check(bytes(messageIds).length<=MAX_IDS_BYTES,'incremental_message_index_too_large');
  const partHashes=[];
  for(let i=0;i<data.length;i+=HISTORY_SEGMENT_BYTES)partHashes.push(await digestBytes(data.subarray(i,i+HISTORY_SEGMENT_BYTES)));
  return {operationId,baseRevision,kind,turnId,data,messageIds,sha:await digestBytes(data),count:partHashes.length,partHashes:JSON.stringify(partHashes)};
}
async function opRow(db,id,op){return q(db,'SELECT * FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=?',id,op).first();}
const hex=/^[a-f0-9]{64}$/;
function matches(row,p){return row&&row.base_revision===p.baseRevision&&row.kind===p.kind&&row.turn_id===p.turnId&&row.byte_length===(p.data?.length??p.byteLength)&&row.sha256===p.sha&&row.part_count===p.count&&row.message_ids===p.messageIds&&row.part_hashes===p.partHashes;}
function manifest(row){
  check(Number.isSafeInteger(row.byte_length)&&row.byte_length>=0&&row.byte_length<=MAX_TURN_BYTES&&row.part_count===Math.ceil(row.byte_length/HISTORY_SEGMENT_BYTES)&&hex.test(row.sha256),'invalid_incremental_metadata');
  const hashes=JSON.parse(row.part_hashes);
  check(Array.isArray(hashes)&&hashes.length===row.part_count&&hashes.every(h=>typeof h==='string'&&hex.test(h)),'invalid_incremental_manifest');
  return hashes;
}
export async function describeIncrementalOperation(input){
  const p=await describe(input);
  return {operationId:p.operationId,baseRevision:p.baseRevision,kind:p.kind,turnId:p.turnId,byteLength:p.data.length,sha256:p.sha,partHashes:JSON.parse(p.partHashes),messageIds:JSON.parse(p.messageIds)};
}
export async function stageIncrementalManifest(db,id,input){
  check(identity(id)&&identity(input?.operationId)&&identity(input.baseRevision)&&identity(input.turnId)&&['append','replace','delete'].includes(input.kind),'invalid_incremental_operation');
  const {operationId,baseRevision,kind,turnId,byteLength,sha256,partHashes,messageIds}=input;
  check(Number.isSafeInteger(byteLength)&&byteLength>=0&&byteLength<=MAX_TURN_BYTES&&typeof sha256==='string'&&hex.test(sha256)&&Array.isArray(partHashes)&&partHashes.length===Math.ceil(byteLength/HISTORY_SEGMENT_BYTES)&&partHashes.every(h=>typeof h==='string'&&hex.test(h)),'invalid_incremental_manifest');
  check(Array.isArray(messageIds)&&messageIds.every(v=>identity(v?.id)&&['user','assistant'].includes(v.role)&&typeof v.parent_id==='string'&&(v.parent_id===''||identity(v.parent_id))&&(v.role!=='user'||v.parent_id===''))&&new Set(messageIds.map(v=>v.id)).size===messageIds.length,'invalid_or_duplicate_message_id');
  const ids=JSON.stringify(messageIds);
  check(bytes(ids).length<=MAX_IDS_BYTES,'incremental_message_index_too_large');
  check(kind==='delete'?byteLength===0&&messageIds.length===0&&sha256===await digestBytes(new Uint8Array()):byteLength>0,'invalid_incremental_manifest');
  const p={operationId,baseRevision,kind,turnId,byteLength,sha:sha256,count:partHashes.length,messageIds:ids,partHashes:JSON.stringify(partHashes)};
  await q(db,'INSERT OR IGNORE INTO coast_history_inc_ops(conversation_id,op_id,base_revision,kind,turn_id,byte_length,sha256,part_count,message_ids,part_hashes) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?)',id,p.operationId,p.baseRevision,p.kind,p.turnId,p.byteLength,p.sha,p.count,p.messageIds,p.partHashes,id,p.baseRevision).run();
  const row=await opRow(db,id,p.operationId);
  check(row,'incremental_base_changed');check(matches(row,p),'incremental_operation_id_reused');
  check(!row.prune_started,'incremental_operation_pruned');
  return {operation_id:p.operationId,part_count:p.count,publication_pending:!row.published_revision};
}
export async function stageIncrementalPart(db,id,operationId,partIndex,value){
  check(identity(id)&&identity(operationId),'invalid_incremental_operation');
  const row=await opRow(db,id,operationId);check(row,'incremental_operation_missing');
  check(!row.prune_started,'incremental_operation_pruned');
  const hashes=manifest(row);
  check(Number.isSafeInteger(partIndex)&&partIndex>=0&&partIndex<row.part_count,'invalid_incremental_part');
  const length=Math.min(HISTORY_SEGMENT_BYTES,row.byte_length-partIndex*HISTORY_SEGMENT_BYTES);
  check((value instanceof ArrayBuffer||ArrayBuffer.isView(value))&&value.byteLength===length,'incremental_part_length');
  const chunk=asBytes(value).slice();
  check(await digestBytes(chunk)===hashes[partIndex],'incremental_part_digest');
  await q(db,'INSERT OR IGNORE INTO coast_history_inc_parts(conversation_id,op_id,part_index,data) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=? AND published_revision IS NULL AND prune_started=0) AND EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?)',id,operationId,partIndex,chunk,id,operationId,id,row.base_revision).run();
  const stored=await q(db,'SELECT data FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=? AND part_index=?',id,operationId,partIndex).first();
  check(stored&&await digestBytes(asBytes(stored.data))===hashes[partIndex],'incremental_part_unconfirmed');
  return {operation_id:operationId,part_index:partIndex,sha256:hashes[partIndex],publication_pending:!row.published_revision};
}
// Compatibility helper for isolated callers that still have a whole turn.
export async function stageIncrementalOperation(db,id,input,partIndex=null){
  const p=await describe(input);
  check(p.kind==='delete'?partIndex===null:Number.isSafeInteger(partIndex)&&partIndex>=0&&partIndex<p.count,'invalid_incremental_part');
  const staged=await stageIncrementalManifest(db,id,{operationId:p.operationId,baseRevision:p.baseRevision,kind:p.kind,turnId:p.turnId,byteLength:p.data.length,sha256:p.sha,partHashes:JSON.parse(p.partHashes),messageIds:JSON.parse(p.messageIds)});
  if(p.kind!=='delete')await stageIncrementalPart(db,id,p.operationId,partIndex,p.data.subarray(partIndex*HISTORY_SEGMENT_BYTES,(partIndex+1)*HISTORY_SEGMENT_BYTES));
  return staged;
}
async function readOperationData(db,id,row){
  check(Number.isSafeInteger(row.byte_length)&&row.byte_length>=0&&row.byte_length<=MAX_TURN_BYTES&&row.part_count===Math.ceil(row.byte_length/HISTORY_SEGMENT_BYTES),'invalid_incremental_metadata');
  const hashes=manifest(row);
  const count=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=?',id,row.op_id).first();
  check(count.n===row.part_count,'incremental_parts_incomplete');
  const data=new Uint8Array(row.byte_length);let offset=0;
  for(let i=0;i<row.part_count;i++){
    const part=await q(db,'SELECT data FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=? AND part_index=?',id,row.op_id,i).first();
    check(part,'incremental_parts_incomplete');const chunk=asBytes(part.data);
    check(chunk.length===Math.min(HISTORY_SEGMENT_BYTES,data.length-offset),'incremental_part_length');
    check(await digestBytes(chunk)===hashes[i],'incremental_part_digest');
    data.set(chunk,offset);offset+=chunk.length;
  }
  check(await digestBytes(data)===row.sha256,'incremental_part_digest');
  const turn=row.kind==='delete'?null:JSON.parse(dec.decode(data));
  const p=await describe({operationId:row.op_id,baseRevision:row.base_revision,kind:row.kind,turnId:row.turn_id,turn});
  check(matches(row,p),'incremental_manifest_mismatch');return turn;
}
const receipt=row=>({operation_id:row.op_id,revision:row.published_revision,base_revision:row.base_revision,rehearsal_only:true});
// Internal trusted SQL composition only; no network input may supply SQL or effects.
export async function publishIncrementalOperation(db,id,operationId,{admissionSql='',admissionArgs=[],effects=null,includeCommitOutcome=false}={}){
  check(identity(id)&&identity(operationId),'invalid_incremental_operation');
  const row=await opRow(db,id,operationId);check(row,'incremental_operation_missing');
  if(row.published_revision)return includeCommitOutcome?{...receipt(row),replayed:true}:receipt(row);
  check(!row.prune_started,'incremental_operation_pruned');
  await readOperationData(db,id,row);
  const revision=crypto.randomUUID(),append=row.kind==='append';
  check(typeof admissionSql==='string'&&Array.isArray(admissionArgs)&&(effects===null||typeof effects==='function'),'invalid_incremental_transaction');
  const admission=admissionSql?' AND ('+admissionSql+')':'';
  // CAS the head first; every subsequent mutation is conditional on this
  // unique candidate revision. D1 batch commits or rolls back as one unit.
  const target=append?'NOT EXISTS(SELECT 1 FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=?) AND NOT EXISTS(SELECT 1 FROM coast_history_inc_retired_turns WHERE conversation_id=? AND turn_id=?) AND NOT EXISTS(SELECT 1 FROM coast_history_inc_message_ids WHERE conversation_id=? AND turn_id=?)':'EXISTS(SELECT 1 FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=? AND deleted=0)';
  const gate='EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?)';
  const stmts=[
    q(db,'UPDATE coast_history_inc_heads SET revision=?,next_position=next_position+? WHERE conversation_id=? AND revision=? AND '+target+' AND EXISTS(SELECT 1 FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=? AND published_revision IS NULL AND prune_started=0) AND NOT EXISTS(SELECT 1 FROM json_each(?) j JOIN coast_history_inc_message_ids m ON m.conversation_id=? AND m.message_id=json_extract(j.value,\'$.id\') WHERE m.turn_id<>? OR m.role<>json_extract(j.value,\'$.role\') OR m.parent_id<>json_extract(j.value,\'$.parent_id\') OR NOT EXISTS(SELECT 1 FROM coast_history_inc_turns t JOIN coast_history_inc_ops p ON p.conversation_id=t.conversation_id AND p.op_id=t.op_id JOIN json_each(p.message_ids) old ON json_extract(old.value,\'$.id\')=m.message_id WHERE t.conversation_id=m.conversation_id AND t.turn_id=m.turn_id AND t.deleted=0))'+admission,revision,append?1:0,id,row.base_revision,id,row.turn_id,...(append?[id,row.turn_id,id,row.turn_id]:[]),id,operationId,row.message_ids,id,row.turn_id,...admissionArgs)
  ];
  if(append)stmts.push(q(db,'INSERT INTO coast_history_inc_turns(conversation_id,turn_id,position,op_id,deleted) SELECT ?,?,next_position-1,?,0 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?',id,row.turn_id,operationId,id,revision));
  else stmts.push(q(db,'UPDATE coast_history_inc_turns SET op_id=?,deleted=? WHERE conversation_id=? AND turn_id=? AND '+gate,operationId,row.kind==='delete'?1:0,id,row.turn_id,id,revision));
  stmts.push(q(db,'INSERT OR IGNORE INTO coast_history_inc_message_ids(conversation_id,message_id,turn_id,role,parent_id) SELECT ?,json_extract(j.value,\'$.id\'),?,json_extract(j.value,\'$.role\'),json_extract(j.value,\'$.parent_id\') FROM json_each(?) j WHERE '+gate,id,row.turn_id,row.message_ids,id,revision));
  stmts.push(q(db,'UPDATE coast_history_inc_ops SET published_revision=? WHERE conversation_id=? AND op_id=? AND published_revision IS NULL AND '+gate,revision,id,operationId,id,revision));
  if(effects){
    const additional=effects({revision,gateSql:gate,gateArgs:[id,revision]});
    check(Array.isArray(additional),'invalid_incremental_effects');
    for(const effect of additional){
      check(effect?.statement&&Number.isSafeInteger(effect.expectedChanges)&&effect.expectedChanges>=0,'invalid_incremental_effect');
      stmts.push(effect.statement);
      // If a required side effect did not land, abort the entire batch via
      // the head's NOT NULL constraint. On a lost head CAS this guard is false.
      // SQLite changes() reports the immediately preceding effect statement.
      stmts.push(q(db,'UPDATE coast_history_inc_heads SET revision=NULL WHERE conversation_id=? AND revision=? AND changes()<>?',id,revision,effect.expectedChanges));
    }
  }
  const result=await db.batch(stmts);
  const current=await opRow(db,id,operationId);
  if(result[0]?.meta?.changes!==1){check(current?.published_revision,'incremental_publish_conflict');return includeCommitOutcome?{...receipt(current),replayed:true}:receipt(current);}
  check(current?.published_revision===revision,'incremental_publish_unconfirmed');return includeCommitOutcome?{...receipt(current),replayed:false}:receipt(current);
}
export async function readIncrementalTurn(db,id,revision,turnId){
  check(identity(id)&&identity(revision)&&identity(turnId),'invalid_incremental_read');
  const head=await q(db,'SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(head?.revision===revision,'incremental_base_changed');
  const slot=await q(db,'SELECT * FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=? AND deleted=0',id,turnId).first();
  check(slot,'incremental_turn_missing');
  const row=await opRow(db,id,slot.op_id);check(row?.published_revision,'incremental_operation_unpublished');
  const turn=await readOperationData(db,id,row);
  const after=await q(db,'SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(after?.revision===revision,'incremental_base_changed');
  return {revision,position:slot.position,turn,rehearsal_only:true};
}

// Metadata-only pagination: no single large turn can inflate the page body.
// Deleted positions are never reused; cursors are valid only for the given head.
export async function readIncrementalPage(db,id,{revision,before=null,limit=50}={}){
  check(identity(id)&&identity(revision),'invalid_incremental_read');
  check(Number.isSafeInteger(limit)&&limit>=1&&limit<=100,'invalid_incremental_page_limit');
  const head=await q(db,'SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(head?.revision===revision,'incremental_base_changed');
  const end=before===null?head.next_position:before;
  check(Number.isSafeInteger(end)&&end>=0&&end<=head.next_position,'invalid_incremental_cursor');
  const rows=(await q(db,'SELECT t.turn_id,t.position,o.byte_length,o.sha256,o.part_count,o.published_revision FROM coast_history_inc_turns t LEFT JOIN coast_history_inc_ops o ON o.conversation_id=t.conversation_id AND o.op_id=t.op_id WHERE t.conversation_id=? AND t.deleted=0 AND t.position<? ORDER BY t.position DESC LIMIT ?',id,end,limit+1).all()).results||[];
  check(rows.every(r=>r.published_revision&&identity(r.turn_id)&&Number.isSafeInteger(r.byte_length)&&r.byte_length>0&&r.byte_length<=MAX_TURN_BYTES&&r.part_count===Math.ceil(r.byte_length/HISTORY_SEGMENT_BYTES)&&/^[0-9a-f]{64}$/.test(r.sha256)),'invalid_incremental_page_metadata');
  const total=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_turns WHERE conversation_id=? AND deleted=0',id).first();
  const after=await q(db,'SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(after?.revision===revision,'incremental_base_changed');
  const page=rows.slice(0,limit);
  return {revision,total_turns:total.n,turns:page.reverse().map(({published_revision,...r})=>r),next_before:rows.length>limit?page[0].position:null,rehearsal_only:true,metadata_only:true};
}

// Bounded transport primitives, no full-turn allocation in either reader.
async function currentPartRow(db,id,revision,turnId){
  check(identity(id)&&identity(revision)&&identity(turnId),'invalid_incremental_read');
  const head=await q(db,'SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(head?.revision===revision,'incremental_base_changed');
  const row=await q(db,'SELECT o.*,t.position FROM coast_history_inc_turns t JOIN coast_history_inc_ops o ON t.conversation_id=o.conversation_id AND t.op_id=o.op_id WHERE t.conversation_id=? AND t.turn_id=? AND t.deleted=0',id,turnId).first();
  check(row?.published_revision&&row.turn_id===turnId,'incremental_turn_missing');
  return row;
}
async function ensureRevision(db,id,revision){
  const head=await q(db,'SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
  check(head?.revision===revision,'incremental_base_changed');
}
export async function readIncrementalManifest(db,id,revision,turnId){
  const row=await currentPartRow(db,id,revision,turnId),hashes=manifest(row);
  await ensureRevision(db,id,revision);
  return {revision,turn_id:turnId,position:row.position,byte_length:row.byte_length,sha256:row.sha256,part_bytes:HISTORY_SEGMENT_BYTES,part_hashes:hashes,rehearsal_only:true};
}
export async function readIncrementalPart(db,id,revision,turnId,partIndex){
  const row=await currentPartRow(db,id,revision,turnId),hashes=manifest(row);
  check(Number.isSafeInteger(partIndex)&&partIndex>=0&&partIndex<hashes.length,'invalid_incremental_part');
  const part=await q(db,'SELECT data FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=? AND part_index=?',id,row.op_id,partIndex).first();
  check(part,'incremental_parts_incomplete');
  const chunk=asBytes(part.data);
  check(chunk.length===Math.min(HISTORY_SEGMENT_BYTES,row.byte_length-partIndex*HISTORY_SEGMENT_BYTES),'incremental_part_length');
  check(await digestBytes(chunk)===hashes[partIndex],'incremental_part_digest');
  await ensureRevision(db,id,revision);
  return {revision,turn_id:turnId,part_index:partIndex,sha256:hashes[partIndex],data:chunk,rehearsal_only:true};
}

// Explicit rehearsal-only compaction. Never scheduled automatically, never
// touches migration targets or the active turn, and never reuses operation IDs.
// Old receipts and identity tombstones remain; old payload is not a rollback copy.
export async function pruneIncrementalOperation(db,id,revision,operationId,{limit=32}={}){
  check(identity(id)&&identity(revision)&&identity(operationId)&&!id.startsWith('migration-'),'invalid_incremental_prune_target');
  check(Number.isSafeInteger(limit)&&limit>=1&&limit<=64,'invalid_incremental_prune_limit');
  const row=await opRow(db,id,operationId);check(row,'incremental_operation_missing');
  const eligibility='EXISTS(SELECT 1 FROM coast_history_inc_heads h WHERE h.conversation_id=coast_history_inc_ops.conversation_id AND h.revision=?) AND NOT EXISTS(SELECT 1 FROM coast_history_inc_turns t WHERE t.conversation_id=coast_history_inc_ops.conversation_id AND t.op_id=coast_history_inc_ops.op_id AND t.deleted=0) AND (published_revision IS NOT NULL OR base_revision<>?)';
  const marked=await q(db,'UPDATE coast_history_inc_ops SET prune_started=1 WHERE conversation_id=? AND op_id=? AND '+eligibility,id,operationId,revision,revision).run();
  check(marked.meta?.changes===1,'incremental_prune_conflict_or_active');
  const gate='EXISTS(SELECT 1 FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=? AND prune_started=1 AND '+eligibility+')';
  const removed=await q(db,'DELETE FROM coast_history_inc_parts WHERE rowid IN (SELECT rowid FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=? LIMIT ?) AND '+gate,id,operationId,limit,id,operationId,revision,revision).run();
  await ensureRevision(db,id,revision);
  const remaining=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=?',id,operationId).first();
  if(remaining.n===0){
    const done=await q(db,'UPDATE coast_history_inc_ops SET pruned=1 WHERE conversation_id=? AND op_id=? AND prune_started=1 AND '+eligibility+' AND NOT EXISTS(SELECT 1 FROM coast_history_inc_parts p WHERE p.conversation_id=coast_history_inc_ops.conversation_id AND p.op_id=coast_history_inc_ops.op_id)',id,operationId,revision,revision).run();
    check(done.meta?.changes===1,'incremental_prune_conflict_or_active');
  }
  await ensureRevision(db,id,revision);
  return {operation_id:operationId,removed:removed.meta?.changes??0,remaining_parts:remaining.n,cleanup_pending:remaining.n!==0,rehearsal_only:true};
}

 // A logical ordinal page for the existing client contract. Physical positions
 // remain stable and can contain tombstones; only the transport ordinal is dense.
export async function readIncrementalOrdinalPage(db,id,{revision,before=null,limit=50}={}){
  check(identity(id)&&identity(revision),'invalid_incremental_read');
  check(Number.isSafeInteger(limit)&&limit>=1&&limit<=100,'invalid_incremental_page_limit');
  await ensureRevision(db,id,revision);
  const total=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_turns WHERE conversation_id=? AND deleted=0',id).first();
  const end=before??total.n;
  check(Number.isSafeInteger(end)&&end>=0&&end<=total.n,'invalid_incremental_cursor');
  const start=Math.max(0,end-limit);
  const rows=(await q(db,'SELECT t.turn_id,t.position,o.byte_length,o.sha256,o.part_count,o.published_revision FROM coast_history_inc_turns t LEFT JOIN coast_history_inc_ops o ON o.conversation_id=t.conversation_id AND o.op_id=t.op_id WHERE t.conversation_id=? AND t.deleted=0 ORDER BY t.position DESC LIMIT ? OFFSET ?',id,end-start,total.n-end).all()).results||[];
  check(rows.length===end-start&&rows.every(r=>r.published_revision&&identity(r.turn_id)&&Number.isSafeInteger(r.position)&&Number.isSafeInteger(r.byte_length)&&r.byte_length>0&&r.byte_length<=MAX_TURN_BYTES&&r.part_count===Math.ceil(r.byte_length/HISTORY_SEGMENT_BYTES)&&hex.test(r.sha256)),'invalid_incremental_page_metadata');
  await ensureRevision(db,id,revision);
  return {revision,total_turns:total.n,next_before:start>0?start:null,turns:rows.reverse().map(({published_revision,position,...r},i)=>({...r,position:start+i})),metadata_only:true};
}

// Read a published immutable payload for receipt-preserving rollback. Migration
// targets cannot be pruned by the rehearsal compactor.
export async function readPublishedIncrementalOperation(db,id,operationId){
  const row=await opRow(db,id,operationId);
  check(row?.published_revision&&!row.prune_started,'incremental_operation_unavailable');
  return {kind:row.kind,turn_id:row.turn_id,base_revision:row.base_revision,published_revision:row.published_revision,turn:await readOperationData(db,id,row)};
}
