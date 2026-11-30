// Native segmented archive rehearsal. Content verification only; no live
// publication or claim of complete operational-ledger recovery.
import {getWritableHistoryRehearsal,selectedHeadGate,selectedHistoryRevision,selectedHistoryUpdatedAt} from './chat-history-writable.js';
import {readIncrementalOrdinalPage,describeIncrementalOperation} from './chat-history-incremental.js';
import {readDreamArchive} from './dream-tide-archive.js';
import {digestBytes,stageVerifiedObject} from './coast-archive-v2-chunks.js';
import {validateArchiveManifest} from './coast-archive-v2-manifest.js';
import {readStagedArchiveChunks} from './coast-archive-v2-stage.js';
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true});
const MAX_TURNS=4096,MAX_ROOT=1800000,MAX_TURN=16*1024*1024;
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const check=(ok,msg,status=409)=>{if(!ok)throw Object.assign(Error(msg),{status});};
export async function readSegmentedArchiveHeader(db,cid){
  check(id(cid),'invalid chat id',400);
  const s=await getWritableHistoryRehearsal(db,cid);
  if(!s)return null;
  const gate=selectedHeadGate(s);
  const idle=async()=>Boolean(await db.prepare("SELECT 1 WHERE "+gate.sql+" AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?) AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')").bind(...gate.args,cid,cid,cid).first());
  check(await idle(),'segmented history changed or active');
  const row=await db.prepare("SELECT header_json,header_sha256 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND source_revision=? AND complete=1 AND cancelled=0").bind(s.migration_id,s.target_id,s.source_revision).first();
  check(row&&await digestBytes(enc.encode(row.header_json))===row.header_sha256,'segmented header integrity failed');
  const c=await db.prepare("SELECT id,title,room_type,created_at,updated_at,deleted_at,title_manual,title_generated_at,title_model_id,source,source_window_id FROM conversations WHERE id=? AND user_id='owner' AND deleted_at IS NULL AND conversation_kind='chat'").bind(cid).first();
  check(c,'chat missing',404);
  const page=await readIncrementalOrdinalPage(db,s.target_id,{revision:s.target_revision,limit:1});
  check(page.total_turns<=MAX_TURNS,'segmented archive exceeds 4096 turn limit',413);
  const updated=selectedHistoryUpdatedAt(s),dream=await readDreamArchive(db,cid);
  const header={...JSON.parse(row.header_json),updated_at:updated};
  const result={conversation:{...c,updated_at:updated},history_revision:await selectedHistoryRevision(s),history_updated_at:updated,header,total_turns:page.total_turns,...(dream?{dream_tide:dream}:{})};
  check(enc.encode(JSON.stringify(result)).length<=MAX_ROOT,'segmented archive header exceeds record capacity',413);
  check(await idle(),'segmented history changed or active');
  return result;
}
async function readObject(db,sessionId,d,max){
  check(d&&d.size<=max,'segmented archive object exceeds capacity',413);
  const bytes=new Uint8Array(d.size);let offset=0;
  await stageVerifiedObject(d,readStagedArchiveChunks(db,sessionId,d.object_sha256),async b=>{bytes.set(b,offset);offset+=b.length;},{maxBytes:max});
  return bytes;
}
export async function verifySegmentedArchiveContent(db,sessionId,manifest,cid){
  await validateArchiveManifest(manifest);
  check(manifest.workspace==='backend'&&manifest.application_id==='com.elementeracoast.source'&&id(cid),'segmented archive requires same-edition backend');
  const root=manifest.records.find(r=>r.module==='chat'&&r.id===cid),objects=new Map(manifest.objects.map(o=>[o.object_sha256,o]));
  check(root&&root.dependencies.length===0,'segmented root missing');
  const raw=JSON.parse(dec.decode(await readObject(db,sessionId,objects.get(root.record_object),MAX_ROOT)));
  const v=raw.data;
  check(raw.kind==='chat_segmented_v1'&&v?.conversation?.id===cid&&v.header?.version===4&&!Object.hasOwn(v.header,'turns')&&hash(v.history_revision)&&Number.isSafeInteger(v.history_updated_at)&&v.history_updated_at>0&&v.header.updated_at===v.history_updated_at&&v.conversation.updated_at===v.history_updated_at&&Number.isSafeInteger(v.total_turns)&&v.total_turns>=0&&v.total_turns<=MAX_TURNS&&Array.isArray(v.turns)&&v.turns.length===v.total_turns,'invalid segmented chat root');
  check(root.media_objects.length===v.turns.length&&v.turns.every((t,i)=>t.object_sha256===root.media_objects[i]),'segmented object order mismatch');
  check(v.total_turns<=512&&root.media_objects.reduce((n,h)=>n+(objects.get(h)?.size??Infinity),0)<=64*1024*1024,'single content preflight exceeds 512 turns or 64 MiB; resumable verification not yet supported',413);
  const tids=new Set(),mids=new Set();let bytes=0;
  for(const [i,t] of v.turns.entries()){
    check(t.position===i&&id(t.turn_id)&&!tids.has(t.turn_id)&&hash(t.sha256)&&Number.isSafeInteger(t.byte_length)&&t.byte_length>0&&t.byte_length<=MAX_TURN,'invalid segmented turn directory');
    tids.add(t.turn_id);
    const d=objects.get(t.object_sha256);check(d?.size===t.byte_length,'segmented turn length mismatch');
    const data=await readObject(db,sessionId,d,MAX_TURN);
    check(await digestBytes(data)===t.sha256,'segmented turn digest mismatch');
    const turn=JSON.parse(dec.decode(data));
    check(turn.id===t.turn_id,'segmented turn identity mismatch');
    const validated=await describeIncrementalOperation({operationId:'archive-check',baseRevision:'archive-check',kind:'append',turnId:t.turn_id,turn});
    check(validated.sha256===t.sha256,'segmented turn representation mismatch');
    for(const item of validated.messageIds){check(!mids.has(item.id),'duplicate archived message identity');mids.add(item.id);}
    bytes+=data.length;
  }
  return {conversation_id:cid,turns:tids.size,messages:mids.size,bytes,content_verified:true,can_commit:false,scope:'segmented_content_only',reason:'live_restore_and_operational_ledgers_not_supported'};
}
