import {getWritableHistoryRehearsal} from './chat-history-writable.js';
import {ensureChatSchema} from './chat-store.js';
import {DREAM_CONTEXT_FLAGS,DREAM_TOOL_FLAGS} from './dream-tide-policy.js';
import {dreamTideCandidate,localClock,dreamScheduleView} from './dream-tide-schedule.js';

// Internal D1 ledger. Only authenticated owner configuration may change authorization.
// Only an authenticated owner action may call armDreamTide/disarmDreamTide.
// Never archive authorization or active claims. Import must not call arm.
const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const changed=r=>r?.meta?.changes===1;
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const time=v=>Number.isSafeInteger(v)&&v>=0;
const clock=v=>typeof v==='string'&&/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v);
const terminal=new Set(['completed','failed','cancelled','interrupted']);
const schema=ensureChatSchema;
export function normalizeDreamConfig(config){
  if(!config||!clock(config.dailyTime)||typeof config.timeZone!=='string'||!config.timeZone)throw new TypeError('invalid dream tide configuration');
  new Intl.DateTimeFormat('en',{timeZone:config.timeZone}).format(0);
  let quietHours=null;
  if(config.quietHours){
    if(!clock(config.quietHours.start)||!clock(config.quietHours.end))throw new TypeError('invalid quiet hours');
    quietHours={start:config.quietHours.start,end:config.quietHours.end};
  }
  // Execution is separately opt-in. A scheduling-only configuration cannot
  // reach a provider. Explicit, visible budgets are required, never defaults.
  let execution=null;
  if(config.execution!=null){
    const e=config.execution, int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
    if(!int(e.tokenBudget,1,2147483646)||!int(e.outputLimit,1,2147483646)||!int(e.toolBudget,0,2147483646)||!int(e.readTurns,1,2147483646)
      ||!int(e.voiceLimit??1,0,2147483646)||!int(e.imageLimit??1,0,2147483646)||!int(e.extraPerDay??0,0,2147483646)||typeof e.invitation!=='string'||e.invitation.length>16000||!e.invitation.trim())throw new TypeError('invalid dream tide execution settings');
    execution={tokenBudget:e.tokenBudget,outputLimit:e.outputLimit,toolBudget:e.toolBudget,readTurns:e.readTurns,
      extraPerDay:e.extraPerDay??0,voiceLimit:e.voiceLimit??1,imageLimit:e.imageLimit??1,invitation:e.invitation,includeTime:e.includeTime===true,includePrevious:e.includePrevious===true,
      includeReplies:e.includeReplies===true,readHistory:e.readHistory===true,writeNote:e.writeNote===true,
      ...Object.fromEntries([...DREAM_CONTEXT_FLAGS,...DREAM_TOOL_FLAGS].map(key=>[key,e[key]===true]))};
  }
  const scheduleEpoch=config.scheduleEpoch;
  if(scheduleEpoch!=null&&(typeof scheduleEpoch!=='string'||! /^[a-f0-9-]{36}$/.test(scheduleEpoch)))throw new TypeError('invalid schedule identity');
  return {enabled:true,timeZone:config.timeZone,dailyTime:config.dailyTime,quietHours,allowExtra:config.allowExtra===true,execution,...(scheduleEpoch?{scheduleEpoch}:{})};
}
// The owner changes the scheduling identity only when the clock or zone changes.
// Revision changes alone (including authorization and budget edits) must not
// cause a second billable activity. Legacy schedules keep their existing slot.
function scheduleConfig(config,previous){
  const {scheduleEpoch:ignored,...cfg}=normalizeDreamConfig(config);
  const epoch=previous&&(previous.dailyTime!==cfg.dailyTime||previous.timeZone!==cfg.timeZone)?crypto.randomUUID():previous?.scheduleEpoch;
  return epoch?{...cfg,scheduleEpoch:epoch}:cfg;
}
async function retainedExtra(db,prior,cfg,modelId,enable,now,cid){
  if(!prior?.extra_id||!time(prior.extra_at))return {id:null,at:null,reason:null};
  const no=reason=>({id:null,at:null,reason});
  if(!enable||prior.enabled!==1)return no('authorization_changed');
  if(prior.model_id!==modelId)return no('model_changed');
  if(!cfg.allowExtra||cfg.execution?.extraPerDay===0)return no('extra_disabled');
  if(prior.extra_at<=now||prior.extra_at<prior.armed_at)return no('appointment_elapsed');
  const local=localClock(prior.extra_at,cfg.timeZone);
  if(cfg.quietHours){
    const m=v=>{const [h,n]=v.split(':').map(Number);return h*60+n;};
    const a=m(cfg.quietHours.start),z=m(cfg.quietHours.end);
    if(a===z||(a<z?local.minute>=a&&local.minute<z:local.minute>=a||local.minute<z))return no('quiet_hours');
  }
  if(await stmt(db,"SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND slot_key=?",cid,'extra:'+prior.extra_id).first())return no('appointment_used');
  if(cfg.execution){
    const count=await stmt(db,"SELECT COUNT(*) AS n FROM dream_tide_runs WHERE conversation_id=? AND kind='extra' AND local_day=?",cid,local.day).first();
    if(count.n>=cfg.execution.extraPerDay)return no('extra_limit');
  }
  return {id:prior.extra_id,at:prior.extra_at,reason:null};
}
function editedArmTime(prior,cfg,modelId,now){
  const old=prior?JSON.parse(prior.config_json):null;
  return prior?.enabled===1&&prior.model_id===modelId&&old?.dailyTime===cfg.dailyTime&&old?.timeZone===cfg.timeZone?prior.armed_at:now;
}
const liveWindow="SELECT 1 FROM conversations WHERE id=? AND user_id='owner' AND room_type='main' AND source='coast' AND conversation_kind='chat' AND deleted_at IS NULL";
export async function armDreamTide(db,cid,config,modelId,now=Date.now()){
  if(!id(cid)||!time(now)||typeof modelId!=='string'||!modelId.trim()||modelId.length>180)throw new TypeError('invalid arm identity');
  const revision=crypto.randomUUID();
  await schema(db);
  const prior=await stmt(db,"SELECT * FROM dream_tide_arms WHERE conversation_id=?",cid).first();
  const cfg=scheduleConfig(config,prior?JSON.parse(prior.config_json):null);
  const extra=await retainedExtra(db,prior,cfg,modelId,true,now,cid);
  const armedAt=editedArmTime(prior,cfg,modelId,now);
  // Reconfiguration must wait until the existing claim settles.
  const result=await stmt(db,`INSERT INTO dream_tide_arms(conversation_id,revision,enabled,config_json,armed_at,model_id)
    SELECT ?,?,1,?,?,? WHERE EXISTS(${liveWindow}) AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')
    ON CONFLICT(conversation_id) DO UPDATE SET revision=excluded.revision,enabled=1,config_json=excluded.config_json,
    armed_at=excluded.armed_at,model_id=excluded.model_id,extra_id=?,extra_at=?,device_digest=NULL,device_request_limit=NULL,device_grant_revision=NULL
    WHERE dream_tide_arms.revision IS ? AND dream_tide_arms.extra_id IS ? AND dream_tide_arms.extra_at IS ?`,
    cid,revision,JSON.stringify(cfg),armedAt,modelId,cid,cid,extra.id,extra.at,prior?.revision??null,prior?.extra_id??null,prior?.extra_at??null).run();
  return changed(result)?revision:null;
}
// Owner-facing configuration uses a compare-and-swap revision. Saving a
// draft is deliberately different from granting execution permission.
export async function readDreamSettings(db,cid){
  if(!id(cid))throw new TypeError('invalid window');
  await schema(db);
  if(!await stmt(db,liveWindow,cid).first())return null;
  const row=await stmt(db,"SELECT revision,enabled,config_json,model_id,armed_at,extra_at,device_digest,device_grant_revision FROM dream_tide_arms WHERE conversation_id=?",cid).first();
  if(!row)return {revision:null,enabled:false,config:null,modelId:null,armedAt:null,extraAt:null};
  const running=!!await stmt(db,"SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running'",cid).first();
  return {revision:row.revision,enabled:row.enabled===1,config:JSON.parse(row.config_json),modelId:row.model_id,
    armedAt:row.enabled===1?row.armed_at:null,extraAt:row.enabled===1?row.extra_at:null,running,authorizationRevision:row.enabled===1&&row.device_digest?(row.device_grant_revision??row.revision):null};
}
export async function configureDreamTide(db,cid,config,modelId,{expectedRevision=null,enable=false,now=Date.now(),deviceGrant=null,preserveDeviceGrant=false}={}){
  if(!id(cid)||!time(now)||typeof modelId!=='string'||!modelId.trim()||modelId.length>180||
    (expectedRevision!==null&&!id(expectedRevision)))throw new TypeError('invalid dream configuration identity');
  const revision=crypto.randomUUID();
  await schema(db);
  const prior=await stmt(db,"SELECT * FROM dream_tide_arms WHERE conversation_id=? AND revision IS ?",cid,expectedRevision).first();
  const cfg=scheduleConfig(config,prior?JSON.parse(prior.config_json):null);
  if(deviceGrant!==null&&(!enable||!modelId.startsWith('chatgpt-plan:')||!/^[a-f0-9]{64}$/.test(deviceGrant.digest)||!Number.isSafeInteger(deviceGrant.requestLimit)||deviceGrant.requestLimit<1||deviceGrant.requestLimit>2147483646))throw new TypeError('invalid device grant');
  if(enable&&!cfg.execution)throw new TypeError('explicit execution consent required');
  let grantRevision=deviceGrant?revision:null;
  if(preserveDeviceGrant){
    const old=prior?normalizeDreamConfig(JSON.parse(prior.config_json)):null;
    if(!prior?.device_digest||prior.enabled!==1||!enable||prior.model_id!==modelId||deviceGrant||!old||JSON.stringify(old.execution)!==JSON.stringify(cfg.execution)||old.allowExtra!==cfg.allowExtra)return null;
    deviceGrant={digest:prior.device_digest,requestLimit:prior.device_request_limit};
    grantRevision=prior.device_grant_revision??prior.revision;
  }
  const extra=await retainedExtra(db,prior,cfg,modelId,enable,now,cid);
  const armedAt=editedArmTime(prior,cfg,modelId,now);
  const noRun="NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')";
  const result=expectedRevision===null
    ?await stmt(db,`INSERT OR IGNORE INTO dream_tide_arms(conversation_id,revision,enabled,config_json,armed_at,model_id,device_digest,device_request_limit,device_grant_revision)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(${liveWindow}) AND ${noRun}`,
      cid,revision,enable?1:0,JSON.stringify(cfg),armedAt,modelId,deviceGrant?.digest??null,deviceGrant?.requestLimit??null,grantRevision,cid,cid).run()
    :await stmt(db,`UPDATE dream_tide_arms SET revision=?,enabled=?,config_json=?,armed_at=?,model_id=?,extra_id=?,extra_at=?,device_digest=?,device_request_limit=?,device_grant_revision=?
      WHERE conversation_id=? AND revision=? AND extra_id IS ? AND extra_at IS ? AND EXISTS(${liveWindow}) AND ${noRun}`,
      revision,enable?1:0,JSON.stringify(cfg),armedAt,modelId,extra.id,extra.at,deviceGrant?.digest??null,deviceGrant?.requestLimit??null,grantRevision,cid,expectedRevision,prior?.extra_id??null,prior?.extra_at??null,cid,cid).run();
  if(!changed(result))return null;
  const settings=await readDreamSettings(db,cid);
  return extra.reason?{...settings,extraCancellationReason:extra.reason}:settings;
}
export async function disarmDreamTide(db,cid,revision){
  if(!id(cid)||!id(revision))throw new TypeError('invalid arm identity');
  await schema(db);
  // Do not release a running claim here: an uncertain provider request may
  // still be in flight. The executor must observe revocation and settle.
  return changed(await stmt(db,"UPDATE dream_tide_arms SET revision=?,enabled=0,extra_id=NULL,extra_at=NULL,device_digest=NULL,device_request_limit=NULL,device_grant_revision=NULL WHERE conversation_id=? AND revision=? AND enabled=1",crypto.randomUUID(),cid,revision).run());
}
async function expireExtra(db,arm,now){
  if(!arm?.extra_id||!time(arm.extra_at)||arm.extra_at>=now)return false;
  const zone=JSON.parse(arm.config_json).timeZone;
  if(localClock(arm.extra_at,zone).day>=localClock(now,zone).day)return false;
  return changed(await stmt(db,`UPDATE dream_tide_arms SET extra_id=NULL,extra_at=NULL WHERE conversation_id=? AND revision=? AND extra_id=? AND extra_at=?
    AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')`,
    arm.conversation_id,arm.revision,arm.extra_id,arm.extra_at,arm.conversation_id).run());
}
export async function setDreamTideExtra(db,cid,revision,extraId,at,now=Date.now()){
  if(!id(cid)||!id(revision)||!id(extraId)||!time(at)||!time(now)||at<=now)return false;
  await schema(db);
  const row=await stmt(db,"SELECT * FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1",cid,revision).first();
  if(!row||!JSON.parse(row.config_json).allowExtra)return false;
  await expireExtra(db,row,now);
  // First version has one pending extra appointment. It is never silently replaced.
  return changed(await stmt(db,`UPDATE dream_tide_arms SET extra_id=?,extra_at=? WHERE conversation_id=? AND revision=? AND enabled=1
    AND extra_id IS NULL AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND slot_key=?)`,
    extraId,at,cid,revision,cid,'extra:'+extraId).run());
}
export async function claimDreamTide(db,cid,{now=Date.now(),currentModelId,busy=true,expectedRevision=null,segmentedDeliveryRehearsal=false}={}){
  if(!id(cid)||!time(now)||busy!==false)return null;
  await schema(db);
  let arm=await stmt(db,"SELECT * FROM dream_tide_arms WHERE conversation_id=? AND enabled=1",cid).first();
  if(await expireExtra(db,arm,now))arm=await stmt(db,"SELECT * FROM dream_tide_arms WHERE conversation_id=? AND enabled=1",cid).first();
  if(!arm||currentModelId!==arm.model_id||(expectedRevision!==null&&arm.revision!==expectedRevision))return null;
  const selected=await getWritableHistoryRehearsal(db,cid);
  // Only the explicit isolated delivery harness may claim a segmented wake.
  // The actual scheduler/device execution remains blocked until its other
  // reads and tools have been migrated.
  if(selected&&!segmentedDeliveryRehearsal)return null;
  if(selected&&(currentModelId.startsWith('chatgpt-plan:')||!segmentedDeliveryRehearsal))return null;
  // Guard the selection again in the same admission transaction; a legacy
  // claim that races cutover must never acquire the new authority.
  const hasSelectionTable=!!await stmt(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first();
  const authoritySql=selected?" AND EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal f JOIN coast_history_inc_heads h ON h.conversation_id=f.target_id AND h.revision=f.target_revision WHERE f.conversation_id=? AND f.token=? AND f.selection_epoch=? AND f.read_side='incremental_write' AND f.target_revision=?)":hasSelectionTable?" AND NOT EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=?)":"";
  const authorityArgs=selected?[cid,selected.token,selected.selection_epoch,selected.target_revision]:hasSelectionTable?[cid]:[];
  const config=JSON.parse(arm.config_json);
  const state={armed:true,armedAt:arm.armed_at,busy:false,
    extra:arm.extra_id?{id:arm.extra_id,at:arm.extra_at}:null};
  let candidate=dreamTideCandidate(config,state,now);
  if(candidate?.kind==='daily'&&await stmt(db,"SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND slot_key=?",cid,candidate.key).first()){
    state.lastDailyDay=candidate.day;
    candidate=dreamTideCandidate(config,state,now);
  }
  if(!candidate)return null;
  const extraLimit=config.execution?.extraPerDay??null;
  if(candidate.kind==='extra'&&extraLimit!==null){
    const count=await stmt(db,"SELECT COUNT(*) AS n FROM dream_tide_runs WHERE conversation_id=? AND local_day=? AND kind='extra'",cid,candidate.day).first();
    if(count.n>=extraLimit)return null;
  }
  const claimId=crypto.randomUUID();
  const initial=config.execution?JSON.stringify({phase:'claimed',phase_at:now,limits:{token_budget:config.execution.tokenBudget,tool_budget:config.execution.toolBudget,request_limit:arm.device_request_limit??null}}):null;
  // Unique slot and partial unique active index enforce atomic claim.
  // Other admission statements check this ledger in the same D1 write.
  const admission=stmt(db,`INSERT OR IGNORE INTO dream_tide_runs(conversation_id,slot_key,local_day,kind,arm_revision,claim_id,model_id,status,started_at,updated_at,result_json)
    SELECT ?,?,?,?,?,?,?,'running',?,?,? WHERE EXISTS(${liveWindow})
    AND EXISTS(SELECT 1 FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1 AND model_id=? AND extra_id IS ? AND extra_at IS ?)
    AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')
    AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)${authoritySql}`,
    cid,candidate.key,candidate.day,candidate.kind,arm.revision,claimId,arm.model_id,now,now,initial,cid,cid,arm.revision,arm.model_id,arm.extra_id,arm.extra_at,cid,cid,...authorityArgs);
  const [r]=await db.batch([admission,stmt(db,`INSERT OR IGNORE INTO dream_tide_arrivals(conversation_id,turn_id,message_id,kind) SELECT conversation_id,claim_id,'start:'||claim_id,'start' FROM dream_tide_runs WHERE claim_id=? AND status='running' AND model_id NOT LIKE 'chatgpt-plan:%'`,claimId)]);
  if(!changed(r))return null;
  return {conversationId:cid,claimId,revision:arm.revision,modelId:arm.model_id,...candidate};
}
export async function dreamTideClaimAuthorized(db,claim){
  await schema(db);
  return !!await stmt(db,`SELECT 1 FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id
    WHERE r.claim_id=? AND r.conversation_id=? AND r.arm_revision=? AND r.status='running' AND a.enabled=1 AND a.revision=r.arm_revision
    AND EXISTS(${liveWindow})`,claim.claimId,claim.conversationId,claim.revision,claim.conversationId).first();
}
export async function heartbeatDreamTide(db,claim,now=Date.now()){
  if(!time(now))return false;
  await schema(db);
  return changed(await stmt(db,`UPDATE dream_tide_runs SET result_json=json_set(COALESCE(result_json,'{}'),'$.heartbeat_at',MAX(COALESCE(json_extract(result_json,'$.heartbeat_at'),0),?)),updated_at=MAX(updated_at,?) WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running'
    AND EXISTS(SELECT 1 FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1)
    AND EXISTS(${liveWindow})`,now,now,claim.claimId,claim.conversationId,claim.revision,claim.conversationId,claim.revision,claim.conversationId).run());
}
// Persist only allowlisted operational metadata, never model or tool payloads.
export async function recordDreamPhase(db,claim,phase,now=Date.now()){
  if(!['context','tools_prepare','claim_response_ready','device_received','request_reserved','tool_dispatch','step_recorded'].includes(phase)||!time(now))throw new TypeError('invalid phase');
  await schema(db);
  return changed(await stmt(db,`UPDATE dream_tide_runs SET result_json=json_set(COALESCE(result_json,'{}'),'$.phase',?,'$.phase_at',?),updated_at=MAX(updated_at,?) WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running'
    AND EXISTS(SELECT 1 FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1)`,phase,now,now,claim.claimId,claim.conversationId,claim.revision,claim.conversationId,claim.revision).run());
}
export async function settleDreamTide(db,claim,status,now=Date.now()){
  if(!terminal.has(status)||!time(now))throw new TypeError('invalid settlement');
  await schema(db);
  const result=await db.batch([
    stmt(db,`INSERT OR IGNORE INTO dream_tide_arrivals(conversation_id,turn_id,message_id,kind) SELECT conversation_id,claim_id,'failure:'||claim_id,'failure' FROM dream_tide_runs WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running' AND model_id NOT LIKE 'chatgpt-plan:%' AND ?!='completed'`,claim.claimId,claim.conversationId,claim.revision,status),
    stmt(db,"UPDATE dream_tide_runs SET status=?,updated_at=MAX(updated_at,?) WHERE claim_id=? AND conversation_id=? AND arm_revision=? AND status='running'",status,now,claim.claimId,claim.conversationId,claim.revision),
    stmt(db,`UPDATE dream_tide_arms SET extra_id=NULL,extra_at=NULL WHERE conversation_id=? AND revision=? AND EXISTS(
      SELECT 1 FROM dream_tide_runs WHERE claim_id=? AND kind='extra' AND status=? AND slot_key='extra:'||dream_tide_arms.extra_id)`,claim.conversationId,claim.revision,claim.claimId,status)
  ]);
  return changed(result[1]);
}
// No retry after ambiguous work. A late response cannot reclaim the same slot.
// Extra appointments already claimed before interruption are likewise consumed.
export async function recoverDreamTide(db,now=Date.now(),staleMs=30*60*1000,cid=null){
  if(!time(now)||!Number.isSafeInteger(staleMs)||staleMs<=0||(cid!==null&&!id(cid)))throw new TypeError('invalid recovery boundary');
  await schema(db);
  const r=await db.batch([
    stmt(db,`INSERT OR IGNORE INTO dream_tide_arrivals(conversation_id,turn_id,message_id,kind) SELECT conversation_id,claim_id,'failure:'||claim_id,'failure' FROM dream_tide_runs WHERE status='running' AND updated_at<? AND (? IS NULL OR conversation_id=?) AND model_id NOT LIKE 'chatgpt-plan:%'`,now-staleMs,cid,cid),
    stmt(db,`UPDATE dream_tide_runs SET status='interrupted',result_json=json_set(COALESCE(result_json,'{}'),'$.reason','heartbeat_expired','$.last_activity_at',updated_at,'$.recovered_at',?),updated_at=? WHERE status='running' AND updated_at<? AND (? IS NULL OR conversation_id=?)`,now,now,now-staleMs,cid,cid),
    stmt(db,`UPDATE dream_tide_arms SET extra_id=NULL,extra_at=NULL WHERE (? IS NULL OR conversation_id=?) AND EXISTS(
      SELECT 1 FROM dream_tide_runs r WHERE r.conversation_id=dream_tide_arms.conversation_id AND r.arm_revision=dream_tide_arms.revision
      AND r.status='interrupted' AND r.slot_key='extra:'||dream_tide_arms.extra_id)`,cid,cid)
  ]);
  return r[1].meta.changes;
}

export async function readDreamScheduleView(db,cid,settings,now=Date.now()){
  const config=settings.config;
  if(!settings.enabled||!config?.execution)return dreamScheduleView(config,{armed:false},now);
  const day=localClock(now,config.timeZone).day;
  const arm=await stmt(db,"SELECT extra_id,extra_at FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1",cid,settings.revision).first();
  if(!arm)return dreamScheduleView(config,{armed:false},now);
  const dailyKey='daily:'+day+(config.scheduleEpoch?':'+config.scheduleEpoch:'');
  const used=await stmt(db,"SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND slot_key=?",cid,dailyKey).first();
  const extraUsed=arm.extra_id?await stmt(db,"SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND slot_key=?",cid,'extra:'+arm.extra_id).first():null;
  const count=await stmt(db,"SELECT COUNT(*) AS n FROM dream_tide_runs WHERE conversation_id=? AND local_day=? AND kind='extra'",cid,day).first();
  return dreamScheduleView(config,{armed:true,armedAt:settings.armedAt,busy:settings.running,lastDailyDay:used?day:null,lastExtraId:extraUsed?arm.extra_id:null,extraCount:count.n,extra:arm.extra_id?{id:arm.extra_id,at:arm.extra_at}:null},now);
}
