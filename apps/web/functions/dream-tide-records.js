import {getWritableHistoryRehearsal,readSelectedProducerState} from './chat-history-writable.js';
import {prepareGeneratedImageReadback} from './independent-image.js';
import {getChatAttachmentRecord} from './chat-attachments.js';
import {sanitizeFurnitureRuns} from './tool-furniture-summary.js';
import {ensureChatSchema,readConversationState} from './chat-store.js';
import {dreamToolAllowed} from './dream-tide-policy.js';
import {localClock} from './dream-tide-schedule.js';

const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const live="EXISTS(SELECT 1 FROM conversations c WHERE c.id=r.conversation_id AND c.user_id='owner' AND c.deleted_at IS NULL AND c.room_type='main' AND c.source='coast' AND c.conversation_kind='chat')";
const active="r.claim_id=? AND r.conversation_id=? AND r.arm_revision=? AND r.status='running' AND a.enabled=1 AND a.revision=r.arm_revision AND "+live;
const args=c=>[c.claimId,c.conversationId,c.revision];
const validBody=s=>typeof s==='string'&&s.trim()&&s.length<=16000;
export async function dreamExecutionConfig(db,cid,revision=null){
  await ensureChatSchema(db);
  const row=await stmt(db,"SELECT revision,model_id,config_json FROM dream_tide_arms WHERE conversation_id=? AND enabled=1 AND (? IS NULL OR revision=?)",cid,revision,revision).first();
  if(!row)return null;
  const config=JSON.parse(row.config_json);
  return config.execution?{revision:row.revision,modelId:row.model_id,...config,execution:{voiceLimit:1,imageLimit:1,...config.execution}}:null;
}
export async function reserveDreamStep(db,claim,index,now=Date.now(),reservation=null){
  await ensureChatSchema(db);
  if(!Number.isSafeInteger(index)||index<0)return false;
  const r=await stmt(db,`INSERT OR IGNORE INTO dream_tide_steps(claim_id,step_index,status,started_at,receipt_json)
    SELECT ?,?,'claimed',?,? WHERE EXISTS(SELECT 1 FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id WHERE ${active})
    AND (SELECT COUNT(*) FROM dream_tide_steps WHERE claim_id=?)=?
    AND NOT EXISTS(SELECT 1 FROM dream_tide_steps WHERE claim_id=? AND status!='completed')`,
    claim.claimId,index,now,reservation?JSON.stringify(reservation):null,...args(claim),claim.claimId,index,claim.claimId).run();
  return r.meta.changes===1;
}
export async function recordDreamStep(db,claim,index,status,receipt,now=Date.now()){
  if(!['completed','failed'].includes(status))throw new TypeError('invalid step status');
  await ensureChatSchema(db);
  const r=await stmt(db,`UPDATE dream_tide_steps SET status=?,receipt_json=?,finished_at=? WHERE claim_id=? AND step_index=? AND status='claimed'
    AND EXISTS(SELECT 1 FROM dream_tide_runs r WHERE r.claim_id=? AND r.conversation_id=? AND r.arm_revision=? AND r.status='running')`,
    status,JSON.stringify(receipt),now,claim.claimId,index,...args(claim)).run();
  return r.meta.changes===1;
}
export async function reserveDreamTool(db,claim,step,index,name,now=Date.now()){
  if(!Number.isSafeInteger(step)||step<0||!Number.isSafeInteger(index)||index<0||typeof name!=='string'||name.length>120)return false;
  await ensureChatSchema(db);
  const config=await dreamExecutionConfig(db,claim.conversationId,claim.revision);
  if(!config||!dreamToolAllowed(config,name))return false;
  const mediaLimit=name==='voice_create'?config.execution.voiceLimit:name==='image_generate'?config.execution.imageLimit:config.execution.toolBudget;
  const r=await stmt(db,`INSERT OR IGNORE INTO dream_tide_tool_events(claim_id,step_index,call_index,tool_name,status,started_at)
    SELECT ?,?,?,?,'claimed',? WHERE EXISTS(SELECT 1 FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id WHERE ${active})
    AND EXISTS(SELECT 1 FROM dream_tide_steps WHERE claim_id=? AND step_index=? AND status='completed')
    AND (SELECT COUNT(*) FROM dream_tide_tool_events WHERE claim_id=?) < (SELECT json_extract(config_json,'$.execution.toolBudget') FROM dream_tide_arms WHERE conversation_id=? AND revision=?)
     AND (SELECT COUNT(*) FROM dream_tide_tool_events WHERE claim_id=? AND tool_name=?) < ?`,
    claim.claimId,step,index,name,now,...args(claim),claim.claimId,step,claim.claimId,claim.conversationId,claim.revision,claim.claimId,name,mediaLimit).run();
  return r.meta.changes===1;
}
export async function recordDreamTool(db,claim,step,index,receipt,now=Date.now()){
  await ensureChatSchema(db);
  const furniture=sanitizeFurnitureRuns([receipt?.furniture]).find(v=>v.id==='dream:'+claim.claimId+':'+step+':'+index);
  const safe={...(furniture?{furniture}:{}),ok:receipt?.ok===true,...(Number.isSafeInteger(receipt?.count)&&receipt.count>=0?{count:receipt.count}:{}),...(Number.isSafeInteger(receipt?.proposed_extra_at)&&receipt.proposed_extra_at>0?{proposed_extra_at:receipt.proposed_extra_at}:{}),...(typeof receipt?.record_id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(receipt.record_id)?{record_id:receipt.record_id}:{})};
  const ref=receipt?.history_image;
  const validId=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
  if(safe.ok&&ref&&Number.isSafeInteger(ref.start)&&ref.start>=0&&validId(ref.message_id)&&validId(ref.attachment_id)&&validId(ref.turn_id)&&ref.attachment_id===safe.record_id&&Number.isSafeInteger(ref.bytes)&&ref.bytes>0&&ref.bytes<=8*1024*1024&&/^[a-f0-9]{64}$/.test(ref.sha256||'')){
    safe.history_image={start:ref.start,message_id:ref.message_id,attachment_id:ref.attachment_id,turn_id:ref.turn_id,bytes:ref.bytes,sha256:ref.sha256};
  }
  const r=await stmt(db,`UPDATE dream_tide_tool_events SET status=?,receipt_json=?,finished_at=? WHERE claim_id=? AND step_index=? AND call_index=? AND status='claimed'
    AND EXISTS(SELECT 1 FROM dream_tide_runs r WHERE r.claim_id=? AND r.conversation_id=? AND r.arm_revision=? AND r.status='running')`,
    safe.ok?'completed':'failed',JSON.stringify(safe),now,claim.claimId,step,index,...args(claim)).run();
  if(r.meta.changes===1)return true;
  // A segmented send commits its success receipt with the actual delivery.
  // The caller's usual receipt recording can acknowledge the same fact only.
  if(safe.ok&&safe.record_id&&!Object.keys(safe).some(k=>!['ok','record_id'].includes(k))){
    const selected=await getWritableHistoryRehearsal(db,claim.conversationId);
    if(!selected)return false;
    const mid='msg_dream_'+claim.claimId+'_'+step+'_'+index,tid='turn_dream_'+claim.claimId+'_'+step+'_'+index;
    if(safe.record_id!==mid)return false;
    const saved=await stmt(db,`SELECT e.receipt_json FROM dream_tide_tool_events e
      JOIN dream_tide_runs r ON r.claim_id=e.claim_id
      JOIN coast_history_freeze_rehearsal f ON f.conversation_id=r.conversation_id
      JOIN coast_history_inc_ops o ON o.conversation_id=f.target_id AND o.op_id=? AND o.turn_id=? AND o.published_revision IS NOT NULL
      JOIN dream_tide_arrivals a ON a.conversation_id=r.conversation_id AND a.turn_id=? AND a.message_id=? AND a.kind='message'
      WHERE e.claim_id=? AND e.step_index=? AND e.call_index=? AND e.tool_name='dream_send_message' AND e.status='completed'
      AND r.conversation_id=? AND r.arm_revision=? AND r.model_id=? AND f.token=? AND f.selection_epoch=? AND f.read_side='incremental_write'`,
      'dream-'+mid,tid,tid,mid,claim.claimId,step,index,claim.conversationId,claim.revision,claim.modelId,selected.token,selected.selection_epoch).first();
    const prior=saved?.receipt_json?JSON.parse(saved.receipt_json):null;
    if(prior?.ok===true&&prior.record_id===safe.record_id&&Object.keys(prior).length===2)return true;
  }
  return false;
}
export async function writeDreamNote(db,claim,body,now=Date.now()){
  if(!validBody(body))return false;
  await ensureChatSchema(db);
  const note=stmt(db,`INSERT OR IGNORE INTO dream_tide_notes(claim_id,conversation_id,model_id,body,created_at)
    SELECT r.claim_id,r.conversation_id,r.model_id,?,? FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id
    WHERE ${active} AND json_extract(a.config_json,'$.execution.writeNote')=1`,body,now,...args(claim));
  const [,r]=await db.batch([stmt(db,`INSERT OR IGNORE INTO dream_tide_arrivals(conversation_id,turn_id,message_id,kind) SELECT r.conversation_id,r.claim_id,'note:'||r.claim_id,'note' FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id WHERE ${active} AND json_extract(a.config_json,'$.execution.writeNote')=1 AND r.model_id NOT LIKE 'chatgpt-plan:%' AND NOT EXISTS(SELECT 1 FROM dream_tide_notes n WHERE n.claim_id=r.claim_id)`,...args(claim)),note]);
  return r.meta.changes===1;
}
// An explicit human reply is data only, never a scheduling action. Scope is
// checked at insertion, and a stable client ID makes network retries harmless.
export async function replyDreamNote(db,cid,claimId,replyId,body,now=Date.now()){
  if(!validBody(body)||typeof replyId!=='string'||!replyId||replyId.length>160)throw new TypeError('invalid note reply');
  await ensureChatSchema(db);
  const r=await stmt(db,`INSERT OR IGNORE INTO dream_tide_replies(id,claim_id,conversation_id,body,created_at)
    SELECT ?,n.claim_id,n.conversation_id,?,? FROM dream_tide_notes n JOIN conversations c ON c.id=n.conversation_id
    WHERE n.claim_id=? AND n.conversation_id=? AND c.user_id='owner' AND c.deleted_at IS NULL`,replyId,body,now,claimId,cid).run();
  return r.meta.changes===1;
}
export async function readDreamNotes(db,cid,limit=20,offset=0){
  await ensureChatSchema(db);
  const n=Math.min(100,Math.max(1,Math.trunc(Number(limit)||20)));
  const rows=(await stmt(db,`SELECT n.* FROM dream_tide_notes n JOIN conversations c ON c.id=n.conversation_id WHERE n.conversation_id=? AND c.user_id='owner' AND c.deleted_at IS NULL ORDER BY n.created_at DESC,n.claim_id LIMIT ? OFFSET ?`,cid,n,Math.max(0,Math.trunc(Number(offset)||0))).all()).results||[];
  for(const row of rows)row.replies=(await stmt(db,"SELECT id,body,created_at FROM dream_tide_replies WHERE conversation_id=? AND claim_id=? ORDER BY created_at,id",cid,row.claim_id).all()).results||[];
  return rows;
}
export async function readDreamActivity(db,cid,limit=20,offset=0,mediaId=null){
  await ensureChatSchema(db);
  const n=Math.min(100,Math.max(1,Math.trunc(Number(limit)||20)));
  const rows=(await stmt(db,`SELECT r.claim_id,r.kind,r.local_day,r.model_id,r.status,r.started_at,r.updated_at,r.result_json FROM dream_tide_runs r JOIN conversations c ON c.id=r.conversation_id
    WHERE r.conversation_id=? AND c.user_id='owner' AND c.deleted_at IS NULL
    AND (? IS NULL OR EXISTS(SELECT 1 FROM dream_tide_tool_events t WHERE t.claim_id=r.claim_id AND
      ((t.tool_name='voice_create' AND ?='voice_dream_'||t.claim_id||'_'||t.step_index||'_'||t.call_index) OR
       (t.tool_name='image_generate' AND ?='att_dream_'||t.claim_id||'_'||t.step_index||'_'||t.call_index))))
    ORDER BY r.started_at DESC,r.claim_id LIMIT ? OFFSET ?`,cid,mediaId,mediaId,mediaId,n,Math.max(0,Math.trunc(Number(offset)||0))).all()).results||[];
  for(const row of rows){
    row.result=row.result_json?JSON.parse(row.result_json):null;delete row.result_json;
    row.tools=(await stmt(db,"SELECT step_index,call_index,tool_name,status,receipt_json,started_at,finished_at FROM dream_tide_tool_events WHERE claim_id=? ORDER BY step_index,call_index",row.claim_id).all()).results.map(s=>({...s,receipt:s.receipt_json?JSON.parse(s.receipt_json):null,receipt_json:undefined}));
    row.steps=(await stmt(db,"SELECT step_index,status,receipt_json,started_at,finished_at FROM dream_tide_steps WHERE claim_id=? ORDER BY step_index",row.claim_id).all()).results.map(s=>({...s,receipt:s.receipt_json?JSON.parse(s.receipt_json):null,receipt_json:undefined}));
  }
  return rows;
}
export async function previousDream(db,claim){
  await ensureChatSchema(db);
  return await stmt(db,`SELECT p.claim_id,p.started_at,p.status,p.result_json FROM dream_tide_runs p JOIN dream_tide_runs r ON r.claim_id=?
    WHERE p.conversation_id=r.conversation_id AND p.claim_id!=r.claim_id AND p.started_at<=r.started_at ORDER BY p.started_at DESC,p.claim_id LIMIT 1`,claim.claimId).first();
}
export async function readDreamHistory(db,cid,{mode='window',start=0,count=1,since=null,maxTurns=1,until=Date.now(),includeAttachments=false}={}){
  if(!['window','since_previous'].includes(mode)||!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(count)||count<1||count>maxTurns)throw new TypeError('invalid history range');
  const selected=await getWritableHistoryRehearsal(db,cid);
  const history=selected?await readSelectedProducerState(db,selected):await readConversationState(db,cid);
  const describe=v=>includeAttachments&&v.attachments?.length?{attachments:v.attachments.map(({id,type,name,mime,size})=>({id,type,name,mime,size,delivery:'metadata_only'}))}:{};
  const turns=history.turns.flatMap((turn,index)=>{
    const key=String(turn.user.active),u=turn.user.variants[turn.user.active];
    const autonomous=turn.turn_type==='dream_tide'&&!turn.user.variants.length;
    if(!autonomous&&(!u||u.hidden))return [];
    const list=turn.assistant.variantsByUserVariant[key]||[],a=list[turn.assistant.activeByUserVariant[key]];
    const selected=a?.reply_sequence?list.filter(v=>v.reply_sequence?.id===a.reply_sequence.id).sort((x,y)=>x.reply_sequence.index-y.reply_sequence.index):a?[a]:[];
    const messages=[...(u?[{role:'user',id:u.id,content:u.content,created_at:u.created_at,...describe(u)}]:[]),...selected.filter(v=>!v.hidden).map(v=>({role:'assistant',id:v.id,content:v.content,created_at:v.created_at,...describe(v),...(autonomous?{generation_source:'dream_tide',wake_activity_id:turn.wake_activity_id}:{})}))];
    const bounded=messages.filter(m=>{const time=Date.parse(m.created_at);return mode==='window'||(Number.isFinite(time)&&time>since&&time<=until);});
    return bounded.length?[{index,turn_id:turn.id,messages:bounded}]:[];
  });
  if(mode==='since_previous'&&!Number.isSafeInteger(since))return {total:0,turns:[],reason:'no_previous_wake'};
  const rows=turns.slice(start,start+count);
  // Return whole turns or reject. Do not silently replace originals with excerpts.
  if(JSON.stringify(rows).length>60000)return {total:turns.length,turns:[],reason:'range_too_large'};
  return {total:turns.length,turns:rows,next:start+rows.length<turns.length?start+rows.length:null};
}
export async function finishDreamActivity(db,claim,status,result,now=Date.now()){
  if(!['completed','failed','cancelled','interrupted'].includes(status))throw new TypeError('invalid activity status');
  await ensureChatSchema(db);
  const encoded=JSON.stringify(result);
  const guard=status==='completed'?`AND EXISTS(SELECT 1 FROM dream_tide_arms a JOIN dream_tide_runs r ON r.conversation_id=a.conversation_id WHERE ${active})`:'';
  const values=status==='completed'?args(claim):[];
  const at=result.proposed_extra_at;
  const cfg=status==='completed'&&Number.isSafeInteger(at)&&at>now?await dreamExecutionConfig(db,claim.conversationId,claim.revision):null;
  const day=cfg?.allowExtra&&cfg.execution.extraPerDay>0?localClock(at,cfg.timeZone).day:null;
  const statements=[
    stmt(db,`UPDATE dream_tide_runs SET status=?,result_json=?,updated_at=MAX(updated_at,?) WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running' ${guard}`,status,encoded,now,...args(claim),...values),
    stmt(db,`UPDATE dream_tide_arms SET extra_id=NULL,extra_at=NULL WHERE conversation_id=? AND revision=? AND EXISTS(
      SELECT 1 FROM dream_tide_runs WHERE claim_id=? AND kind='extra' AND status=? AND result_json=? AND slot_key='extra:'||dream_tide_arms.extra_id)`,claim.conversationId,claim.revision,claim.claimId,status,encoded)
  ];
  if(day)statements.push(stmt(db,`UPDATE dream_tide_arms SET extra_id=?,extra_at=? WHERE conversation_id=? AND revision=? AND enabled=1 AND extra_id IS NULL
    AND EXISTS(SELECT 1 FROM dream_tide_runs WHERE claim_id=? AND status='completed' AND result_json=?)
    AND (SELECT COUNT(*) FROM dream_tide_runs WHERE conversation_id=? AND local_day=? AND kind='extra')<?`,
    claim.claimId,at,claim.conversationId,claim.revision,claim.claimId,encoded,claim.conversationId,day,cfg.execution.extraPerDay));
  // Set the actual outcome in the same transaction, including rejected proposals.
  statements.push(stmt(db,`UPDATE dream_tide_runs SET result_json=json_set(result_json,'$.extra_scheduled',
    json(CASE WHEN EXISTS(SELECT 1 FROM dream_tide_arms a WHERE a.conversation_id=? AND a.revision=? AND a.extra_id=?) THEN 'true' ELSE 'false' END))
    WHERE claim_id=? AND status=? AND result_json=?`,claim.conversationId,claim.revision,claim.claimId,claim.claimId,status,encoded));
  statements.unshift(stmt(db,`INSERT OR IGNORE INTO dream_tide_arrivals(conversation_id,turn_id,message_id,kind) SELECT conversation_id,claim_id,'failure:'||claim_id,'failure' FROM dream_tide_runs WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running' AND ?!='completed' AND model_id NOT LIKE 'chatgpt-plan:%'`,...args(claim),status));
  const r=await db.batch(statements);
  return {finished:r[1].meta.changes===1,extraScheduled:Boolean(day&&r[3].meta.changes===1)};
}

export const DREAM_HISTORY_TEXT_BYTES=12000;
const liveHistoryFileClaim=async(db,claim)=>Boolean(await stmt(db,`SELECT 1 FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id WHERE ${active}`, ...args(claim)).first());
export async function readDreamHistoryFile(db,claim,input){
  const cfg=await dreamExecutionConfig(db,claim.conversationId,claim.revision);
  if(!cfg?.execution?.allowHistoryFileRead||!cfg.execution.readHistory||!cfg.execution.includeHistoryAttachments||!await liveHistoryFileClaim(db,claim))throw Error('history_file_not_authorized');
  const {start,message_id,attachment_id}=input;
  if(!Number.isSafeInteger(start)||start<0||typeof message_id!=='string'||typeof attachment_id!=='string')throw Error('invalid_history_file_source');
  const page=await readDreamHistory(db,claim.conversationId,{start,count:1,maxTurns:1,includeAttachments:true});
  const turn=page.turns[0],msg=turn?.messages.find(m=>m.id===message_id),ref=msg?.attachments?.find(a=>a.id===attachment_id);
  const mime=String(ref?.mime||'').toLowerCase().split(';')[0].trim();
  if(!ref||ref.type!=='file'||!['text/plain','text/markdown','text/csv','application/json'].includes(mime)||ref.size<1||ref.size>DREAM_HISTORY_TEXT_BYTES)throw Error('unsupported_or_oversized_history_file');
  const row=await getChatAttachmentRecord(db,claim.conversationId,attachment_id);
  if(row.kind!=='file'||row.mime!==ref.mime||Number(row.size)!==ref.size||(row.turn_id!==null&&row.turn_id!==turn.turn_id))throw Error('history_file_source_mismatch');
  const bytes=new Uint8Array(row.data);
  if(bytes.length!==ref.size)throw Error('history_file_original_mismatch');
  const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(content.includes('\u0000'))throw Error('history_file_not_text');
  if(!await liveHistoryFileClaim(db,claim))throw Error('history_file_not_authorized');
  const fresh=await readDreamHistory(db,claim.conversationId,{start,count:1,maxTurns:1,includeAttachments:true});
  if(fresh.turns[0]?.turn_id!==turn.turn_id||!fresh.turns[0]?.messages.some(m=>m.id===message_id&&m.attachments?.some(a=>a.id===attachment_id)))throw Error('history_file_source_changed');
  return {ok:true,record_id:attachment_id,turn_id:turn.turn_id,message_id,mime,bytes:bytes.length,content,delivery:'prepared_tool_result'};
}

export async function prepareDreamHistoryImage(db,claim,input){
  const cfg=await dreamExecutionConfig(db,claim.conversationId,claim.revision);
  if(!cfg?.execution?.allowHistoryImageRead||!cfg.execution.readHistory||!cfg.execution.includeHistoryAttachments||!await liveHistoryFileClaim(db,claim))throw Error('history_image_not_authorized');
  const {start,message_id,attachment_id}=input;
  if(!Number.isSafeInteger(start)||start<0||typeof message_id!=='string'||typeof attachment_id!=='string')throw Error('invalid_history_image_source');
  const page=await readDreamHistory(db,claim.conversationId,{start,count:1,maxTurns:1,includeAttachments:true});
  const turn=page.turns[0],msg=turn?.messages.find(m=>m.id===message_id),ref=msg?.attachments?.find(a=>a.id===attachment_id);
  if(!ref||ref.type!=='image'||!['image/png','image/jpeg','image/webp'].includes(ref.mime)||ref.size<1||ref.size>8*1024*1024)throw Error('unsupported_or_oversized_history_image');
  const row=await getChatAttachmentRecord(db,claim.conversationId,attachment_id);
  if(row.kind!=='image'||row.mime!==ref.mime||Number(row.size)!==ref.size||(row.turn_id!==null&&row.turn_id!==turn.turn_id))throw Error('history_image_source_mismatch');
  const bytes=new Uint8Array(row.data);
  if(bytes.length!==ref.size)throw Error('history_image_original_mismatch');
  const prepared=prepareGeneratedImageReadback({attachmentId:attachment_id,bytes,mime:row.mime,visionSupported:true});
  if(!await liveHistoryFileClaim(db,claim))throw Error('history_image_not_authorized');
  const fresh=await readDreamHistory(db,claim.conversationId,{start,count:1,maxTurns:1,includeAttachments:true});
  if(fresh.turns[0]?.turn_id!==turn.turn_id||!fresh.turns[0]?.messages.some(m=>m.id===message_id&&m.attachments?.some(a=>a.id===attachment_id)))throw Error('history_image_source_changed');
  prepared.continuationMessage.content[0].text='【历史图像原件 · 系统转交】附件 '+attachment_id+'，来源消息 '+message_id+'。这不是人类新发言，不是本轮生成图像；请以实际像素为准。';
  const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
  return {id:attachment_id,bytes:bytes.length,message:prepared.continuationMessage,historyRef:{start,message_id,attachment_id},turn_id:turn.turn_id,sha256};
}
