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
async function schema(db){
  for(const sql of [
    'CREATE TABLE IF NOT EXISTS coast_history_inc_heads (conversation_id TEXT PRIMARY KEY, revision TEXT NOT NULL, next_position INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_ops (conversation_id TEXT NOT NULL, op_id TEXT NOT NULL, base_revision TEXT NOT NULL, kind TEXT NOT NULL, turn_id TEXT NOT NULL, byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL, part_count INTEGER NOT NULL, message_ids TEXT NOT NULL, published_revision TEXT, PRIMARY KEY(conversation_id,op_id))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_parts (conversation_id TEXT NOT NULL, op_id TEXT NOT NULL, part_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(conversation_id,op_id,part_index))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_turns (conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL, op_id TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(conversation_id,turn_id), UNIQUE(conversation_id,position))',
    'CREATE TABLE IF NOT EXISTS coast_history_inc_message_ids (conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL, role TEXT NOT NULL, parent_id TEXT NOT NULL, PRIMARY KEY(conversation_id,message_id))'
  ])await db.prepare(sql).run();
}
export async function beginIncrementalRehearsal(db,id){
  check(identity(id),'invalid_incremental_id');await schema(db);
  await q(db,'INSERT OR IGNORE INTO coast_history_inc_heads(conversation_id,revision,next_position) VALUES(?,?,0)',id,crypto.randomUUID()).run();
  return q(db,'SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',id).first();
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
  return {operationId,baseRevision,kind,turnId,data,messageIds,sha:await digestBytes(data),count:Math.ceil(data.length/HISTORY_SEGMENT_BYTES)};
}
async function opRow(db,id,op){return q(db,'SELECT * FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=?',id,op).first();}
function matches(row,p){return row&&row.base_revision===p.baseRevision&&row.kind===p.kind&&row.turn_id===p.turnId&&row.byte_length===p.data.length&&row.sha256===p.sha&&row.part_count===p.count&&row.message_ids===p.messageIds;}
export async function stageIncrementalOperation(db,id,input,partIndex=null){
  check(identity(id),'invalid_incremental_id');const p=await describe(input);
  check(p.kind==='delete'?partIndex===null:Number.isSafeInteger(partIndex)&&partIndex>=0&&partIndex<p.count,'invalid_incremental_part');
  await q(db,'INSERT OR IGNORE INTO coast_history_inc_ops(conversation_id,op_id,base_revision,kind,turn_id,byte_length,sha256,part_count,message_ids) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?)',id,p.operationId,p.baseRevision,p.kind,p.turnId,p.data.length,p.sha,p.count,p.messageIds,id,p.baseRevision).run();
  const row=await opRow(db,id,p.operationId);
  check(row,'incremental_base_changed');check(matches(row,p),'incremental_operation_id_reused');
  if(p.kind!=='delete'){
    const chunk=p.data.slice(partIndex*HISTORY_SEGMENT_BYTES,(partIndex+1)*HISTORY_SEGMENT_BYTES);
    await q(db,'INSERT OR IGNORE INTO coast_history_inc_parts(conversation_id,op_id,part_index,data) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=? AND published_revision IS NULL)',id,p.operationId,partIndex,chunk,id,p.operationId).run();
    const stored=await q(db,'SELECT data FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=? AND part_index=?',id,p.operationId,partIndex).first();
    check(stored&&await digestBytes(asBytes(stored.data))===await digestBytes(chunk),'incremental_part_unconfirmed');
  }
  return {operation_id:p.operationId,part_count:p.count,publication_pending:!row.published_revision};
}
async function readOperationData(db,id,row){
  check(Number.isSafeInteger(row.byte_length)&&row.byte_length>=0&&row.byte_length<=MAX_TURN_BYTES&&row.part_count===Math.ceil(row.byte_length/HISTORY_SEGMENT_BYTES),'invalid_incremental_metadata');
  const count=await q(db,'SELECT COUNT(*) AS n FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=?',id,row.op_id).first();
  check(count.n===row.part_count,'incremental_parts_incomplete');
  const data=new Uint8Array(row.byte_length);let offset=0;
  for(let i=0;i<row.part_count;i++){
    const part=await q(db,'SELECT data FROM coast_history_inc_parts WHERE conversation_id=? AND op_id=? AND part_index=?',id,row.op_id,i).first();
    check(part,'incremental_parts_incomplete');const chunk=asBytes(part.data);
    check(chunk.length===Math.min(HISTORY_SEGMENT_BYTES,data.length-offset),'incremental_part_length');
    data.set(chunk,offset);offset+=chunk.length;
  }
  check(await digestBytes(data)===row.sha256,'incremental_part_digest');
  const turn=row.kind==='delete'?null:JSON.parse(dec.decode(data));
  const p=await describe({operationId:row.op_id,baseRevision:row.base_revision,kind:row.kind,turnId:row.turn_id,turn});
  check(matches(row,p),'incremental_manifest_mismatch');return turn;
}
const receipt=row=>({operation_id:row.op_id,revision:row.published_revision,base_revision:row.base_revision,rehearsal_only:true});
export async function publishIncrementalOperation(db,id,operationId){
  check(identity(id)&&identity(operationId),'invalid_incremental_operation');
  const row=await opRow(db,id,operationId);check(row,'incremental_operation_missing');
  if(row.published_revision)return receipt(row);
  await readOperationData(db,id,row);
  const revision=crypto.randomUUID(),append=row.kind==='append';
  // CAS the head first; every subsequent mutation is conditional on this
  // unique candidate revision. D1 batch commits or rolls back as one unit.
  const target=append?'NOT EXISTS(SELECT 1 FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=?)':'EXISTS(SELECT 1 FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=? AND deleted=0)';
  const gate='EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?)';
  const stmts=[
    q(db,'UPDATE coast_history_inc_heads SET revision=?,next_position=next_position+? WHERE conversation_id=? AND revision=? AND '+target+' AND EXISTS(SELECT 1 FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=? AND published_revision IS NULL) AND NOT EXISTS(SELECT 1 FROM json_each(?) j JOIN coast_history_inc_message_ids m ON m.conversation_id=? AND m.message_id=json_extract(j.value,\'$.id\') WHERE m.turn_id<>? OR m.role<>json_extract(j.value,\'$.role\') OR m.parent_id<>json_extract(j.value,\'$.parent_id\'))',revision,append?1:0,id,row.base_revision,id,row.turn_id,id,operationId,row.message_ids,id,row.turn_id)
  ];
  if(append)stmts.push(q(db,'INSERT INTO coast_history_inc_turns(conversation_id,turn_id,position,op_id,deleted) SELECT ?,?,next_position-1,?,0 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=?',id,row.turn_id,operationId,id,revision));
  else stmts.push(q(db,'UPDATE coast_history_inc_turns SET op_id=?,deleted=? WHERE conversation_id=? AND turn_id=? AND '+gate,operationId,row.kind==='delete'?1:0,id,row.turn_id,id,revision));
  stmts.push(q(db,'INSERT OR IGNORE INTO coast_history_inc_message_ids(conversation_id,message_id,turn_id,role,parent_id) SELECT ?,json_extract(j.value,\'$.id\'),?,json_extract(j.value,\'$.role\'),json_extract(j.value,\'$.parent_id\') FROM json_each(?) j WHERE '+gate,id,row.turn_id,row.message_ids,id,revision));
  stmts.push(q(db,'UPDATE coast_history_inc_ops SET published_revision=? WHERE conversation_id=? AND op_id=? AND published_revision IS NULL AND '+gate,revision,id,operationId,id,revision));
  const result=await db.batch(stmts);
  const current=await opRow(db,id,operationId);
  if(result[0]?.meta?.changes!==1){check(current?.published_revision,'incremental_publish_conflict');return receipt(current);}
  check(current?.published_revision===revision,'incremental_publish_unconfirmed');return receipt(current);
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
