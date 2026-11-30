import {relatedRecordId,validateRelatedRecord,ensureArchivedRelatedSchema,prepareArchivedRelated,archivedRelatedDirectory} from './chat-history-archive-related.js';
import {ensureChatSchema} from './chat-store.js';
import {installHistoryFreezeRehearsal} from './chat-history-cutover.js';
// Native segmented archive rehearsal. Content verification only; no live
// publication or claim of complete operational-ledger recovery.
import {getWritableHistoryRehearsal,selectedHeadGate,selectedHistoryRevision,selectedHistoryUpdatedAt,readSelectedHistoryHeader,isPublishedArchiveSelection} from './chat-history-writable.js';
import {readIncrementalOrdinalPage,describeIncrementalOperation,beginIncrementalRehearsal,ensureIncrementalSchema,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation,readIncrementalTurn} from './chat-history-incremental.js';
import {readDreamArchive,validateDreamArchive,validateDreamMediaOrigin,validateArchivedDreamTurn,rebaseDreamArchive} from './dream-tide-archive.js';
import {MAX_ATTACHMENT_BYTES} from './chat-attachments.js';
import {archivedAttachmentRecordId,ensureArchivedAttachmentSchema,prepareArchivedAttachment,archivedVoiceRecordId,ensureArchivedVoiceSchema,prepareArchivedVoice,archivedOriginalDirectory} from './chat-history-archive-attachments.js';
import {VOICE_LIMITS,ensureVoiceSchema} from './voice-clips.js';
import {digestBytes,stageVerifiedObject} from './coast-archive-v2-chunks.js';
import {validateArchiveManifest} from './coast-archive-v2-manifest.js';
import {readStagedArchiveChunks} from './coast-archive-v2-stage.js';
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true});
const MAX_TURNS=4096,MAX_ROOT=1800000,MAX_TURN=16*1024*1024;
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const check=(ok,msg,status=409)=>{if(!ok)throw Object.assign(Error(msg),{status});};
// Preserve identity and operational evidence without exporting retired
// message text or treating an old receipt as executable in a new authority.
const LEDGER_ROWS=8192,LEDGER_BYTES=512*1024;
const identity=x=>typeof x==='string'&&x.length>0&&x.length<=200;
async function ledgerRows(db,table,columns,cid,order,where=''){
  if(!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first())return [];
  const rows=(await db.prepare("SELECT "+columns+" FROM "+table+" WHERE conversation_id=?"+where+" ORDER BY "+order+" LIMIT ?").bind(cid,LEDGER_ROWS+1).all()).results||[];
  check(rows.length<=LEDGER_ROWS,'segmented archive ledger exceeds row capacity',413);
  return rows;
}
async function readArchiveLedger(db,s){
  const identities=await ledgerRows(db,'coast_history_inc_message_ids','message_id,turn_id,role,parent_id',s.target_id,'message_id');
  const retired_turns=await ledgerRows(db,'coast_history_inc_turns','turn_id,position',s.target_id,'turn_id',' AND deleted=1');
  // Identities retired before cutover may have no segmented tombstone.
  const reserved=await ledgerRows(db,'coast_history_inc_retired_turns','turn_id,original_position AS position',s.target_id,'turn_id');
  const retiredById=new Map(retired_turns.map(r=>[r.turn_id,r]));
  for(const r of reserved){const prior=retiredById.get(r.turn_id);check(!prior||prior.position===r.position,'retired turn position mismatch');if(!prior){retired_turns.push(r);retiredById.set(r.turn_id,r);}}
  const knownTurns=new Set((await ledgerRows(db,'coast_history_inc_turns','turn_id',s.target_id,'turn_id')).map(r=>r.turn_id));
  for(const r of retired_turns)knownTurns.add(r.turn_id);
  for(const r of identities)if(!knownTurns.has(r.turn_id)){retired_turns.push({turn_id:r.turn_id,position:null});knownTurns.add(r.turn_id);}
  retired_turns.sort((a,b)=>a.turn_id<b.turn_id?-1:a.turn_id>b.turn_id?1:0);
  check(retired_turns.length<=LEDGER_ROWS,'segmented archive retired turn capacity',413);
  const legacy_receipts=await ledgerRows(db,'coast_history_write_receipts','operation_id,request_sha,base_revision,revision',s.conversation_id,'operation_id');
  const published_operations=await ledgerRows(db,'coast_history_inc_ops','op_id,base_revision,kind,turn_id,sha256,published_revision,pruned',s.target_id,'op_id',' AND published_revision IS NOT NULL');
  const generation_attempts=await ledgerRows(db,'coast_history_single_attempts','message_id,request_sha,token,selection_epoch,base_revision,committed_revision',s.conversation_id,'message_id');
  const generation_abandonments=await ledgerRows(db,'coast_history_single_abandonments','message_id,request_sha,token,selection_epoch',s.conversation_id,'message_id');
  // Tokens are authority-local fences, not needed as archival evidence.
  const redact=({token,...row})=>row;
  const value={version:1,identities,retired_turns,legacy_receipts,published_operations,generation_attempts:generation_attempts.map(redact),generation_abandonments:generation_abandonments.map(redact)};
  check(enc.encode(JSON.stringify(value)).length<=LEDGER_BYTES,'segmented archive ledger exceeds 512 KiB capacity',413);
  return value;
}
function validateArchiveLedger(v){
  const l=v.ledger;
  check(l?.version===1&&enc.encode(JSON.stringify(l)).length<=LEDGER_BYTES,'invalid segmented identity ledger');
  const unique=(name,key,valid)=>{
    const rows=l[name];
    check(Array.isArray(rows)&&rows.length<=LEDGER_ROWS&&rows.every(valid)&&new Set(rows.map(x=>x[key])).size===rows.length,'invalid segmented ledger: '+name);
    return rows;
  };
  const identities=unique('identities','message_id',r=>identity(r?.message_id)&&identity(r.turn_id)&&['user','assistant'].includes(r.role)&&typeof r.parent_id==='string'&&(r.parent_id===''||identity(r.parent_id))&&(r.role!=='user'||r.parent_id===''));
  const retired=unique('retired_turns','turn_id',r=>identity(r?.turn_id)&&(r.position===null||Number.isSafeInteger(r.position)&&r.position>=0));
  const active=new Set(v.turns.map(t=>t.turn_id)),all=new Set([...active,...retired.map(t=>t.turn_id)]);
  check(retired.every(r=>!active.has(r.turn_id))&&identities.every(r=>all.has(r.turn_id)),'segmented ledger turn identity mismatch');
  const byId=new Map(identities.map(r=>[r.message_id,r]));
  check(identities.every(r=>!r.parent_id||(byId.get(r.parent_id)?.role==='user'&&byId.get(r.parent_id)?.turn_id===r.turn_id)),'segmented ledger parent identity mismatch');
  unique('legacy_receipts','operation_id',r=>identity(r?.operation_id)&&hash(r.request_sha)&&hash(r.base_revision)&&hash(r.revision));
  unique('published_operations','op_id',r=>identity(r?.op_id)&&identity(r.base_revision)&&identity(r.published_revision)&&['append','replace','delete'].includes(r.kind)&&identity(r.turn_id)&&hash(r.sha256)&&[0,1].includes(r.pruned));
  const generation=r=>identity(r?.message_id)&&hash(r.request_sha)&&identity(r.selection_epoch);
  unique('generation_attempts','message_id',r=>generation(r)&&hash(r.base_revision)&&(r.committed_revision===null||identity(r.committed_revision)));
  unique('generation_abandonments','message_id',generation);
  return l;
}
export async function readSegmentedArchiveHeader(db,cid){
  check(id(cid),'invalid chat id',400);
  const s=await getWritableHistoryRehearsal(db,cid);
  if(!s)return null;
  const published=isPublishedArchiveSelection(s);
  const gate=selectedHeadGate(s);
  const idle=async()=>Boolean(await db.prepare("SELECT 1 WHERE "+gate.sql+" AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?) AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')").bind(...gate.args,cid,cid,cid).first());
  check(await idle(),'segmented history changed or active');
  const row=await readSelectedHistoryHeader(db,s);
  const c=await db.prepare("SELECT id,title,room_type,created_at,updated_at,deleted_at,title_manual,title_generated_at,title_model_id,source,source_window_id FROM conversations WHERE id=? AND user_id='owner' AND deleted_at IS NULL AND conversation_kind='chat'").bind(cid).first();
  check(c,'chat missing',404);
  const page=await readIncrementalOrdinalPage(db,s.target_id,{revision:s.target_revision,limit:1});
  check(page.total_turns<=MAX_TURNS,'segmented archive exceeds 4096 turn limit',413);
  const updated=s.history_updated_at,iso=selectedHistoryUpdatedAt(s);
  let dream=await readDreamArchive(db,cid);
  const header={...JSON.parse(row.header_json),updated_at:iso};
  // A published window has a new authority. Its synthetic reconstruction
  // operations are not the historical ledger: use the immutable source evidence.
  let ledger,archiveAttachmentRecords,archiveVoiceRecords,archiveRelatedRecords;
  if(published){
    const evidence=await db.prepare("SELECT source_conversation_id,root_json FROM coast_history_archive_publications WHERE publication_id=? AND conversation_id=? AND target_id=? AND root_hash=?").bind(s.migration_id,cid,s.target_id,s.source_revision).first();
    check(evidence&&c.source==='archive_segmented'&&c.source_window_id===evidence.source_conversation_id&&!dream,'published archive evidence unavailable');
    const original=JSON.parse(evidence.root_json);
    check(original.conversation?.id===evidence.source_conversation_id&&original.total_turns===page.total_turns&&Array.isArray(original.turns)&&original.turns.length===page.total_turns&&JSON.stringify(original.header)===row.header_json,'published archive evidence mismatch');
    ledger=validateArchiveLedger(original);
    dream=rebaseDreamArchive(original.dream_tide,evidence.source_conversation_id,cid);
    archiveAttachmentRecords=await archivedOriginalDirectory(db,cid,'attachment');
    archiveVoiceRecords=await archivedOriginalDirectory(db,cid,'voice');
    archiveRelatedRecords=await archivedRelatedDirectory(db,cid);
    check(archiveAttachmentRecords.length+archiveVoiceRecords.length+archiveRelatedRecords.length<=80,'published original directory exceeds capacity',413);
    // Verify every immutable ordinal against the original directory, without
    // loading the entire history into memory. The ZIP collector checks bytes.
    let before=null;
    do{
      const current=await readIncrementalOrdinalPage(db,s.target_id,{revision:s.target_revision,before,limit:100});
      check(current.total_turns===original.total_turns,'published archive directory changed');
      for(const m of current.turns){
        const prior=original.turns[m.position];
        check(prior?.position===m.position&&prior.turn_id===m.turn_id&&prior.byte_length===m.byte_length&&prior.sha256===m.sha256,'published archive turn differs from evidence');
      }
      before=current.next_before;
    }while(before!==null);
  }else ledger=await readArchiveLedger(db,s);
  const result={conversation:{...c,updated_at:updated},history_revision:await selectedHistoryRevision(s),history_updated_at:updated,header,total_turns:page.total_turns,ledger,...(published?{archive_attachment_records:archiveAttachmentRecords,archive_voice_records:archiveVoiceRecords,archive_related_records:archiveRelatedRecords}:{}),...(dream?{dream_tide:dream}:{})};
  check(enc.encode(JSON.stringify(result)).length<=MAX_ROOT,'segmented archive header exceeds record capacity',413);
  check((published||JSON.stringify(await readArchiveLedger(db,s))===JSON.stringify(ledger))&&await idle(),'segmented history or ledger changed');
  return result;
}
async function readObject(db,sessionId,d,max){
  check(d&&d.size<=max,'segmented archive object exceeds capacity',413);
  const bytes=new Uint8Array(d.size);let offset=0;
  await stageVerifiedObject(d,readStagedArchiveChunks(db,sessionId,d.object_sha256),async b=>{bytes.set(b,offset);offset+=b.length;},{maxBytes:max});
  return bytes;
}
async function readRoot(db,sessionId,manifest,cid){
  await validateArchiveManifest(manifest);
  check(manifest.workspace==='backend'&&manifest.application_id==='com.elementeracoast.source'&&id(cid),'segmented archive requires same-edition backend');
  const root=manifest.records.find(r=>r.module==='chat'&&r.id===cid),objects=new Map(manifest.objects.map(o=>[o.object_sha256,o]));
  check(root&&root.dependencies.length===0,'segmented root missing');
  const raw=JSON.parse(dec.decode(await readObject(db,sessionId,objects.get(root.record_object),MAX_ROOT)));
  const v=raw.data;
  check(raw.kind==='chat_segmented_v1'&&v?.conversation?.id===cid&&v.header?.version===4&&!Object.hasOwn(v.header,'turns')&&hash(v.history_revision)&&Number.isSafeInteger(v.history_updated_at)&&v.history_updated_at>0&&v.header.updated_at===new Date(v.history_updated_at).toISOString()&&v.conversation.updated_at===v.history_updated_at&&Number.isSafeInteger(v.total_turns)&&v.total_turns>=0&&v.total_turns<=MAX_TURNS&&Array.isArray(v.turns)&&v.turns.length===v.total_turns,'invalid segmented chat root');
  check(root.media_objects.length===v.turns.length&&v.turns.every((t,i)=>t.object_sha256===root.media_objects[i]),'segmented object order mismatch');
  const tids=new Set();
  for(const [i,t] of v.turns.entries()){
    check(t.position===i&&id(t.turn_id)&&!tids.has(t.turn_id)&&hash(t.sha256)&&Number.isSafeInteger(t.byte_length)&&t.byte_length>0&&t.byte_length<=MAX_TURN,'invalid segmented turn directory');
    tids.add(t.turn_id);
    check(objects.get(t.object_sha256)?.size===t.byte_length,'segmented turn length mismatch');
  }
  validateArchiveLedger(v);
  if(v.dream_tide!==undefined)validateDreamArchive(v.dream_tide,cid);
  if(v.conversation.source==='archive_segmented'){
    const linked=manifest.records.filter(r=>r.module==='attachments'&&r.dependencies.includes('chat/'+cid)).map(r=>r.id).sort();
    const declared=v.archive_attachment_records??[];
    check(Array.isArray(declared)&&declared.length<=80&&declared.every(x=>typeof x==='string'&&/^archive-att-[a-f0-9]{64}$/.test(x))&&JSON.stringify(declared)===JSON.stringify(linked),'published archive attachment directory mismatch');
    const voices=manifest.records.filter(r=>r.module==='voice'&&r.dependencies.includes('chat/'+cid)).map(r=>r.id).sort();
    const declaredVoices=v.archive_voice_records??[];
    check(Array.isArray(declaredVoices)&&declared.length+declaredVoices.length<=80&&declaredVoices.every(x=>typeof x==='string'&&/^archive-voice-[a-f0-9]{64}$/.test(x))&&JSON.stringify(declaredVoices)===JSON.stringify(voices),'published archive voice directory mismatch');
    const related=manifest.records.filter(r=>['thinking_soil','thinking_soil_history','dogtalk_records','dogtalk_snapshots'].includes(r.module)&&r.dependencies.includes('chat/'+cid)).map(r=>r.module+'/'+r.id).sort();
    const declaredRelated=v.archive_related_records??[];
    check(Array.isArray(declaredRelated)&&declared.length+declaredVoices.length+declaredRelated.length<=80&&JSON.stringify(declaredRelated)===JSON.stringify(related),'published archive related directory mismatch');
  }else check(v.archive_attachment_records===undefined&&v.archive_voice_records===undefined&&v.archive_related_records===undefined,'unexpected archived original directory');
  return {root,v,objects};
}
async function verifyTurn(db,sessionId,objects,t,ledger){
    const d=objects.get(t.object_sha256);check(d?.size===t.byte_length,'segmented turn length mismatch');
    const data=await readObject(db,sessionId,d,MAX_TURN);
    check(await digestBytes(data)===t.sha256,'segmented turn digest mismatch');
    const turn=JSON.parse(dec.decode(data));
    check(turn.id===t.turn_id,'segmented turn identity mismatch');
    const validated=await describeIncrementalOperation({operationId:'archive-check',baseRevision:'archive-check',kind:'append',turnId:t.turn_id,turn});
    check(validated.sha256===t.sha256,'segmented turn representation mismatch');
  const archived=new Map(ledger.identities.map(r=>[r.message_id,r]));
  for(const item of validated.messageIds){
    const prior=archived.get(item.id);
    check(prior&&prior.turn_id===t.turn_id&&prior.role===item.role&&prior.parent_id===item.parent_id,'segmented ledger does not match active message');
  }
  return {ids:validated.messageIds.map(item=>item.id),bytes:data.length,turn};
}
const report=(cid,turns,messages,bytes)=>({conversation_id:cid,turns,messages,bytes,content_verified:true,can_commit:false,scope:'segmented_content_only',reason:'live_restore_and_operational_ledgers_not_supported'});
export async function verifySegmentedArchiveContent(db,sessionId,manifest,cid){
  const {root,v,objects}=await readRoot(db,sessionId,manifest,cid);
  check(v.total_turns<=512&&root.media_objects.reduce((n,h)=>n+(objects.get(h)?.size??Infinity),0)<=64*1024*1024,'single content preflight exceeds 512 turns or 64 MiB; use step verification',413);
  const mids=new Set();let bytes=0;
  for(const t of v.turns){
    const result=await verifyTurn(db,sessionId,objects,t,v.ledger);
    for(const mid of result.ids){check(!mids.has(mid),'duplicate archived message identity');mids.add(mid);}
    bytes+=result.bytes;
  }
  return report(cid,v.turns.length,mids.size,bytes);
}
// Durable preflight cursor belongs only to the expiring archive session.
// Each step reads one verified turn; duplicate message IDs abort the batch.
export async function stepSegmentedArchiveVerification(db,sessionId,manifest,cid){
  const {root,v,objects}=await readRoot(db,sessionId,manifest,cid);
  const fingerprint=await digestBytes(enc.encode(JSON.stringify(manifest)));
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_archive_segmented_checks(session_id TEXT NOT NULL,conversation_id TEXT NOT NULL,manifest_sha TEXT NOT NULL,root_hash TEXT NOT NULL,next_position INTEGER NOT NULL DEFAULT 0,bytes INTEGER NOT NULL DEFAULT 0,messages INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session_id,conversation_id),FOREIGN KEY(session_id) REFERENCES coast_archive_sessions(id) ON DELETE CASCADE)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_archive_segmented_ids(session_id TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(session_id,conversation_id,message_id),FOREIGN KEY(session_id,conversation_id) REFERENCES coast_archive_segmented_checks(session_id,conversation_id) ON DELETE CASCADE)').run();
  const live='EXISTS(SELECT 1 FROM coast_archive_sessions WHERE id=? AND expires_at>?)';
  const load=()=>db.prepare('SELECT * FROM coast_archive_segmented_checks WHERE session_id=? AND conversation_id=? AND '+live).bind(sessionId,cid,sessionId,Date.now()).first();
  await db.prepare('INSERT OR IGNORE INTO coast_archive_segmented_checks(session_id,conversation_id,manifest_sha,root_hash) SELECT ?,?,?,? WHERE '+live).bind(sessionId,cid,fingerprint,root.record_object,sessionId,Date.now()).run();
  let row=await load();
  check(row&&row.manifest_sha===fingerprint&&row.root_hash===root.record_object,'segmented verification session or manifest changed');
  if(row.next_position<v.total_turns){
    const position=row.next_position,verified=await verifyTurn(db,sessionId,objects,v.turns[position],v.ledger);
    const guard='session_id=? AND conversation_id=? AND manifest_sha=? AND root_hash=? AND next_position=? AND '+live;
    const args=[sessionId,cid,fingerprint,root.record_object,position,sessionId,Date.now()];
    try{
      const changes=await db.batch([
        db.prepare('INSERT INTO coast_archive_segmented_ids(session_id,conversation_id,message_id) SELECT ?,?,value FROM json_each(?) WHERE EXISTS(SELECT 1 FROM coast_archive_segmented_checks WHERE '+guard+')').bind(sessionId,cid,JSON.stringify(verified.ids),...args),
        db.prepare('UPDATE coast_archive_segmented_checks SET next_position=next_position+1,bytes=bytes+?,messages=messages+? WHERE '+guard+' AND changes()=?').bind(verified.bytes,verified.ids.length,...args,verified.ids.length),
        db.prepare('UPDATE coast_archive_segmented_checks SET next_position=NULL WHERE '+guard).bind(...args)
      ]);
      check(changes[1]?.meta?.changes===1,'segmented verification cursor changed');
    }catch{throw Object.assign(Error('segmented verification step conflict or duplicate message identity'),{status:409});}
    row=await load();
    check(row&&row.manifest_sha===fingerprint&&row.root_hash===root.record_object,'segmented verification session changed');
  }
  check(row.next_position<=v.total_turns,'invalid verification cursor');
  return {...(row.next_position===v.total_turns?report(cid,v.total_turns,row.messages,row.bytes):{conversation_id:cid,content_verified:false,can_commit:false,scope:'segmented_content_only'}),checked_turns:row.next_position,total_turns:v.total_turns};
}

// Isolated reconstruction uses the actual incremental storage engine.
// A separate reservation caps duplicate storage across all archive sessions.
export async function stepSegmentedArchiveRestore(db,sessionId,manifest,cid){
  const {root,v,objects}=await readRoot(db,sessionId,manifest,cid);
  const fingerprint=await digestBytes(enc.encode(JSON.stringify(manifest)));
  check(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_archive_segmented_checks'").first(),'complete step verification first');
  const checked=await db.prepare("SELECT p.* FROM coast_archive_segmented_checks p JOIN coast_archive_sessions s ON s.id=p.session_id WHERE p.session_id=? AND p.conversation_id=? AND p.manifest_sha=? AND p.root_hash=? AND p.next_position=? AND s.expires_at>?").bind(sessionId,cid,fingerprint,root.record_object,v.total_turns,Date.now()).first();
  check(checked,'complete step verification first');
  const size=v.turns.reduce((n,t)=>n+t.byte_length,0);
  check(size===checked.bytes&&size<=64*1024*1024,'isolated target exceeds 64 MiB capacity',413);
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_archive_segmented_targets(session_id TEXT NOT NULL,conversation_id TEXT NOT NULL,manifest_sha TEXT NOT NULL,root_hash TEXT NOT NULL,target_id TEXT NOT NULL UNIQUE,reserved_bytes INTEGER NOT NULL,verified_positions INTEGER NOT NULL DEFAULT 0,readback_position INTEGER NOT NULL DEFAULT 0,ledger_verified INTEGER NOT NULL DEFAULT 0,verified_revision TEXT,unsupported_turns INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session_id,conversation_id),FOREIGN KEY(session_id) REFERENCES coast_archive_sessions(id) ON DELETE CASCADE)").run();
  await ensureIncrementalSchema(db);
  const cleanup=['parts','ops','turns','message_ids','retired_turns','heads'].map(t=>"DELETE FROM coast_history_inc_"+t+" WHERE conversation_id IN (SELECT target_id FROM coast_archive_segmented_targets WHERE session_id=OLD.id);").join(' ');
  await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_archive_segmented_target_cleanup BEFORE DELETE ON coast_archive_sessions BEGIN "+cleanup+" END").run();
  const live="EXISTS(SELECT 1 FROM coast_archive_sessions s WHERE s.id=? AND s.expires_at>?)";
  await db.prepare("INSERT OR IGNORE INTO coast_archive_segmented_targets(session_id,conversation_id,manifest_sha,root_hash,target_id,reserved_bytes) SELECT ?,?,?,?,?,? WHERE "+live+" AND (SELECT COALESCE(SUM(reserved_bytes),0) FROM coast_archive_segmented_targets)+?<=?").bind(sessionId,cid,fingerprint,root.record_object,'archive-restore-'+crypto.randomUUID(),size,sessionId,Date.now(),size,128*1024*1024).run();
  const load=()=>db.prepare("SELECT * FROM coast_archive_segmented_targets WHERE session_id=? AND conversation_id=? AND "+live).bind(sessionId,cid,sessionId,Date.now()).first();
  let row=await load();
  check(row&&row.manifest_sha===fingerprint&&row.root_hash===root.record_object&&row.reserved_bytes===size,'isolated target session changed or quota exceeded');
  let head=await beginIncrementalRehearsal(db,row.target_id,{archiveSessionId:sessionId});
  check(head.next_position===row.verified_positions&&head.next_position<=v.total_turns,'isolated target cursor changed');
  if(head.next_position<v.total_turns){
    const position=head.next_position,t=v.turns[position],verified=await verifyTurn(db,sessionId,objects,t,v.ledger);
    const operationId='restore-'+position;
    const op=await describeIncrementalOperation({operationId,baseRevision:head.revision,kind:'append',turnId:t.turn_id,turn:verified.turn});
    const bytes=enc.encode(JSON.stringify(verified.turn));
    const guard="session_id=? AND conversation_id=? AND manifest_sha=? AND root_hash=? AND target_id=? AND verified_positions=? AND "+live;
    const args=[sessionId,cid,fingerprint,root.record_object,row.target_id,position,sessionId,Date.now()];
    await stageIncrementalManifest(db,row.target_id,op);
    for(let i=0;i<op.partHashes.length;i++)await stageIncrementalPart(db,row.target_id,operationId,i,bytes.subarray(i*262144,(i+1)*262144));
    const receipt=await publishIncrementalOperation(db,row.target_id,operationId,{
      admissionSql:"EXISTS(SELECT 1 FROM coast_archive_segmented_targets WHERE "+guard+")",admissionArgs:args,
      effects:({gateSql,gateArgs})=>[{statement:db.prepare("UPDATE coast_archive_segmented_targets SET verified_positions=verified_positions+1,unsupported_turns=unsupported_turns+? WHERE "+guard+" AND "+gateSql).bind(Number(!!(verified.turn.turn_type||[...verified.turn.user.variants,...Object.values(verified.turn.assistant.variantsByUserVariant).flat()].some(v=>v.attachments?.length||v.voice_ids?.length||v.dogtalk_snapshot_id||['dream_tide','landing'].includes(v.generation_source)))),...args,...gateArgs),expectedChanges:1}]
    });
    const restored=await readIncrementalTurn(db,row.target_id,receipt.revision,t.turn_id);
    check(restored.position===position&&await digestBytes(enc.encode(JSON.stringify(restored.turn)))===t.sha256,'isolated target readback mismatch');
    row=await load();head=await beginIncrementalRehearsal(db,row.target_id,{archiveSessionId:sessionId});
  }
  check(row&&head.next_position===row.verified_positions&&head.next_position<=v.total_turns,'isolated target cursor changed');
  // Reconstruction and independent final readback have separate cursors.
  // A lost response after append must not bypass the final verification.
  if(head.next_position===v.total_turns&&row.readback_position<v.total_turns){
    const position=row.readback_position,t=v.turns[position];
    const restored=await readIncrementalTurn(db,row.target_id,head.revision,t.turn_id);
    check(restored.position===position&&await digestBytes(enc.encode(JSON.stringify(restored.turn)))===t.sha256,'isolated target independent readback mismatch');
    const result=await db.prepare("UPDATE coast_archive_segmented_targets SET readback_position=readback_position+1 WHERE session_id=? AND conversation_id=? AND target_id=? AND manifest_sha=? AND root_hash=? AND readback_position=? AND verified_positions=? AND "+live+" AND EXISTS(SELECT 1 FROM coast_history_inc_heads WHERE conversation_id=? AND revision=? AND next_position=?)").bind(sessionId,cid,row.target_id,fingerprint,root.record_object,position,v.total_turns,sessionId,Date.now(),row.target_id,head.revision,v.total_turns).run();
    check(result.meta?.changes===1,'isolated target readback cursor changed');
    row=await load();check(row,'isolated target session expired');
  }
  const complete=head.next_position===v.total_turns&&row.readback_position===v.total_turns;
  if(complete){
    const count=await db.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=?').bind(row.target_id).first();
    const l=validateArchiveLedger(v),encoded=JSON.stringify(l.identities),retired=JSON.stringify(l.retired_turns);
    const mismatched=await db.prepare("SELECT 1 FROM coast_history_inc_message_ids m LEFT JOIN json_each(?) j ON json_extract(j.value,'$.message_id')=m.message_id WHERE m.conversation_id=? AND (j.value IS NULL OR m.turn_id<>json_extract(j.value,'$.turn_id') OR m.role<>json_extract(j.value,'$.role') OR m.parent_id<>json_extract(j.value,'$.parent_id')) LIMIT 1").bind(encoded,row.target_id).first();
    check(!mismatched,'isolated target identity ledger mismatch');
    if(!row.ledger_verified){
      check(count.n===checked.messages,'isolated target message count mismatch');
      const guard="EXISTS(SELECT 1 FROM coast_archive_segmented_targets t JOIN coast_archive_sessions s ON s.id=t.session_id AND s.expires_at>? JOIN coast_history_inc_heads h ON h.conversation_id=t.target_id AND h.revision=? WHERE t.session_id=? AND t.conversation_id=? AND t.target_id=? AND t.manifest_sha=? AND t.readback_position=? AND t.ledger_verified=0)";
      const args=[Date.now(),head.revision,sessionId,cid,row.target_id,fingerprint,v.total_turns];
      // Existing active identities were independently read back. Add only
      // missing retired identities and persist archival ledger evidence;
      // no old operation or generation receipt is activated in this target.
      const inserted=await db.batch([
        db.prepare("INSERT OR IGNORE INTO coast_history_inc_message_ids(conversation_id,message_id,turn_id,role,parent_id) SELECT ?,json_extract(value,'$.message_id'),json_extract(value,'$.turn_id'),json_extract(value,'$.role'),json_extract(value,'$.parent_id') FROM json_each(?) WHERE "+guard).bind(row.target_id,encoded,...args),
        db.prepare("INSERT OR IGNORE INTO coast_history_inc_retired_turns(conversation_id,turn_id,original_position) SELECT ?,json_extract(value,'$.turn_id'),json_extract(value,'$.position') FROM json_each(?) WHERE "+guard).bind(row.target_id,retired,...args),
        db.prepare("UPDATE coast_archive_segmented_targets SET ledger_verified=1,verified_revision=? WHERE session_id=? AND conversation_id=? AND "+guard+" AND (SELECT COUNT(*) FROM coast_history_inc_message_ids WHERE conversation_id=?)=? AND (SELECT COUNT(*) FROM coast_history_inc_retired_turns WHERE conversation_id=?)=?").bind(head.revision,sessionId,cid,...args,row.target_id,l.identities.length,row.target_id,l.retired_turns.length),
        db.prepare("UPDATE coast_archive_segmented_targets SET ledger_verified=NULL WHERE session_id=? AND conversation_id=? AND "+guard).bind(sessionId,cid,...args)
      ]);
      check(inserted[2]?.meta?.changes===1,'isolated identity ledger commit unconfirmed');
      row=await load();check(row?.ledger_verified===1,'isolated ledger session changed');
    }
    const finalCount=await db.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=?').bind(row.target_id).first();
    check(finalCount.n===l.identities.length&&row.verified_revision===head.revision,'isolated permanent identity count or head mismatch');
    const reserved=await ledgerRows(db,'coast_history_inc_retired_turns','turn_id,original_position AS position',row.target_id,'turn_id');
    check(JSON.stringify(reserved)===JSON.stringify([...l.retired_turns].sort((a,b)=>a.turn_id<b.turn_id?-1:a.turn_id>b.turn_id?1:0)),'isolated retired turn ledger mismatch');
  }
  return {conversation_id:cid,target_id:row.target_id,checked_turns:head.next_position,verified_turns:row.readback_position,total_turns:v.total_turns,isolated_restored:complete&&row.ledger_verified===1,identity_ledger_verified:row.ledger_verified===1,can_commit:false,scope:'segmented_content_and_identity',reason:'live_restore_and_operational_ledgers_not_supported'};
}

// Bounded dependency preflight for an archived chat. This validates staged
// bytes and source references, not target insertion or full archive coverage.
export async function verifySegmentedArchiveDependencies(db,sessionId,manifest,cid,{includePlan=false}={}){
  const {root,v,objects}=await readRoot(db,sessionId,manifest,cid);
  const modules=new Set(['attachments','voice','dogtalk_records','dogtalk_snapshots','thinking_soil','thinking_soil_history']);
  const linked=manifest.records.filter(r=>r!==root&&r.dependencies.includes('chat/'+cid));
  const group=linked.filter(r=>modules.has(r.module));
  const unsupported=linked.filter(r=>!modules.has(r.module)).map(r=>r.module+'/'+r.id);
  const keys=new Set(['chat/'+cid,...group.map(r=>r.module+'/'+r.id)]);
  check(group.length<=80&&group.every(r=>r.dependencies.every(d=>keys.has(d))),'segmented dependency group incomplete or exceeds 80 records');
  const hashes=new Set([...root.media_objects,...group.flatMap(r=>[r.record_object,...r.media_objects])]);
  check(v.total_turns<=512&&[...hashes].reduce((n,h)=>n+objects.get(h).size,0)<=16*1024*1024,'dependency preflight exceeds 512 turns or 16 MiB',413);
  const turnIds=new Set(v.turns.map(t=>t.turn_id)),messages=new Map(),refs=new Map(),voiceRefs=new Map(),snapshotRefs=new Map();
  let publicationCompatible=true;
  for(const t of v.turns){
    const {turn}=await verifyTurn(db,sessionId,objects,t,v.ledger);
    if(turn.turn_type&&turn.turn_type!=='dream_tide'||[...turn.user.variants,...Object.values(turn.assistant.variantsByUserVariant).flat()].some(m=>m.generation_source==='landing'))publicationCompatible=false;
    validateArchivedDreamTurn(v.dream_tide,cid,turn);
    for(const [role,variants] of [['user',turn.user.variants],['assistant',Object.values(turn.assistant.variantsByUserVariant).flat()]]){
      for(const m of variants){
        messages.set(m.id,{turn:t.turn_id,role});
        for(const a of m.attachments||[]){
          check(id(a.id),'invalid attachment reference');
          const prior=refs.get(a.id);
          check(!prior||JSON.stringify(prior.ref)===JSON.stringify(a),'inconsistent attachment reference');
          const ref=prior||{ref:a,turns:new Set()};ref.turns.add(t.turn_id);refs.set(a.id,ref);
        }
        for(const voice of m.voice_ids||[]){check(id(voice)&&!voiceRefs.has(voice),'duplicate voice reference');voiceRefs.set(voice,{turn:t.turn_id,message:m.id});}
        if(m.dogtalk_snapshot_id){const key=m.dogtalk_snapshot_id;check(!snapshotRefs.has(key)||snapshotRefs.get(key)===t.turn_id,'inconsistent snapshot reference');snapshotRefs.set(key,t.turn_id);}
      }
    }
  }
  let binaryBytes=0;
  const foundAttachments=new Set(),foundVoices=new Set(),foundSnapshots=new Set(),parents=new Map(),snapshots=[];
  const stamp=x=>Number.isSafeInteger(x)&&x>=0;
  const attachmentPlan=[],voicePlan=[],relatedPlan=[];
  for(const r of group){
    const payload=JSON.parse(dec.decode(await readObject(db,sessionId,objects.get(r.record_object),MAX_ROOT))),m=payload?.data;
    check(m&&m.conversation_id===cid,'segmented dependency identity mismatch');
    if(r.module==='attachments'){
      const expected=v.conversation.source==='archive_segmented'?await archivedAttachmentRecordId(cid,m.id):m.id;
      check(r.id===expected&&!foundAttachments.has(m.id),'segmented attachment identity mismatch');
    }else if(r.module==='voice'){
      const expected=v.conversation.source==='archive_segmented'?await archivedVoiceRecordId(cid,m.id):m.id;
      check(r.id===expected&&!foundVoices.has(m.id),'segmented voice identity mismatch');
    }else check(r.id===await relatedRecordId(r.module,cid,m,{published:v.conversation.source==='archive_segmented'}),'segmented related identity mismatch');
    const parentId=r.module==='dogtalk_snapshots'?await relatedRecordId('dogtalk_records',cid,{id:m.dogtalk_id},{published:v.conversation.source==='archive_segmented'}):null;
    check(r.module==='dogtalk_snapshots'?r.dependencies.length===2&&r.dependencies.includes('dogtalk_records/'+parentId):r.dependencies.length===1,'segmented dependency edge mismatch');
    if(r.module==='attachments'||r.module==='voice'){
      const attachment=r.module==='attachments',d=objects.get(r.media_objects[0]);
      check(payload.kind===(attachment?'attachment':'voice')&&r.media_objects.length===1&&d?.size>0&&(attachment?m.size:m.audio_bytes)===d.size&&(m.turn_id==null||turnIds.has(m.turn_id)),'segmented media descriptor or origin mismatch');
      validateDreamMediaOrigin(v.dream_tide,m,attachment?'image':'voice');
      if(attachment){
        check(id(m.id)&&['image','file'].includes(m.kind)&&typeof m.name==='string'&&m.name.length>0&&m.name.length<=180&&typeof m.mime==='string'&&m.mime.length<=120&&/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(m.mime)&&stamp(m.created_at)&&stamp(m.updated_at)&&d.size<=MAX_ATTACHMENT_BYTES,'invalid attachment metadata');
        const ref=refs.get(m.id);
        check(!m.id.startsWith('att_dream_')||(m.turn_id==null?!ref:!!ref&&ref.turns.size===1&&ref.turns.has(m.turn_id)),'autonomous attachment origin differs from history');
        check(!ref||(ref.ref.size===m.size&&ref.ref.type===m.kind&&ref.ref.name===m.name&&ref.ref.mime===m.mime&&(m.turn_id==null||[...ref.turns].every(t=>t===m.turn_id))),'attachment metadata differs from history');
        check(Object.keys(m).every(k=>['id','conversation_id','turn_id','kind','name','mime','size','created_at','updated_at'].includes(k)),'unknown attachment metadata');
        foundAttachments.add(m.id);attachmentPlan.push({metadata:m,descriptor:d});
      }else{
        check(id(m.id)&&typeof m.source==='string'&&m.source.length<=160&&typeof m.voice_id==='string'&&m.voice_id.length<=180&&typeof m.text==='string'&&m.text.length<=VOICE_LIMITS.text_chars&&stamp(m.created_at)&&d.size<=VOICE_LIMITS.audio_bytes,'invalid voice metadata');
        const ref=voiceRefs.get(m.id);
        check(m.source!=='dream_tide'||m.message_id==null||!!ref,'autonomous voice reference missing');
        check(m.message_id==null||messages.get(m.message_id)?.role==='assistant'&&messages.get(m.message_id).turn===m.turn_id,'voice source missing');
        check(!ref||ref.turn===m.turn_id&&ref.message===m.message_id,'voice source differs from history');
        const voiceKeys=['id','conversation_id','turn_id','message_id','source','model_label','voice_id','text','audio_bytes','created_at'];
        check(Object.keys(m).length===voiceKeys.length&&voiceKeys.every(k=>Object.hasOwn(m,k))&&(m.model_label===null||typeof m.model_label==='string'),'unknown voice metadata');
        foundVoices.add(m.id);voicePlan.push({metadata:m,descriptor:d});
      }
      await stageVerifiedObject(d,readStagedArchiveChunks(db,sessionId,d.object_sha256),async()=>{},{maxBytes:16*1024*1024});
      binaryBytes+=d.size;
    }else{
      check(payload.kind===r.module&&r.media_objects.length===0,'invalid segmented related record');
      await validateRelatedRecord(r.module,m,cid,turnIds,messages,v.dream_tide);
      relatedPlan.push({module:r.module,metadata:m});
      if(r.module==='dogtalk_records'||r.module==='dogtalk_snapshots'){
        check(id(m.id)&&m.owner==='owner'&&m.visibility==='private_to_owner_and_model_partner'&&m.room_scope==='conversation'&&m.scope_key==='conversation:'+cid,'snapshot ownership or scope mismatch');
      }
      if(r.module==='dogtalk_records'){check(!parents.has(m.id),'duplicate private record');parents.set(m.id,m);}
      if(r.module==='dogtalk_snapshots'){
        check(!foundSnapshots.has(m.id)&&!snapshots.some(s=>s.source_type===m.source_type&&s.source_id===m.source_id),'duplicate private snapshot');snapshots.push(m);
        check(m.source_type==='turn'?turnIds.has(m.source_id):m.source_type==='dream_tide'&&v.dream_tide?.runs?.some(run=>run.claim_id===m.source_id&&run.conversation_id===cid),'snapshot historical source missing');
        const origin=snapshotRefs.get(m.id);
        check(!origin||m.source_type==='turn'&&m.source_id===origin,'snapshot source differs from history');
        foundSnapshots.add(m.id);
      }
      if(r.module==='thinking_soil'||r.module==='thinking_soil_history'){
        const history=r.module==='thinking_soil_history';
        check(r.id===r.module+':'+await digestBytes(enc.encode(JSON.stringify(history?[cid,m.assistant_message_id]:[cid]))),'soil record identity mismatch');
        if(history)check(messages.get(m.assistant_message_id)?.role==='assistant'&&messages.get(m.assistant_message_id)?.turn===m.turn_id,'soil source missing');
      }
    }
  }
  check(snapshots.every(m=>parents.get(m.dogtalk_id)?.scope_key===m.scope_key),'snapshot parent missing or scope mismatch');
  check([...refs.keys()].every(k=>foundAttachments.has(k))&&[...voiceRefs.keys()].every(k=>foundVoices.has(k))&&[...snapshotRefs.keys()].every(k=>foundSnapshots.has(k)),'referenced archived original or snapshot missing');
  return {conversation_id:cid,related_records:group.length,binary_bytes:binaryBytes,declared_dependencies_verified:true,referenced_originals_verified:true,unsupported_linked_records:unsupported,complete_restore_verified:false,can_commit:false,scope:'bounded_declared_dependency_preflight',...(includePlan?{attachmentPlan,voicePlan,relatedPlan,publicationCompatible:publicationCompatible&&unsupported.length===0}: {})};
}

// Actual publication into an owner-visible, immutable archive window. It is
// intentionally not a writable migration and does not invent legacy bytes.
export async function publishSegmentedArchiveWindow(db,sessionId,manifest,cid,confirm=false){
  const {root,v}=await readRoot(db,sessionId,manifest,cid);
  const fingerprint=await digestBytes(enc.encode(JSON.stringify(manifest)));
  const c=v.conversation;
  check((c.source==='coast'||c.source==='archive_segmented'&&id(c.source_window_id)&&c.source_window_id!==cid)&&['main','radio'].includes(c.room_type)&&typeof c.title==='string'&&c.title.trim()&&c.title.length<=1000&&Number.isSafeInteger(c.created_at)&&c.created_at>=0&&c.deleted_at==null,'only supported chat archives can be published in this rehearsal');
  const linked=manifest.records.filter(r=>r!==root&&r.dependencies.includes('chat/'+cid));
  check(linked.every(r=>['attachments','voice','thinking_soil','thinking_soil_history','dogtalk_records','dogtalk_snapshots'].includes(r.module)),'linked archive records require full group restoration');
  const attachments=linked.filter(r=>r.module==='attachments').length,voices=linked.filter(r=>r.module==='voice').length,withMedia=linked.length>0||!!v.dream_tide;
  const wake=v.dream_tide?{runs:v.dream_tide.runs.length,steps:v.dream_tide.steps.length,tools:v.dream_tide.tools.length,notes:v.dream_tide.notes.length,replies:v.dream_tide.replies.length,settings_preserved:!!v.dream_tide.settings,authorization_restored:false}:null;
  // A wake archive must explicitly cover its dependency modules; unavailable
  // modules cannot be presented as empty historical collections.
  if(wake)check(['attachments','voice','dogtalk_records','dogtalk_snapshots','thinking_soil','thinking_soil_history'].every(module=>manifest.modules.some(m=>m.module===module&&m.coverage!=='unavailable')),'wake archive dependency coverage incomplete');
  const related=linked.length-attachments-voices;
  const scope=wake?'wake_segmented_archive_window':related?'related_segmented_archive_window':voices?'media_segmented_archive_window':attachments?'attachment_segmented_archive_window':'plain_segmented_archive_window';
  await ensureChatSchema(db);
  await ensureIncrementalSchema(db);
  await installHistoryFreezeRehearsal(db,{archiveOnly:true});
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_history_archive_publications(publication_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,source_conversation_id TEXT NOT NULL,conversation_id TEXT NOT NULL UNIQUE,target_id TEXT NOT NULL UNIQUE,manifest_sha TEXT NOT NULL,root_hash TEXT NOT NULL,header_json TEXT NOT NULL,header_sha256 TEXT NOT NULL,root_json TEXT NOT NULL,UNIQUE(session_id,source_conversation_id))").run();
  // Published target and authority cannot be changed by legacy, ordinary
  // generation, migration rollback, or a stale reconstruction request.
  for(const table of ['heads','ops','parts','turns','message_ids','retired_turns'].map(x=>'coast_history_inc_'+x)){
    for(const event of ['INSERT','UPDATE','DELETE']){
      const side=event==='INSERT'?'NEW':'OLD';
      const guard="EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE target_id="+side+".conversation_id)"+(event==='UPDATE'?" OR EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE target_id=NEW.conversation_id)":"");
      await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_archive_immutable_"+table+"_"+event.toLowerCase()+" BEFORE "+event+" ON "+table+" WHEN "+guard+" BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
    }
  }
  for(const table of ['chat_single_runs','chat_reply_runs','dream_tide_runs','dream_tide_arms']){
    for(const event of ['INSERT','UPDATE'])await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_archive_immutable_"+table+"_"+event.toLowerCase()+" BEFORE "+event+" ON "+table+" WHEN EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=NEW.conversation_id) BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
  }
  for(const event of ['UPDATE','DELETE']){
    await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_archive_immutable_publication_"+event.toLowerCase()+" BEFORE "+event+" ON coast_history_archive_publications BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
    await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_archive_immutable_selection_"+event.toLowerCase()+" BEFORE "+event+" ON coast_history_freeze_rehearsal WHEN EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=OLD.conversation_id) BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
  }
  const resultFor=r=>({conversation_id:r.conversation_id,source_conversation_id:cid,read_only:true,committed:true,scope,attachments,voices,related,...(wake?{wake}: {})});
  const prior=await db.prepare('SELECT * FROM coast_history_archive_publications WHERE session_id=? AND source_conversation_id=?').bind(sessionId,cid).first();
  if(prior){check(prior.manifest_sha===fingerprint&&prior.root_hash===root.record_object,'archive publication identity conflict');return resultFor(prior);}
  let attachmentPlan=[],voicePlan=[],relatedPlan=[];
  if(withMedia){
    const verified=await verifySegmentedArchiveDependencies(db,sessionId,manifest,cid,{includePlan:true});
    check(verified.publicationCompatible&&verified.attachmentPlan.length===attachments&&verified.voicePlan.length===voices&&verified.relatedPlan.length===related,'archive contains unsupported delivery or incomplete historical dependencies');
    attachmentPlan=verified.attachmentPlan;voicePlan=verified.voicePlan;relatedPlan=verified.relatedPlan;
    if(related)await ensureArchivedRelatedSchema(db);
    if(attachments)await ensureArchivedAttachmentSchema(db);
    if(voices){await ensureVoiceSchema(db);await ensureArchivedVoiceSchema(db);}
  }
  const row=await db.prepare("SELECT t.*,h.revision,h.next_position FROM coast_archive_segmented_targets t JOIN coast_archive_sessions s ON s.id=t.session_id JOIN coast_history_inc_heads h ON h.conversation_id=t.target_id WHERE t.session_id=? AND t.conversation_id=? AND t.manifest_sha=? AND t.root_hash=? AND t.verified_positions=? AND t.readback_position=? AND t.ledger_verified=1 AND t.verified_revision=h.revision AND (?=1 OR t.unsupported_turns=0) AND h.next_position=? AND s.expires_at>?").bind(sessionId,cid,fingerprint,root.record_object,v.total_turns,v.total_turns,Number(withMedia),v.total_turns,Date.now()).first();
  check(row,'complete compatible isolated restoration first');
  check([...attachmentPlan,...voicePlan].reduce((n,item)=>n+1+item.descriptor.chunks.length,0)+relatedPlan.length+8<=90,'archive publication exceeds atomic statement budget',413);
  if(confirm!==true)return {source_conversation_id:cid,read_only:true,can_commit:true,committed:false,scope,attachments,voices,related,...(wake?{wake}: {})};
  const publication='archive-publication-'+crypto.randomUUID(),newId='archive-window-'+crypto.randomUUID(),token=crypto.randomUUID(),epoch=crypto.randomUUID(),header=JSON.stringify(v.header),headerHash=await digestBytes(enc.encode(header)),rootJson=JSON.stringify(v);
  const gate="EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE publication_id=? AND conversation_id=? AND target_id=?)",ga=[publication,newId,row.target_id];
  const requireChanges=()=>db.prepare("UPDATE coast_history_archive_publications SET target_id=NULL WHERE "+gate+" AND changes()<>1").bind(...ga);
  const attachmentStatements=[];
  for(const item of attachmentPlan)attachmentStatements.push(...await prepareArchivedAttachment(db,sessionId,newId,item.metadata,item.descriptor));
  for(const item of voicePlan){
    const rid=await archivedVoiceRecordId(newId,item.metadata.id);
    check(!await db.prepare('SELECT 1 FROM coast_voice_clips WHERE id=?').bind(rid).first(),'archive voice identity collision');
    attachmentStatements.push(...await prepareArchivedVoice(db,sessionId,newId,item.metadata,item.descriptor));
  }
  attachmentStatements.push(...await prepareArchivedRelated(db,newId,relatedPlan));
  check(attachmentStatements.length+8<=90,'archive publication exceeds atomic statement budget',413);
  const batch=await db.batch([
    db.prepare("INSERT INTO coast_history_archive_publications(publication_id,session_id,source_conversation_id,conversation_id,target_id,manifest_sha,root_hash,header_json,header_sha256,root_json) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_archive_segmented_targets t JOIN coast_archive_sessions s ON s.id=t.session_id JOIN coast_history_inc_heads h ON h.conversation_id=t.target_id WHERE t.session_id=? AND t.conversation_id=? AND t.target_id=? AND t.manifest_sha=? AND t.root_hash=? AND t.verified_positions=? AND t.readback_position=? AND t.ledger_verified=1 AND t.verified_revision=h.revision AND h.revision=? AND h.next_position=? AND (?=1 OR t.unsupported_turns=0) AND s.expires_at>?)").bind(publication,sessionId,cid,newId,row.target_id,fingerprint,root.record_object,header,headerHash,rootJson,sessionId,cid,row.target_id,fingerprint,root.record_object,v.total_turns,v.total_turns,row.revision,v.total_turns,Number(withMedia),Date.now()),
    db.prepare("INSERT INTO conversations(id,user_id,title,created_at,updated_at,deleted_at,title_manual,conversation_kind,room_type,source,source_window_id) SELECT ?,'owner',?,?,?,NULL,1,'chat',?,'archive_segmented',? WHERE "+gate).bind(newId,c.title,c.created_at,v.history_updated_at,c.room_type,cid,...ga),
    requireChanges(),
    ...attachmentStatements,
    db.prepare("INSERT INTO coast_history_freeze_rehearsal(conversation_id,token,source_revision,migration_id,target_revision,shadow_id,target_id,read_side,selection_epoch,history_updated_at) SELECT ?,?,?,?,?,?,?,'incremental_write',?,? WHERE "+gate).bind(newId,token,root.record_object,publication,row.revision,publication,row.target_id,epoch,v.history_updated_at,...ga),
    requireChanges(),
    // Detach the published target from expiring-session cleanup atomically.
    db.prepare("DELETE FROM coast_archive_segmented_targets WHERE session_id=? AND conversation_id=? AND target_id=? AND "+gate).bind(sessionId,cid,row.target_id,...ga),
    requireChanges()
  ]);
  check(batch[0]?.meta?.changes===1,'archive publication admission changed');
  return resultFor({conversation_id:newId});
}
