import {readDreamHistoryFile,prepareDreamHistoryImage} from './dream-tide-records.js';
import {reserveWakeDogtalkSnapshot,confirmWakeDogtalkDelivery} from './dogtalk-store.js';
import {organizeWakePlanSoil} from './memory/memory-soil-organizer.js';
import {estimateWireInputTokens} from './context-budget.js';
import {claimDreamTide,dreamTideClaimAuthorized,heartbeatDreamTide,recoverDreamTide,recordDreamPhase} from './dream-tide-ledger.js';
import {dreamExecutionConfig,finishDreamActivity,reserveDreamStep,recordDreamStep,reserveDreamTool,recordDreamTool,readDreamHistory,previousDream,writeDreamNote} from './dream-tide-records.js';
import {buildDreamContext,buildDreamToolContext} from './dream-tide-executor.js';
import {recoverSingleChatRuns} from './chat-single-run.js';
import {recoverStaleReplyRuns} from './chat-reply-run.js';
import {executeModelTool} from './tool-registry-core.js';
import {proposeDreamMemory} from './dream-tide-memory.js';
import {generateDreamImage} from './dream-tide-image.js';
import {ensureChatSchema} from './chat-store.js';

// Internal device execution admission. The owner-authenticated HTTP route
// verifies its nonportable device grant before calling this function.
// Never accept account tokens
// or send a plan model to an API-key provider from this module.
export function deviceDreamPlanSlug(modelId){
  if(typeof modelId!=='string'||!modelId.startsWith('chatgpt-plan:'))return null;
  const slug=modelId.slice('chatgpt-plan:'.length);
  return /^[A-Za-z0-9_.:-]{1,160}$/.test(slug)?slug:null;
}

export async function claimDeviceDream(env,cid,{revision,modelId,deviceHistoryVision=false,now=Date.now(),clock=Date.now}={}){
  if(env.COAST_DEVICE_DREAM_TIDE_ENABLED!=='true'||!env.COAST_CHAT_DB)
    return {status:'disabled'};
  if(!deviceDreamPlanSlug(modelId)||typeof revision!=='string'||!revision)
    return {status:'not_authorized'};
  const db=env.COAST_CHAT_DB;
  const settings=await dreamExecutionConfig(db,cid,revision);
  if(!settings||settings.modelId!==modelId)return {status:'not_authorized'};
  await recoverSingleChatRuns(db,now);
  await recoverStaleReplyRuns(db,now,cid);
  await recoverDreamTide(db,now);
  // The same D1 unique slot, revision and ordinary chat exclusion apply to
  // device and server activity. No copy of the online window is made.
  const claim=await claimDreamTide(db,cid,{now,currentModelId:modelId,busy:false,expectedRevision:revision});
  if(!claim)return {status:'not_due'};
  let phase='context';
  try{
    if(!await recordDreamPhase(db,claim,phase,clock()))throw new Error('revoked');
    if(!await dreamTideClaimAuthorized(db,claim))throw new Error('revoked');
    const actual=await dreamExecutionConfig(db,cid,claim.revision);
    if(!actual||actual.modelId!==modelId)throw new Error('revoked');
    phase='tools_prepare';
    if(!await recordDreamPhase(db,claim,phase,clock()))throw new Error('revoked');
    const {allowed}=await buildDreamToolContext(env,{...claim,deviceHistoryVision:deviceHistoryVision===true},actual,now);
    const context=await buildDreamContext(db,claim,actual,now,env,actual.execution.toolBudget?allowed:[]);
    phase='claim_response_ready';
    if(!await recordDreamPhase(db,claim,phase,clock()))throw new Error('revoked');
    const saved=await stmt(db,`UPDATE dream_tide_runs SET result_json=json_set(COALESCE(result_json,'{}'),'$.context',json(?),'$.dogtalk_reference',json(?),'$.device_history_vision',json(?)) WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running' AND EXISTS(SELECT 1 FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1)`,JSON.stringify(context.contextReceipt),JSON.stringify(context.dogtalkReference),JSON.stringify(deviceHistoryVision===true),claim.claimId,cid,claim.revision,cid,claim.revision).run();
    if(saved.meta.changes!==1)throw Error('revoked');
    return {status:'claimed',claim,settings:actual,context,tools:actual.execution.toolBudget?allowed:[]};
  }catch{
    // No inference was sent. Consume the claimed slot, never replay it.
    const authorized=await dreamTideClaimAuthorized(db,claim);
    const reason=authorized?(phase==='tools_prepare'?'tool_context_unavailable':'context_unavailable'):'authorization_ended';
    await finishDreamActivity(db,claim,authorized?'failed':'cancelled',{
      reason,phase,total_tokens:0,reported_cost:null,activities:[],
    },clock());
    return {status:reason};
  }
}

const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const integer=(x,min=0)=>Number.isSafeInteger(x)&&x>=min;
const str=(x,max=160)=>typeof x==='string'&&x.length>0&&x.length<=max;
const exact=(a,keys)=>a&&typeof a==='object'&&!Array.isArray(a)&&Object.keys(a).length===keys.length&&keys.every(k=>Object.hasOwn(a,k));
export async function deviceKeyDigest(key){
  if(typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))return null;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key)))].map(v=>v.toString(16).padStart(2,'0')).join('');
}
export async function deviceGrant(db,cid,revision,key){
  const digest=await deviceKeyDigest(key);
  if(!digest||!str(revision))return null;
  await ensureChatSchema(db);
  return await stmt(db,`SELECT model_id,device_request_limit FROM dream_tide_arms
    WHERE conversation_id=? AND revision=? AND enabled=1 AND device_digest=?`,cid,revision,digest).first();
}
async function liveClaim(db,cid,revision,claimId,modelId){
  const row=await stmt(db,`SELECT claim_id,started_at,updated_at,model_id,result_json FROM dream_tide_runs WHERE conversation_id=? AND arm_revision=? AND claim_id=? AND model_id=? AND status='running'`,cid,revision,claimId,modelId).first();
  return row?{conversationId:cid,claimId,revision,modelId,startedAt:row.started_at,updatedAt:row.updated_at,diagnostics:row.result_json?JSON.parse(row.result_json):{}}:null;
}
async function stepRows(db,claim){
  return (await stmt(db,'SELECT step_index,status,receipt_json,device_dispatch_done FROM dream_tide_steps WHERE claim_id=? ORDER BY step_index',claim.claimId).all()).results;
}
async function toolRows(db,claim){
  return (await stmt(db,'SELECT step_index,call_index,tool_name,status,receipt_json FROM dream_tide_tool_events WHERE claim_id=? ORDER BY step_index,call_index',claim.claimId).all()).results;
}
function reportedUsage(v){
  if(!v||typeof v!=='object'||!integer(v.total_tokens)||v.total_tokens>1000000000)return null;
  return {total_tokens:v.total_tokens,...Object.fromEntries(['prompt_tokens','completion_tokens'].filter(k=>integer(v[k])).map(k=>[k,v[k]]))};
}
function totals(rows){
  let total=0;
  for(const r of rows){
    const n=r.receipt_json?JSON.parse(r.receipt_json).usage?.total_tokens:null;
    if(r.status!=='completed'||!integer(n)||!Number.isSafeInteger(total+n))return null;
    total+=n;
  }
  return total;
}
const failure=reason=>({ok:false,reason});
function parseCalls(value){
  if(!Array.isArray(value)||value.length>128)return null;
  const seen=new Set(),calls=[];
  for(const call of value){
    const id=call?.id,name=call?.function?.name,args=call?.function?.arguments;
    if(!str(id)||seen.has(id)||typeof name!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(name)||typeof args!=='string'||args.length>60000)return null;
    let parsed;try{parsed=JSON.parse(args);}catch{return null;}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
    seen.add(id);calls.push({id,name,args,parsed});
  }
  return calls;
}
import {appendDreamMessage,readConversationState} from './chat-store.js';
import {listStickers} from './sticker-library.js';
async function runDeviceTool(env,claim,actual,call,step,index,now,clock,images){
  const db=env.COAST_CHAT_DB,cid=claim.conversationId,e=actual.execution,name=call.name,a=call.parsed;
  const {toolContext,imageModel,commonNames,allowed}=await buildDreamToolContext(env,claim,actual,claim.startedAt);
  if(!allowed.some(t=>t.function.name===name)||!await reserveDreamTool(db,claim,step,index,name,now))return failure('unavailable_or_budget');
  let result=failure('unavailable_or_invalid');
  let furniture=null,historyImage=null;
  try{
    if(!await dreamTideClaimAuthorized(db,claim))throw Error('revoked');
    if(name==='dream_read_history'&&exact(a,['mode','start','count'])){
      const previous=await previousDream(db,claim);
      result=await readDreamHistory(db,cid,{...a,since:previous?.started_at??null,until:claim.startedAt,maxTurns:e.readTurns,includeAttachments:e.includeHistoryAttachments===true});
    }else if(name==='dream_read_history_file'&&exact(a,['start','message_id','attachment_id'])){
      result=await readDreamHistoryFile(db,claim,a);
    }else if(name==='dream_read_history_image'&&exact(a,['start','message_id','attachment_id'])){
      const next=await prepareDreamHistoryImage(db,claim,a);
      if(images.some(x=>x.id===next.id)||images.reduce((n,x)=>n+x.bytes,0)+next.bytes>8*1024*1024)result=failure('image_readback_budget');
      else{historyImage=next;result={ok:true,record_id:next.id,readback:'prepared_for_next_request'};}
    }else if(name==='dream_sticker_search'&&a&&Object.keys(a).every(k=>['q','cursor'].includes(k))){
      if((await readConversationState(db,cid)).context_settings?.sticker_send_enabled===true)result={ok:true,...await listStickers(db,a,{allowSend:true})};
    }else if(name==='dream_send_message'&&a&&Object.hasOwn(a,'body')&&Object.keys(a).every(k=>['body','image_ids','sticker_ids','voice_ids'].includes(k))){
      result=await appendDreamMessage(db,claim,step,index,a.body,now,Object.hasOwn(a,'image_ids')?a.image_ids:[],Object.hasOwn(a,'sticker_ids')?a.sticker_ids:[],Object.hasOwn(a,'voice_ids')?a.voice_ids:[]);
    }else if(name==='dream_write_note'&&exact(a,['body'])){
      result={ok:await writeDreamNote(db,claim,a.body,now)};
    }else if(name==='dream_schedule_extra'&&exact(a,['at'])&&typeof a.at==='string'&&/(Z|[+-]\d{2}:\d{2})$/.test(a.at)){
      const at=Date.parse(a.at),rows=await toolRows(db,claim);
      const prior=rows.some(r=>r.receipt_json&&JSON.parse(r.receipt_json).proposed_extra_at);
      if(integer(at,now+1)&&!prior)result={ok:true,status:'proposed_pending_completion',proposed_extra_at:at};
    }else if(name==='dream_memory_candidate'&&exact(a,['title','content','destination'])){
      const v=await proposeDreamMemory(db,a,{...toolContext,autonomous_event:{step,index}},now);
      result={ok:true,data:v,...(v.id?{record_id:v.id}:{})};
    }else if(name==='image_generate'&&imageModel&&exact(a,['prompt'])){
      const v=await generateDreamImage(db,env,a,{...toolContext,autonomous_event:{step,index}},{expectedModel:imageModel});
      result={ok:true,record_id:v.id,data:{...v,readback:'not_delivered'}};
    }else if(commonNames.has(name)&&!(name==='library_write'&&!(a.action==='create'?e.allowLibraryWrite:['edit','delete'].includes(a.action)&&e.allowLibraryEdit))&&!(name==='create_diary'&&('replace_id' in a||'conflict_mode' in a))){
      const callId='dream:'+claim.claimId+':'+step+':'+index;
      const value=await executeModelTool(db,{id:callId,type:'function',function:{name,arguments:call.args}},{...toolContext,tool_call_id:callId,autonomous_event:{step,index},on_tool_run:v=>{furniture=v;}});
      const recordId=name==='library_write'?(value?.note?.id||value?.id):['create_moment','create_diary','moment_comment','moment_like'].includes(name)?value?.record_id:['calendar_create','calendar_update','calendar_delete','voice_create'].includes(name)?value?.id:['global_excerpt_propose','user_portrait_propose'].includes(name)?value?.candidate_id:null;
      result=JSON.stringify(value).length<=24000?{ok:value?.ok!==false,data:value,...(recordId?{record_id:recordId}:{})}:recordId?{ok:true,record_id:recordId,reason:'saved_result_body_omitted'}:failure('result_too_large');
    }
  }catch{result=failure('tool_failed');}
  const receipt={...(furniture?{furniture}:{}),ok:result.ok===true||(Array.isArray(result.turns)&&!result.reason),...(Array.isArray(result.turns)?{count:result.turns.length}:{}),...(result.record_id?{record_id:result.record_id}:{}),...(result.proposed_extra_at?{proposed_extra_at:result.proposed_extra_at}:{})};
  if(historyImage&&result.ok)receipt.history_image={...historyImage.historyRef,turn_id:historyImage.turn_id,bytes:historyImage.bytes,sha256:historyImage.sha256};
  if(!await recordDreamTool(db,claim,step,index,receipt,clock()))return failure('tool_settlement_unconfirmed');
  if(historyImage&&result.ok)images.push(historyImage);
  return result;
}
/** Owner-authenticated route calls this only with the nonportable device key.
 * It accepts normalized receipts and tool arguments, never OAuth credentials,
 * raw provider output, reasoning items, or the model's private final text. */
export async function deviceDreamAction(env,cid,value,now=Date.now(),clock=Date.now){
  if(env.COAST_DEVICE_DREAM_TIDE_ENABLED!=='true')return failure('disabled');
  const db=env.COAST_CHAT_DB,grant=await deviceGrant(db,cid,value.revision,value.deviceKey);
  if(!grant||!deviceDreamPlanSlug(grant.model_id)||value.modelId!==grant.model_id)return failure('not_authorized');
  if(value.action==='claim'){
    const result=await claimDeviceDream(env,cid,{revision:value.revision,modelId:grant.model_id,deviceHistoryVision:value.history_vision===true,now,clock});
    if(result.status!=='claimed')return {ok:false,reason:result.status};
    // Do not transfer the prior raw ledger row; context already includes
    // the selected and labeled previous-activity summary.
    return {ok:true,claim:result.claim,settings:result.settings,instructions:result.context.messages[0].content,tools:result.tools,requestLimit:grant.device_request_limit};
  }
  const claim=await liveClaim(db,cid,value.revision,value.claim_id,grant.model_id);
  if(!claim||!await dreamTideClaimAuthorized(db,claim))return failure('authorization_ended');
  if(value.action==='heartbeat')return {ok:await heartbeatDreamTide(db,claim,now)};
  if(value.action==='received')return {ok:await recordDreamPhase(db,claim,'device_received',now)};
  const actual=await dreamExecutionConfig(db,cid,value.revision);
  if(!actual)return failure('authorization_ended');
  const rows=await stepRows(db,claim),used=totals(rows),index=value.step;
  const authorize=async()=>{if(!await dreamTideClaimAuthorized(db,claim))throw Error('authorization_ended');};
  const soilOptions={model:grant.model_id,claimId:claim.claimId,authorize,includeUserPortrait:actual.execution.includeUserPortrait,includeSelfPortrait:actual.execution.includeSelfPortrait};
  if(value.action==='soil_prepare'){
    const last=rows.at(-1),lastReceipt=last?.receipt_json?JSON.parse(last.receipt_json):null;
    if(rows.some(x=>x.receipt_json&&JSON.parse(x.receipt_json).purpose==='soil')||last?.status!=='completed'||lastReceipt?.finish_reason!=='stop'||last.device_dispatch_done!==1)
      return failure('soil_not_due');
    const events=await toolRows(db,claim);
    if(events.some(x=>x.status==='claimed'))return failure('tool_unconfirmed');
    const sent=events.filter(x=>x.tool_name==='dream_send_message'&&x.status==='completed').at(-1);
    const assistantId=sent?.receipt_json?JSON.parse(sent.receipt_json).record_id:null;
    if(!assistantId)return {ok:true,skipped:true,reason:'no_sent_message'};
    if(rows.length>=grant.device_request_limit||rows.length>actual.execution.toolBudget||used===null||used>=actual.execution.tokenBudget)
      return {ok:true,skipped:true,reason:'soil_request_budget'};
    const prepared=await organizeWakePlanSoil(env,cid,{...soilOptions,assistantId,phase:'prepare'});
    if(prepared.skipped)return {ok:true,skipped:true,reason:prepared.reason};
    const remaining=actual.execution.tokenBudget-used-estimateWireInputTokens({messages:[{role:'system',content:prepared.prompt}]})-256;
    if(remaining<1)return {ok:true,skipped:true,reason:'soil_token_budget'};
    const source={expected_turn_id:prepared.expected_turn_id,expected_assistant_id:prepared.expected_assistant_id,expected_soil_revision:prepared.expected_soil_revision,expected_history_revision:prepared.expected_history_revision};
    if(!await reserveDreamStep(db,claim,rows.length,clock(),{purpose:'soil',source}))return failure('soil_reservation_unconfirmed');
    return {ok:true,step:rows.length,prompt:prepared.prompt,remaining,max_result_chars:prepared.max_result_chars,outputHint:Math.min(actual.execution.outputLimit,3200,remaining)};
  }
  if(value.action==='soil_commit'){
    const last=rows.at(-1),reserved=last?.receipt_json?JSON.parse(last.receipt_json):null;
    if(!integer(index)||last?.step_index!==index||last.status!=='claimed'||reserved?.purpose!=='soil')return failure('soil_not_reserved');
    const usage=reportedUsage(value.usage),prior=totals(rows.slice(0,-1));
    const eligible=value.finish==='stop'&&usage&&prior!==null&&prior+usage.total_tokens<=actual.execution.tokenBudget&&typeof value.result_text==='string'&&value.result_text.length<=16000;
    const receipt={purpose:'soil',usage,cost:null,model:grant.model_id,finish_reason:value.finish==='stop'?'stop':'failed',soil_status:'unconfirmed'};
    // Consume the reservation before any storage operation; never replay an uncertain commit.
    if(!await recordDreamStep(db,claim,index,usage?'completed':'failed',receipt,clock()))return failure('soil_settlement_unconfirmed');
    let soil={status:'failed',reason:'soil_result_unconfirmed'};
    if(eligible)try{
      const result=await organizeWakePlanSoil(env,cid,{...soilOptions,assistantId:reserved.source.expected_assistant_id,phase:'commit',prepared:reserved.source,resultText:value.result_text,usage:{input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens}});
      soil={status:result.skipped?'skipped':result.degraded?'failed':'completed',reason:result.reason||null};
    }catch{soil={status:'failed',reason:'soil_commit_unconfirmed'};}
    const dispatch=await stmt(db,"UPDATE dream_tide_steps SET device_dispatch_done=1,receipt_json=? WHERE claim_id=? AND step_index=? AND device_dispatch_done=0",JSON.stringify({...receipt,soil_status:soil.status,soil_reason:soil.reason}),claim.claimId,index).run();
    if(dispatch.meta.changes!==1)return failure('soil_settlement_unconfirmed');
    return {ok:true,soil};
  }
  if(value.action==='reserve'){
    if(!integer(index)||index!==rows.length||index>=grant.device_request_limit||index>actual.execution.toolBudget||used===null||used>=actual.execution.tokenBudget||rows.at(-1)?.receipt_json&&JSON.parse(rows.at(-1).receipt_json).finish_reason!=='tool_calls')return failure('request_budget_or_sequence');
    const events=await toolRows(db,claim);
    if(events.some(r=>r.status==='claimed')||rows.some(r=>r.device_dispatch_done!==1))return failure('tool_unconfirmed');
    const refs=events.filter(r=>r.step_index===index-1&&r.status==='completed'&&r.tool_name==='dream_read_history_image').map(r=>JSON.parse(r.receipt_json||'{}').history_image);
    const ids=[];
    if(refs.length){
      if(claim.diagnostics.device_history_vision!==true||refs.some(r=>!r))return failure('history_image_source_unconfirmed');
      let bytes=0;
      try{for(const ref of refs){const fresh=await prepareDreamHistoryImage(db,claim,ref);if(fresh.turn_id!==ref.turn_id||fresh.sha256!==ref.sha256||fresh.bytes!==ref.bytes||ids.includes(fresh.id))return failure('history_image_source_changed');ids.push(fresh.id);bytes+=fresh.bytes;}}catch{return failure('history_image_source_changed');}
      if(bytes>8*1024*1024)return failure('image_readback_budget');
    }
    if(JSON.stringify(value.image_ids??[])!==JSON.stringify(ids))return failure('history_image_delivery_mismatch');
    const reserved=await reserveDreamStep(db,claim,index,now,ids.length?{image_readback_prepared:ids}:null);
    if(reserved){
      if(index===0&&claim.diagnostics.dogtalk_reference){try{await reserveWakeDogtalkSnapshot(db,claim,claim.diagnostics.dogtalk_reference,now);}catch{await recordDreamStep(db,claim,index,'failed',{usage:null,cost:null,error_type:'wake_dogtalk_changed'},now);return failure('wake_dogtalk_changed');}}
      await recordDreamPhase(db,claim,'request_reserved',now);
    }
    return {ok:reserved,image_ids:ids};
  }
  if(value.action==='step'){
    if(!integer(index)||rows.at(-1)?.step_index!==index||rows.at(-1)?.status!=='claimed'||rows.at(-1)?.receipt_json&&JSON.parse(rows.at(-1).receipt_json).purpose==='soil')return failure('step_not_reserved');
    const calls=parseCalls(value.calls),usage=reportedUsage(value.usage);
    const finish=value.finish;
    if(!calls||!['stop','tool_calls','failed'].includes(finish)||finish==='stop'&&calls.length||finish==='tool_calls'&&!calls.length||finish==='failed'&&calls.length)return failure('invalid_step');
    const prepared=JSON.parse(rows.at(-1)?.receipt_json||'{}').image_readback_prepared;
    const receipt={usage,cost:null,model:grant.model_id,finish_reason:finish,requested_tools:calls.map(c=>c.name),...(Array.isArray(prepared)&&prepared.length?{[finish==='failed'?'image_readback_unconfirmed':'image_readback_accepted']:prepared}:{})};
    if(finish==='failed'&&Number.isInteger(value.http_status)&&value.http_status>=100&&value.http_status<=599)receipt.http_status=value.http_status;
    if(finish==='failed')receipt.error_type=typeof value.reason==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(value.reason)?value.reason:'plan_request_unconfirmed';
    if(!await recordDreamStep(db,claim,index,finish==='failed'?'failed':'completed',receipt,now))return failure('step_unconfirmed');
    if(index===0&&finish!=='failed'&&await dreamTideClaimAuthorized(db,claim)){
      const context={...claim.diagnostics.context,stage:'provider_response_received'};
      if(claim.diagnostics.dogtalk_reference)context.dogtalk=await confirmWakeDogtalkDelivery(db,claim,claim.diagnostics.dogtalk_reference,now);
      await stmt(db,"UPDATE dream_tide_runs SET result_json=json_remove(json_set(result_json,'$.context',json(?)),'$.dogtalk_reference') WHERE claim_id=? AND status='running'",JSON.stringify(context),claim.claimId).run();
    }
    await recordDreamPhase(db,claim,'tool_dispatch',now);
    const results=[],images=[];
    const after=usage&&totals([...rows.slice(0,-1),{status:'completed',receipt_json:JSON.stringify(receipt)}]);
    // A last request must have no tools; unknown usage is terminal.
    for(let i=0;i<calls.length;i++){
      const c=calls[i];let result=failure('budget_or_usage_unknown');
      if(after!==null&&after<actual.execution.tokenBudget&&index<actual.execution.toolBudget&&index+1<grant.device_request_limit&&await dreamTideClaimAuthorized(db,claim))
        result=await runDeviceTool(env,claim,actual,c,index,i,clock(),clock,images);
      results.push({role:'tool',tool_call_id:c.id,name:c.name,content:JSON.stringify(result)});
    }
    const dispatch=await stmt(db,"UPDATE dream_tide_steps SET device_dispatch_done=1 WHERE claim_id=? AND step_index=? AND device_dispatch_done=0",claim.claimId,index).run();
    if(dispatch.meta.changes!==1)return failure('tool_settlement_unconfirmed');
    await recordDreamPhase(db,claim,'step_recorded',clock());
    return {ok:true,results,images:images.map(x=>({id:x.id,bytes:x.bytes,message:x.message})),canContinue:finish==='tool_calls'&&after!==null&&after<actual.execution.tokenBudget&&index<actual.execution.toolBudget&&index+1<grant.device_request_limit};
  }
  if(value.action==='finish'){
    const soilRow=rows.find(x=>x.receipt_json&&JSON.parse(x.receipt_json).purpose==='soil'),soilReceipt=soilRow?JSON.parse(soilRow.receipt_json):null;
    const last=rows.filter(x=>x!==soilRow).at(-1),lastReceipt=last?.receipt_json?JSON.parse(last.receipt_json):null,events=await toolRows(db,claim);
    if(events.some(x=>x.status==='claimed')||rows.some(x=>x.status==='claimed'||x.status==='completed'&&x.device_dispatch_done!==1))return failure('tool_settlement_unconfirmed');
    const completed=value.completed===true&&last?.status==='completed'&&lastReceipt?.finish_reason==='stop'&&last.device_dispatch_done===1&&totals(rows.filter(x=>x!==soilRow))!==null&&!events.some(x=>x.status==='claimed');
    const reason=completed?'ended':typeof value.reason==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(value.reason)?value.reason:'plan_incomplete';
    const proposed=events.map(x=>x.receipt_json?JSON.parse(x.receipt_json).proposed_extra_at:null).find(x=>integer(x,1));
    const result={reason,...(claim.diagnostics.context?{context:claim.diagnostics.context}:{}),...(soilReceipt?{soil:{status:soilReceipt.soil_status||'failed',reason:soilReceipt.soil_reason||null}}:{}),phase_at:claim.diagnostics.phase_at??null,heartbeat_at:claim.diagnostics.heartbeat_at??null,last_activity_at:claim.updatedAt,limits:{token_budget:actual.execution.tokenBudget,tool_budget:actual.execution.toolBudget,request_limit:grant.device_request_limit},phase:typeof value.phase==='string'&&['device_received','request_prepare','request_reserved','provider_wait','step_delivery','finish'].includes(value.phase)?value.phase:'finish',total_tokens:used,reported_cost:null,confirmed_tokens:rows.reduce((n,r)=>n+(r.status==='completed'?(JSON.parse(r.receipt_json||'{}').usage?.total_tokens??0):0),0),requests_reserved:rows.length,tool_calls:events.length,activities:events.map(x=>({kind:x.tool_name,ok:x.status==='completed'})),accounting:'device plan reported usage; separate media costs not included; soft budget',...(proposed?{proposed_extra_at:proposed}:{})};
    const settled=await finishDreamActivity(db,claim,completed?'completed':'failed',result,now);
    return {ok:settled.finished,status:completed?'completed':'failed',extraScheduled:settled.extraScheduled};
  }
  return failure('invalid_action');
}
