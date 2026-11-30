// Historical related records are presentation-only. They are never inserted
// into current soil, automatic context assembly or the live private draft store.
import {digestBytes} from './coast-archive-v2-chunks.js';
import {isArchivedWindow} from './chat-history-archive-attachments.js';
const enc=new TextEncoder();
const check=(ok,msg,status=409)=>{if(!ok)throw Object.assign(Error(msg),{status});};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const stamp=v=>Number.isSafeInteger(v)&&v>=0;
const modules=new Set(['thinking_soil','thinking_soil_history','dogtalk_records','dogtalk_snapshots']);
const soilFields='conversation_id,current_text,hand_seeds_json,do_not_repeat,pocket_candidates_json,afterthoughts_json,memory_candidates_json,seed_candidates_json,user_portrait_candidate_json,self_portrait_candidate_json,manual_locked,auto_refresh_enabled,organized_through_turn_id,source_assistant_id,tool_call_ids_json,revision,created_at,updated_at,actor,surface,model_label,model_nickname,symbol,display_author,source_conversation_id,source_turn_id,tool_call_id'.split(',');
const soilHistoryFields='conversation_id,turn_id,assistant_message_id,current_text,afterthoughts_json,revision,model_label,display_author,created_at'.split(',');
const privateStrings=['body','true_core','self_note','model_partner_hint','not_to_misunderstand','weather'];
const privateCommon=['id','owner','visibility','room_scope','scope_key','conversation_id',...privateStrings,'read_mode','readable_by_model_partner','auto_recall','memory_weight','not_instruction','not_preference','not_memory_seed','not_pocket','created_at'];
const privateParent=['type','status','source','updated_at','archived_at','last_read_at'];
const privateSnapshot=['dogtalk_id','source_type','source_id'];
const exact=(r,keys)=>r&&Object.keys(r).length===keys.length&&keys.every(k=>Object.hasOwn(r,k))&&Object.values(r).every(x=>x===null||typeof x==='string'||Number.isSafeInteger(x));
export async function relatedRecordId(module,cid,row,{published=false}={}){
  check(modules.has(module),'invalid related module');
  if(module==='thinking_soil'||module==='thinking_soil_history')return module+':'+await digestBytes(enc.encode(JSON.stringify(module==='thinking_soil'?[cid]:[cid,row.assistant_message_id])));
  if(!published)return row.id;
  return 'archive-'+(module==='dogtalk_records'?'private-':'snapshot-')+await digestBytes(enc.encode(JSON.stringify([cid,row.id])));
}
export async function validateRelatedRecord(module,row,cid,turns,messages,dream=null){
  check(modules.has(module)&&row?.conversation_id===cid&&enc.encode(JSON.stringify(row)).length<=1500000,'invalid historical related record');
  if(module.startsWith('thinking_soil')){
    const history=module==='thinking_soil_history',fields=history?soilHistoryFields:soilFields;
    check(exact(row,fields)&&typeof row.current_text==='string'&&stamp(row.created_at)&&Number.isSafeInteger(row.revision)&&row.revision>=1,'invalid soil fields');
    for(const key of fields.filter(k=>k.endsWith('_json'))){check(typeof row[key]==='string','invalid soil JSON');try{JSON.parse(row[key]);}catch{check(false,'damaged soil JSON');}}
    if(history)check(turns.has(row.turn_id)&&messages.get(row.assistant_message_id)?.role==='assistant'&&messages.get(row.assistant_message_id)?.turn===row.turn_id,'soil historical source missing');
    else check(stamp(row.updated_at)&&[0,1].includes(row.manual_locked)&&[0,1].includes(row.auto_refresh_enabled),'invalid soil settings');
    return;
  }
  const snapshot=module==='dogtalk_snapshots';
  check(exact(row,[...privateCommon,...(snapshot?privateSnapshot:privateParent)])&&id(row.id)&&row.owner==='owner'&&row.visibility==='private_to_owner_and_model_partner'&&row.room_scope==='conversation'&&row.scope_key==='conversation:'+cid,'invalid private snapshot scope');
  check(privateStrings.every(k=>typeof row[k]==='string')&&['keep_private','when_confused','read_now'].includes(row.read_mode)&&row.readable_by_model_partner===1&&row.auto_recall===0&&row.memory_weight==='low'&&['not_instruction','not_preference','not_memory_seed','not_pocket'].every(k=>row[k]===1)&&stamp(row.created_at),'invalid private snapshot protection');
  if(snapshot)check(id(row.dogtalk_id)&&(row.source_type==='turn'&&turns.has(row.source_id)||row.source_type==='dream_tide'&&dream?.runs?.some(r=>r.claim_id===row.source_id&&r.conversation_id===cid)),'invalid private snapshot source');
  else check(['xiaohan_mystic_dogtalk','owner_mystic_dogtalk'].includes(row.type)&&['draft','saved','archived'].includes(row.status)&&typeof row.source==='string'&&row.source.length<=160&&stamp(row.updated_at)&&[row.archived_at,row.last_read_at].every(v=>v===null||stamp(v)),'invalid private record metadata');
}
async function hasSchema(db){return !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coast_history_archive_related'").first();}
export async function ensureArchivedRelatedSchema(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_history_archive_related (conversation_id TEXT NOT NULL,module TEXT NOT NULL,record_id TEXT NOT NULL,original_id TEXT NOT NULL,payload_json TEXT NOT NULL,dependencies_json TEXT NOT NULL,payload_sha256 TEXT NOT NULL,PRIMARY KEY(conversation_id,module,record_id),UNIQUE(conversation_id,module,original_id),FOREIGN KEY(conversation_id) REFERENCES conversations(id))").run();
  for(const event of ['UPDATE','DELETE'])await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_history_archive_related_"+event.toLowerCase()+" BEFORE "+event+" ON coast_history_archive_related BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
  await db.prepare("CREATE TRIGGER IF NOT EXISTS coast_history_archive_related_insert BEFORE INSERT ON coast_history_archive_related WHEN NOT EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=NEW.conversation_id) OR EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=NEW.conversation_id) BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
}
export async function prepareArchivedRelated(db,cid,plan){
  const statements=[];
  for(const {module,metadata} of plan){
    const rid=await relatedRecordId(module,cid,metadata,{published:true});
    const originalId=module==='thinking_soil'?cid:module==='thinking_soil_history'?metadata.assistant_message_id:metadata.id;
    const data={...metadata,conversation_id:cid,...(module.startsWith('dogtalk_')?{scope_key:'conversation:'+cid}:{})};
    const dependencies=['chat/'+cid];
    if(module==='dogtalk_snapshots')dependencies.push('dogtalk_records/'+await relatedRecordId('dogtalk_records',cid,{id:metadata.dogtalk_id},{published:true}));
    const payload=JSON.stringify(data);
    statements.push(db.prepare("INSERT INTO coast_history_archive_related(conversation_id,module,record_id,original_id,payload_json,dependencies_json,payload_sha256) VALUES (?,?,?,?,?,?,?)").bind(cid,module,rid,originalId,payload,JSON.stringify(dependencies),await digestBytes(enc.encode(payload))));
  }
  return statements;
}
export async function archivedRelatedDirectory(db,cid){
  if(!await hasSchema(db))return [];
  return (await db.prepare("SELECT module,record_id FROM coast_history_archive_related WHERE conversation_id=? ORDER BY module,record_id").bind(cid).all()).results.map(r=>r.module+'/'+r.record_id);
}
export async function readArchivedRelated(db,cid,module,rid){
  check(id(cid)&&modules.has(module)&&id(rid),'invalid related identity',400);
  check(await isArchivedWindow(db,cid)&&await hasSchema(db),'archived related record not found',404);
  const row=await db.prepare("SELECT a.* FROM coast_history_archive_related a JOIN conversations c ON c.id=a.conversation_id WHERE a.conversation_id=? AND a.module=? AND a.record_id=? AND c.user_id='owner' AND c.deleted_at IS NULL AND c.conversation_kind='chat'").bind(cid,module,rid).first();
  check(row,'archived related record not found',404);
  check(await digestBytes(enc.encode(row.payload_json))===row.payload_sha256,'archived related payload changed');
  const data=JSON.parse(row.payload_json),dependencies=JSON.parse(row.dependencies_json);
  check(data.conversation_id===cid&&rid===await relatedRecordId(module,cid,data,{published:true}),'archived related identity changed');
  const expected=['chat/'+cid];
  if(module==='dogtalk_snapshots')expected.push('dogtalk_records/'+await relatedRecordId('dogtalk_records',cid,{id:data.dogtalk_id},{published:true}));
  check(JSON.stringify(dependencies)===JSON.stringify(expected),'archived related dependencies changed');
  return {module,id:rid,kind:module,data,dependencies};
}
