// Candidate shadow storage only: no live chat reader or writer uses this module.
import { digestBytes } from './coast-archive-v2-chunks.js';
const encoder=new TextEncoder(), decoder=new TextDecoder('utf-8',{fatal:true});
export const HISTORY_SEGMENT_BYTES=256*1024;
const check=(ok,message)=>{if(!ok)throw Error(message);};
const bytes=value=>encoder.encode(value);
const asBytes=value=>value instanceof ArrayBuffer?new Uint8Array(value):ArrayBuffer.isView(value)?new Uint8Array(value.buffer,value.byteOffset,value.byteLength):Uint8Array.from(value);
const hash=async value=>digestBytes(bytes(value));
function identity(value){return typeof value==='string'&&value.length>0&&value.length<=200;}
export async function planHistorySegments(raw){
  const state=JSON.parse(raw);
  check(state?.version===4&&Array.isArray(state.turns),'invalid_history_structure');
  const {turns,...header}=state;
  const ids=new Set(),messages=new Set(),rows=[];
  for(const [position,turn] of turns.entries()){
    check(identity(turn?.id)&&!ids.has(turn.id),'invalid_or_duplicate_turn_id');
    ids.add(turn.id);
    check(Array.isArray(turn.user?.variants)&&turn.assistant?.variantsByUserVariant&&typeof turn.assistant.variantsByUserVariant==='object','invalid_history_branches');
    for(const v of [...turn.user.variants,...Object.values(turn.assistant.variantsByUserVariant).flat()]){
      check(identity(v?.id)&&!messages.has(v.id),'invalid_or_duplicate_message_id');messages.add(v.id);
    }
    const rawTurn=JSON.stringify(turn),data=bytes(rawTurn);
    rows.push({id:turn.id,position,bytes:data.length,sha256:await digestBytes(data),parts:Math.ceil(data.length/HISTORY_SEGMENT_BYTES)});
  }
  const headerJson=JSON.stringify(header);
  check(bytes(headerJson).length<=HISTORY_SEGMENT_BYTES,'history_header_too_large');
  return {source_revision:await hash(raw),header_json:headerJson,header_sha256:await hash(headerJson),turns:rows,message_count:messages.size};
}
async function schema(db){
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_shadow_roots (conversation_id TEXT PRIMARY KEY, source_revision TEXT NOT NULL, header_json TEXT NOT NULL, header_sha256 TEXT NOT NULL, turn_count INTEGER NOT NULL, message_count INTEGER NOT NULL)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_shadow_turns (conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL, byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL, part_count INTEGER NOT NULL, PRIMARY KEY(conversation_id,turn_id), UNIQUE(conversation_id,position))').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_history_shadow_parts (conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, part_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(conversation_id,turn_id,part_index))').run();
}
export async function discardHistoryShadow(db,id){
  await schema(db);
  await db.batch(['parts','turns','roots'].map(table=>db.prepare('DELETE FROM coast_history_shadow_'+table+' WHERE conversation_id=?').bind(id)));
}
// Synthetic rehearsal only. A caller must explicitly supply the source bytes;
// no automatic scanning or duplication of actual owner histories.
export async function beginHistoryShadow(db,id,raw){
  check(identity(id),'invalid_history_id');
  const plan=await planHistorySegments(raw);
  await schema(db);
  const prior=await db.prepare('SELECT source_revision FROM coast_history_shadow_roots WHERE conversation_id=?').bind(id).first();
  if(prior){check(prior.source_revision===plan.source_revision,'shadow_source_changed');return plan;}
  await db.prepare('INSERT INTO coast_history_shadow_roots(conversation_id,source_revision,header_json,header_sha256,turn_count,message_count) VALUES(?,?,?,?,?,?)').bind(id,plan.source_revision,plan.header_json,plan.header_sha256,plan.turns.length,plan.message_count).run();
  return plan;
}
export async function stageHistoryShadowPart(db,id,raw,position,partIndex){
  const root=await db.prepare('SELECT * FROM coast_history_shadow_roots WHERE conversation_id=?').bind(id).first();
  check(root&&root.source_revision===await hash(raw),'shadow_source_changed');
  const state=JSON.parse(raw),turn=state.turns[position];
  check(Number.isSafeInteger(position)&&position>=0&&turn&&identity(turn.id),'invalid_turn_position');
  const data=bytes(JSON.stringify(turn)),count=Math.ceil(data.length/HISTORY_SEGMENT_BYTES),sha=await digestBytes(data);
  check(Number.isSafeInteger(partIndex)&&partIndex>=0&&partIndex<count,'invalid_history_part');
  const chunk=data.slice(partIndex*HISTORY_SEGMENT_BYTES,(partIndex+1)*HISTORY_SEGMENT_BYTES);
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO coast_history_shadow_turns(conversation_id,turn_id,position,byte_length,sha256,part_count) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_shadow_roots WHERE conversation_id=? AND source_revision=?)').bind(id,turn.id,position,data.length,sha,count,id,root.source_revision),
    db.prepare('INSERT OR IGNORE INTO coast_history_shadow_parts(conversation_id,turn_id,part_index,data) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_history_shadow_roots WHERE conversation_id=? AND source_revision=?) AND EXISTS(SELECT 1 FROM coast_history_shadow_turns WHERE conversation_id=? AND turn_id=? AND position=? AND sha256=?)').bind(id,turn.id,partIndex,chunk,id,root.source_revision,id,turn.id,position,sha)
  ]);
  const stored=await db.prepare('SELECT data FROM coast_history_shadow_parts WHERE conversation_id=? AND turn_id=? AND part_index=?').bind(id,turn.id,partIndex).first();
  check(stored&&await digestBytes(asBytes(stored.data))===await digestBytes(chunk),'shadow_part_unconfirmed');
}
export async function verifyHistoryShadow(db,id,raw){
  const plan=await planHistorySegments(raw);
  const root=await db.prepare('SELECT * FROM coast_history_shadow_roots WHERE conversation_id=?').bind(id).first();
  check(root&&root.source_revision===plan.source_revision&&root.header_json===plan.header_json&&root.header_sha256===plan.header_sha256&&root.turn_count===plan.turns.length&&root.message_count===plan.message_count,'shadow_root_mismatch');
  const rows=(await db.prepare('SELECT * FROM coast_history_shadow_turns WHERE conversation_id=? ORDER BY position').bind(id).all()).results||[];
  check(rows.length===plan.turns.length,'shadow_turn_count_mismatch');
  for(const [i,row] of rows.entries()){
    const expected=plan.turns[i];
    check(row.turn_id===expected.id&&row.position===i&&row.byte_length===expected.bytes&&row.sha256===expected.sha256&&row.part_count===expected.parts,'shadow_turn_mismatch');
    const data=new Uint8Array(row.byte_length);
    let offset=0;
    for(let j=0;j<row.part_count;j++){
      const part=await db.prepare('SELECT data FROM coast_history_shadow_parts WHERE conversation_id=? AND turn_id=? AND part_index=?').bind(id,row.turn_id,j).first();
      check(part,'shadow_part_missing');
      const chunk=asBytes(part.data);
      check(chunk.length===Math.min(HISTORY_SEGMENT_BYTES,data.length-offset),'shadow_part_length_mismatch');
      data.set(chunk,offset);offset+=chunk.length;
    }
    check(offset===data.length&&await digestBytes(data)===expected.sha256&&JSON.parse(decoder.decode(data)).id===expected.id,'shadow_part_digest_mismatch');
  }
  const total=await db.prepare('SELECT COUNT(*) AS n FROM coast_history_shadow_parts WHERE conversation_id=?').bind(id).first();
  check(total.n===plan.turns.reduce((n,t)=>n+t.parts,0),'shadow_extra_parts');
  return {verified:true,source_revision:plan.source_revision,turns:rows.length,messages:plan.message_count,publication_pending:true};
}
