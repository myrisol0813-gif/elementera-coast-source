import {ChatStoreError,ensureChatSchema} from './chat-store.js';
import {json,readJson,sameOrigin,methodNotAllowed} from './http.js';
import {readDreamSettings,configureDreamTide,disarmDreamTide,recoverDreamTide,normalizeDreamConfig,readDreamScheduleView} from './dream-tide-ledger.js';
import {readDreamNotes,readDreamActivity,replyDreamNote} from './dream-tide-records.js';
import {deviceDreamPlanSlug,deviceKeyDigest,deviceDreamAction} from './dream-tide-device.js';

const base='/api/chat/dream-tide';
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const invalid=()=>new ChatStoreError('dream_tide_invalid','自主唤醒设置或请求无效。',400);
const conflict=()=>new ChatStoreError('dream_tide_conflict','设置已改变，或活动尚未结束；请刷新。',409);
export const isDreamTidePath=path=>[base,base+'/notes',base+'/activity',base+'/reply',base+'/device',base+'/arrival',base+'/arrivals'].includes(path);
export async function routeDreamTide(request,env){
  const u=new URL(request.url),db=env.COAST_CHAT_DB;
  const path=u.pathname,method=request.method;
  if(!isDreamTidePath(path))return json({ok:false},404);
  const readable=![base+'/reply',base+'/device'].includes(path);
  if(method==='GET'&&readable){
    if(path===base+'/arrivals'){
      await ensureChatSchema(db);
      const noteId=u.searchParams.get('note_id');
      if(noteId!==null){
        if(!id(noteId))throw invalid();
        const note=await db.prepare("SELECT n.body FROM dream_tide_notes n JOIN dream_tide_arrivals a ON a.turn_id=n.claim_id AND a.conversation_id=n.conversation_id AND a.kind='note' JOIN conversations c ON c.id=n.conversation_id WHERE a.message_id=? AND c.user_id='owner' AND c.room_type='main' AND c.source='coast' AND c.conversation_kind='chat' AND c.deleted_at IS NULL").bind(noteId).first();
        return json({ok:true,body:note?.body??null});
      }
      const raw=u.searchParams.get('after');
      const head=Number((await db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM dream_tide_arrivals").first()).n);
      // A fresh subscription starts at the present watermark, not old mail.
      if(raw===null)return json({ok:true,cursor:head,items:[],hasMore:false});
      if(!/^\d{1,16}$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw invalid();
      const after=Number(raw);
      if(after>head)return json({ok:true,cursor:head,items:[],hasMore:false,reset:true});
      const result=await db.prepare("SELECT a.seq,a.conversation_id,a.turn_id,a.message_id,a.kind,c.id AS live FROM (SELECT seq,conversation_id,turn_id,message_id,kind FROM dream_tide_arrivals WHERE seq>? ORDER BY seq LIMIT 51) a LEFT JOIN conversations c ON c.id=a.conversation_id AND c.user_id='owner' AND c.room_type='main' AND c.source='coast' AND c.conversation_kind='chat' AND c.deleted_at IS NULL ORDER BY a.seq").bind(after).all();
      const page=result.results.slice(0,50);
      const items=page.filter(x=>x.live!=null).map(({live,...item})=>item);
      return json({ok:true,cursor:page.at(-1)?.seq??after,items,hasMore:result.results.length>50});
    }
    const cid=u.searchParams.get('conversation_id');
    if(!id(cid))throw invalid();
    if(path===base+'/arrival'){
      await ensureChatSchema(db);
      const row=await db.prepare("SELECT json_extract(t.value,'$.id') AS turn_id FROM conversation_states s JOIN conversations c ON c.id=s.conversation_id, json_each(s.state_json,'$.turns') t WHERE s.conversation_id=? AND c.user_id='owner' AND c.room_type='main' AND c.source='coast' AND c.conversation_kind='chat' AND c.deleted_at IS NULL AND json_extract(t.value,'$.turn_type')='dream_tide' ORDER BY CAST(t.key AS INTEGER) DESC LIMIT 1").bind(cid).first();
      return json({ok:true,turn_id:row?.turn_id??null});
    }
    await recoverDreamTide(db,Date.now(),30*60*1000,cid);
    const settings=await readDreamSettings(db,cid);
    if(!settings)throw new ChatStoreError('dream_window_unavailable','此窗口不支持自主唤醒。',404);
    if(path===base)return json({ok:true,settings,schedule:await readDreamScheduleView(db,cid,settings),executionAvailable:env.COAST_DREAM_TIDE_ENABLED==='true',schedulerConfigured:env.COAST_DREAM_TIDE_SCHEDULER==='true',planExecutionAvailable:env.COAST_DEVICE_DREAM_TIDE_ENABLED==='true'});
    const limit=Number(u.searchParams.get('limit')||20),offset=Number(u.searchParams.get('offset')||0);
    if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0)throw invalid();
    const mediaId=u.searchParams.get('media_id');
    if(mediaId!==null&&(!id(mediaId)||! /^(att|voice)_dream_/.test(mediaId)||path!==base+'/activity'))throw invalid();
    const rows=path===base+'/notes'?await readDreamNotes(db,cid,limit,offset):await readDreamActivity(db,cid,limit,offset,mediaId);
    return json({ok:true,items:rows,nextOffset:rows.length===limit?offset+rows.length:null});
  }
  if(method!=='POST'||![base,base+'/reply',base+'/device'].includes(path))return methodNotAllowed(path===base?'GET, POST':readable?'GET':'POST');
  if(!sameOrigin(request))throw new ChatStoreError('forbidden','Forbidden.',403);
  let value;
  try{value=await readJson(request,path===base+'/device'?2*1024*1024:64*1024);}catch{throw invalid();}
  if(!value||typeof value!=='object'||Array.isArray(value)||!id(value.conversation_id))throw invalid();
  const cid=value.conversation_id,settings=await readDreamSettings(db,cid);
  if(!settings)throw new ChatStoreError('dream_window_unavailable','此窗口不支持自主唤醒。',404);
  if(path===base+'/device'){
    if(request.headers.get('X-Coast-Client')!=='native-android')throw new ChatStoreError('forbidden','此执行接口仅供已授权设备。',403);
    return json(await deviceDreamAction(env,cid,value));
  }
  if(path===base+'/reply'){
    if(!id(value.claim_id)||!id(value.reply_id)||typeof value.body!=='string'||!value.body.trim()||value.body.length>16000)throw invalid();
    if(await replyDreamNote(db,cid,value.claim_id,value.reply_id,value.body))return json({ok:true});
    const same=await db.prepare("SELECT 1 FROM dream_tide_replies WHERE id=? AND conversation_id=? AND claim_id=? AND body=?").bind(value.reply_id,cid,value.claim_id,value.body).first();
    if(!same)throw new ChatStoreError('dream_reply_conflict','自主手记不存在或回复身份冲突。',409);
    return json({ok:true,duplicate:true});
  }
  if(!Object.hasOwn(value,'revision')||value.revision!==settings.revision)throw conflict();
  if(value.action==='disarm'){
    if(settings.enabled&&!await disarmDreamTide(db,cid,value.revision))throw conflict();
    return json({ok:true,settings:await readDreamSettings(db,cid)});
  }
  const plan=!!deviceDreamPlanSlug(value.modelId);
  if(!['save','arm'].includes(value.action)||typeof value.modelId!=='string'||(!plan&&!/^[-\w.]+\/[\w.:-]+$/.test(value.modelId)))throw invalid();
  const activeSave=value.action==='save'&&settings.enabled;
  if(activeSave){
    let next,old;
    try{next=normalizeDreamConfig(value.config);old=normalizeDreamConfig(settings.config);}catch{throw invalid();}
    // Saving cannot widen execution permissions or change the bound model.
    // Reauthorization is explicit, not a side effect of editing.
    if(value.modelId!==settings.modelId||JSON.stringify(next.execution)!==JSON.stringify(old.execution)||next.allowExtra!==old.allowExtra)
      throw new ChatStoreError('dream_reauthorization_required','已有唤醒授权；修改模型、预算或权限请使用保存并重新授权，原预约未改变。',409);
    const scheduleSame=next.dailyTime===old.dailyTime&&next.timeZone===old.timeZone&&JSON.stringify(next.quietHours)===JSON.stringify(old.quietHours);
    if(scheduleSame)return json({ok:true,settings});
    if(plan&&!settings.authorizationRevision)throw new ChatStoreError('dream_reauthorization_required','原套餐授权不存在，请在 Android 重新授权。',409);
  }
  const enable=value.action==='arm'||activeSave;
  const deviceAvailable=env.COAST_DEVICE_DREAM_TIDE_ENABLED==='true'&&request.headers.get('X-Coast-Client')==='native-android';
  if(value.action==='arm'&&(value.confirmExecution!==true||(plan?!deviceAvailable:env.COAST_DREAM_TIDE_ENABLED!=='true'||env.COAST_DREAM_TIDE_SCHEDULER!=='true')))
    throw new ChatStoreError('dream_tide_not_available','尚未开通实际调度，或没有明确执行授权；设置可以先保存。',409);
  let deviceGrant=null;
  if(value.action==='arm'&&plan){
    const digest=await deviceKeyDigest(value.deviceKey),requestLimit=value.planRequestLimit;
    if(!digest||value.confirmPlanSoftBudget!==true||!Number.isSafeInteger(requestLimit)||requestLimit<1||requestLimit>2147483646)throw invalid();
    deviceGrant={digest,requestLimit};
  }
  let saved;
  try{saved=await configureDreamTide(db,cid,value.config,value.modelId,{expectedRevision:value.revision,enable,deviceGrant,preserveDeviceGrant:activeSave&&plan});}
  catch(e){if(e instanceof TypeError||e instanceof RangeError)throw invalid();throw e;}
  if(!saved)throw conflict();
  return json({ok:true,settings:saved});
}
