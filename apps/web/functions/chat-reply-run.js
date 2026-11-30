import {getWritableHistoryRehearsal,selectedHeadGate,readSelectedProducerState,publishSelectedProducerTurn,selectedHistoryRevision} from './chat-history-writable.js';
import {digestBytes} from './coast-archive-v2-chunks.js';
import {prepareLegacyHistoryWrite} from './chat-history-write-boundary.js';
import {ensureChatSchema,normalizeState,readConversationState,readVersionedHistory,ChatStoreError} from './chat-store.js';

// Internal durable ledger. No public route or provider call in this module.
// An uncertain claimed request is never replayed, even after recovery.
const ID=/^[A-Za-z0-9_.:-]{1,160}$/;
const STALE_MS=30*60*1000;
const HEARTBEAT_MS=60*1000;
const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const changes=r=>r?.meta?.changes===1;
const fail=(type,message)=>{throw new ChatStoreError(type,message,409)};
function ids(...values){if(!values.every(v=>typeof v==='string'&&ID.test(v)))fail('reply_run_invalid','连续回复身份无效。');}
function branch(state,turnId,userId){
  const turn=state.turns.find(t=>t.id===turnId);
  if(!turn||turn.turn_type==='landing'||turn.user.variants[turn.user.active]?.id!==userId||turn.user.variants[turn.user.active]?.hidden)
    fail('reply_run_branch_changed','原用户消息或窗口分支已改变。');
  const key=String(turn.user.active);
  return {turn,key,list:turn.assistant.variantsByUserVariant[key]||[]};
}
async function source(db,cid){
  const row=await stmt(db,`SELECT s.state_json,c.room_type,c.source,c.conversation_kind
    FROM conversation_states s JOIN conversations c ON c.id=s.conversation_id
    WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL`,cid).first();
  if(!row||!['main','radio'].includes(row.room_type)||row.source!=='coast'||row.conversation_kind!=='chat')
    fail('reply_run_window_unavailable','此窗口不支持连续回复。');
  const selected=await getWritableHistoryRehearsal(db,cid);
  if(selected)return {selected,state:await readSelectedProducerState(db,selected),gate:selectedHeadGate(selected)};
  return {raw:row.state_json,state:normalizeState(JSON.parse(row.state_json)),gate:{sql:'EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)',args:[cid,row.state_json]}};
}
async function rowFor(db,identity){
  ids(identity.conversationId,identity.turnId,identity.userVariantId,identity.sequenceId);
  const row=await stmt(db,`SELECT * FROM chat_reply_runs WHERE sequence_id=? AND conversation_id=? AND turn_id=? AND user_variant_id=?`,
    identity.sequenceId,identity.conversationId,identity.turnId,identity.userVariantId).first();
  return row||null;
}
const receipts=row=>JSON.parse(row.receipts_json);
function remaining(row){
  let tools=row.tool_budget,tokens=row.token_budget;
  for(const receipt of receipts(row)){
    if(!Number.isSafeInteger(receipt.tool_calls)||receipt.tool_calls<0||!Number.isSafeInteger(receipt.total_tokens)||receipt.total_tokens<0)return null;
    tools=Math.max(0,tools-receipt.tool_calls);tokens=Math.max(0,tokens-receipt.total_tokens);
  }
  return {tools,tokens};
}
export async function acquireReplyRun(db,identity,budget,{nativePlanModel=null}={}){
  await ensureChatSchema(db);
  ids(identity.conversationId,identity.turnId,identity.userVariantId,identity.sequenceId);
  const {raw,state,selected,gate}=await source(db,identity.conversationId);
  if(selected&&(nativePlanModel!==null||budget.toolBudget!==0))return false;
  if(!state.context_settings.reply_sequence_enabled)return false;
  const {list}=branch(state,identity.turnId,identity.userVariantId);
  const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
  if(!int(budget.maxMessages,1,20)||!int(budget.toolBudget,0,128)||!int(budget.tokenBudget,1,1000000))
    fail('reply_run_invalid_budget','连续回复预算无效。');
  const cfg=state.context_settings;
  // The caller already resolved the window override against its device
  // defaults. A stale window must never enlarge that submitted allowance.
  const max=Math.min(budget.maxMessages,cfg.reply_sequence_max_messages??budget.maxMessages,20-list.length);
  const tools=Math.min(budget.toolBudget,cfg.reply_sequence_tool_budget??budget.toolBudget);
  const tokens=Math.min(budget.tokenBudget,cfg.reply_sequence_token_budget??budget.tokenBudget);
  if(max<1||list.some(v=>v.reply_sequence?.id===identity.sequenceId||['image_pending','image_tool_ready','sticker_tool_ready','image_saved','sticker_saved'].includes(v.finish_reason)))return false;
  return changes(await stmt(db,`INSERT OR IGNORE INTO chat_reply_runs(sequence_id,conversation_id,turn_id,user_variant_id,status,max_messages,tool_budget,token_budget,updated_at,native_plan_model)
    SELECT ?,?,?,?,'running',?,?,?,?,? WHERE ${gate.sql} AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')
    AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)`,
    identity.sequenceId,identity.conversationId,identity.turnId,identity.userVariantId,max,tools,tokens,Date.now(),nativePlanModel,...gate.args,identity.conversationId,identity.conversationId,identity.conversationId).run());
}
export async function reserveReplyStep(db,identity,messageId,index){
  ids(messageId);
  const row=await rowFor(db,identity);
  if(!row||row.status!=='running'||row.pending_id||index!==receipts(row).length||index>=row.max_messages)return false;
  const prior=receipts(row);
  if(index>0&&prior.at(-1)?.continue_requested!==true)return false;
  const budget=remaining(row);if(!budget||budget.tokens<=0)return false;
  const {state,gate}=await source(db,identity.conversationId);
  if(!state.context_settings.reply_sequence_enabled)return false;
  const {list}=branch(state,identity.turnId,identity.userVariantId);
  if(list.length>=20||prior.some(r=>r.message_id===messageId)||state.turns.some(t=>Object.values(t.assistant.variantsByUserVariant).flat().some(v=>v.id===messageId)))return false;
  const group=list.filter(v=>v.reply_sequence?.id===identity.sequenceId);
  if(group.length!==index||group.some((v,i)=>v.id!==prior[i]?.message_id||v.reply_sequence.index!==i))return false;
  return changes(await stmt(db,`UPDATE chat_reply_runs SET pending_id=?,pending_state='reserved',native_plan_calls_json='[]',updated_at=? WHERE sequence_id=? AND status='running' AND pending_id IS NULL AND receipts_json=? AND ${gate.sql}`,
    messageId,Date.now(),identity.sequenceId,row.receipts_json,...gate.args).run());
}
export async function claimReplyStep(db,identity,messageId){
  ids(messageId);
  const row=await rowFor(db,identity);
  if(!row||row.status!=='running'||row.pending_id!==messageId||row.pending_state!=='reserved')return null;
  const budget=remaining(row);if(!budget||budget.tokens<=0)return null;
  const {state,gate}=await source(db,identity.conversationId);
  if(!state.context_settings.reply_sequence_enabled)return null;
  const {list}=branch(state,identity.turnId,identity.userVariantId);
  const index=receipts(row).length;
  if(list.length>=20)return null;
  const changed=await stmt(db,`UPDATE chat_reply_runs SET pending_state='claimed',updated_at=? WHERE sequence_id=? AND status='running' AND pending_id=? AND pending_state='reserved' AND ${gate.sql}`,
    Date.now(),identity.sequenceId,messageId,...gate.args).run();
  if(!changes(changed))return null;
  return {index,mayContinue:index+1<row.max_messages&&list.length+1<20,toolBudget:budget.tools,tokenBudget:budget.tokens,
    previous:list.filter(v=>v.reply_sequence?.id===identity.sequenceId).map(v=>({id:v.id,content:v.content,...(v.attachments?.length?{attachments:v.attachments}: {})}))};
}
// Refresh only the still-owned, claimed step. A stale recovery and this
// heartbeat race through the same updated_at/status predicates.
export async function refreshReplyClaim(db,identity,messageId,now=Date.now()){
  ids(identity.conversationId,identity.turnId,identity.userVariantId,identity.sequenceId,messageId);
  return changes(await stmt(db,`UPDATE chat_reply_runs SET updated_at=MAX(updated_at,?) WHERE sequence_id=? AND conversation_id=? AND turn_id=? AND user_variant_id=? AND status='running' AND pending_id=? AND pending_state='claimed'`,
    now,identity.sequenceId,identity.conversationId,identity.turnId,identity.userVariantId,messageId).run());
}
async function withClaimHeartbeat(db,identity,messageId,invoke){
  let pending=null;
  const timer=setInterval(()=>{
    if(pending)return;
    // A temporarily unavailable database must not cause a second provider
    // call. The final canonical commit still requires the actual claim.
    pending=refreshReplyClaim(db,identity,messageId).catch(()=>false).finally(()=>{pending=null;});
  },HEARTBEAT_MS);
  try{return await invoke();}
  finally{clearInterval(timer);if(pending)await pending;}
}
// Materialize a media reservation only for the currently claimed step.
// It is not a committed group member until commitReplyStep promotes it.
// Existing media transactions may attach verified originals to this exact ID.
export async function reserveReplyMedia(db,identity,messageId,modelId,{image=false,sticker=false}={}){
  ids(messageId);
  if(!image&&!sticker)return false;
  const row=await rowFor(db,identity);
  if(!row||row.status!=='running'||row.pending_id!==messageId||row.pending_state!=='claimed')return false;
  const {raw,state,selected}=await source(db,identity.conversationId);
  if(selected)return false;
  const {turn,key,list}=branch(state,identity.turnId,identity.userVariantId);
  if(!state.context_settings.reply_sequence_enabled||list.length>=20||state.turns.some(t=>[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()].some(v=>v.id===messageId)))return false;
  if(sticker&&!image&&!state.context_settings.sticker_send_enabled&&!state.context_settings.sticker_add_enabled)return false;
  const stamp=Date.now();
  const slot={id:messageId,content:'',created_at:new Date(stamp).toISOString(),model_id:modelId,generation_source:'chat',finish_reason:image?'image_tool_ready':'sticker_tool_ready'};
  turn.assistant.variantsByUserVariant[key]=[...list,slot];
  state.updated_at=new Date(stamp).toISOString();
  return changes(await prepareLegacyHistoryWrite(db,JSON.stringify(normalizeState(state)),stamp,identity.conversationId,raw,` AND EXISTS(SELECT 1 FROM chat_reply_runs WHERE sequence_id=? AND status='running' AND pending_id=? AND pending_state='claimed' AND receipts_json=?) AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL)`,[identity.sequenceId,messageId,row.receipts_json,identity.conversationId]).run());
}
export async function commitReplyStep(db,identity,messageId,variant,receipt){
  ids(messageId);
  const row=await rowFor(db,identity);
  if(!row||row.status!=='running'||row.pending_id!==messageId||row.pending_state!=='claimed')return null;
  const {raw,state,selected}=await source(db,identity.conversationId);
  const {turn,key,list}=branch(state,identity.turnId,identity.userVariantId);
  const prior=receipts(row),index=prior.length,budget=remaining(row);
  const slotIndex=list.findIndex(v=>v.id===messageId);
  const slot=slotIndex<0?null:list[slotIndex];
  if(slot&&(slotIndex!==list.length-1||slot.reply_sequence||!['image_tool_ready','sticker_tool_ready','image_saved','sticker_saved','image_failed'].includes(slot.finish_reason)))return null;
  const originals=(slot?.attachments||[]).filter(a=>a.image_generation?.message_id===messageId||a.sticker_delivery?.message_id===messageId);
  if((slot?list.length>20:list.length>=20)||!budget||typeof variant?.content!=='string'||(!variant.content.trim()&&!originals.length)||variant.id!==messageId)return null;
  const calls=receipt?.tool_calls,tokens=receipt?.total_tokens;
  if(row.native_plan_model){const executed=JSON.parse(row.native_plan_calls_json||'[]');if(executed.some(c=>!c.done)||calls!==executed.length||variant.model_id!==row.native_plan_model)return null;}
  const known=Number.isSafeInteger(calls)&&calls>=0&&calls<=budget.tools&&Number.isSafeInteger(tokens)&&tokens>=0;
  const record={message_id:messageId,tool_calls:known?calls:null,total_tokens:known?tokens:null,
    continue_requested:known&&tokens<budget.tokens&&receipt?.continue_requested===true&&variant.finish_reason==='stop'};
  const next={...variant,id:messageId,...(slot?{created_at:slot.created_at,attachments:originals}:{}),reply_sequence:{id:identity.sequenceId,index},archive_retained_desk_slip:true};
  turn.assistant.variantsByUserVariant[key]=slot?[...list.slice(0,slotIndex),next]:[...list,next];
  turn.assistant.activeByUserVariant[key]=slot?slotIndex:list.length;
  const stamp=Date.now();
  state.updated_at=new Date(stamp).toISOString();
  const normalized=normalizeState(state),newRaw=JSON.stringify(normalized),newReceipts=JSON.stringify([...prior,record]);
  if(selected){
    // This first producer path is text-only, no native plan or media effects.
    if(slot||row.native_plan_model||calls!==0||variant.attachments?.length||variant.voice_ids?.length||variant.desk_slip)return null;
    const normalizedTurn=normalized.turns.find(t=>t.id===identity.turnId);
    // Never silently drop metadata on other turns in a single-turn commit.
    if(state.turns.some(t=>t.id!==identity.turnId&&JSON.stringify(t)!==JSON.stringify(normalized.turns.find(n=>n.id===t.id))))return null;
    const admission="EXISTS(SELECT 1 FROM chat_reply_runs WHERE sequence_id=? AND conversation_id=? AND status='running' AND pending_id=? AND pending_state='claimed' AND receipts_json=? AND native_plan_calls_json=?)";
    const args=[identity.sequenceId,identity.conversationId,messageId,row.receipts_json,row.native_plan_calls_json];
    const operationId='reply-'+await digestBytes(new TextEncoder().encode(JSON.stringify([identity.sequenceId,messageId])));
    const publication=await publishSelectedProducerTurn(db,selected,{operationId,turn:normalizedTurn,admissionSql:admission,admissionArgs:args,
      effects:({gateSql,gateArgs})=>[{statement:stmt(db,"UPDATE chat_reply_runs SET pending_id=NULL,pending_state=NULL,receipts_json=?,updated_at=? WHERE sequence_id=? AND conversation_id=? AND status='running' AND pending_id=? AND pending_state='claimed' AND receipts_json=? AND native_plan_calls_json=? AND "+gateSql,newReceipts,stamp,...args,...gateArgs),expectedChanges:1}]});
    if(publication.replayed)return null;
    return {id:messageId,content:variant.content,receipt:record};
  }
  // Both writes run in one D1 transaction. The ledger advance requires the
  // exact new canonical history, while the history requires the claimed step.
  const result=await db.batch([
    prepareLegacyHistoryWrite(db,newRaw,stamp,identity.conversationId,raw,` AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL) AND EXISTS(SELECT 1 FROM chat_reply_runs WHERE sequence_id=? AND status='running' AND pending_id=? AND pending_state='claimed' AND receipts_json=? AND native_plan_calls_json=?)`,[identity.conversationId,identity.sequenceId,messageId,row.receipts_json,row.native_plan_calls_json]),
    stmt(db,`UPDATE chat_reply_runs SET pending_id=NULL,pending_state=NULL,receipts_json=?,updated_at=? WHERE sequence_id=? AND status='running' AND pending_id=? AND pending_state='claimed' AND receipts_json=? AND native_plan_calls_json=? AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)`,
      newReceipts,stamp,identity.sequenceId,messageId,row.receipts_json,row.native_plan_calls_json,identity.conversationId,newRaw),
    stmt(db,`UPDATE conversations SET updated_at=? WHERE id=? AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM chat_reply_runs WHERE sequence_id=? AND receipts_json=?)`,
      stamp,identity.conversationId,identity.sequenceId,newReceipts),
  ]);
  if(!changes(result[0])||!changes(result[1]))return null;
  return {id:messageId,content:variant.content,receipt:record};
}
export async function settleReplyRun(db,identity,status,{expectedUpdatedAt=null}={}){
  const row=await rowFor(db,identity);if(!row||row.status!=='running'||expectedUpdatedAt!==null&&row.updated_at!==expectedUpdatedAt)return false;
  if(!['completed','limit_reached','permission_or_budget','reservation_lost','failed','cancelled','interrupted'].includes(status))fail('reply_run_invalid_status','任务状态无效。');
  if(row.pending_id&&['completed','limit_reached'].includes(status))return false;
  // A failed media step must not discard originals or leave a ready slot
  // callable after settlement. Preserve an interrupted picture on its own
  // exact message ID; no continuation or organizer receipt is fabricated.
  if(row.pending_id){
    const {raw,state,selected}=await source(db,identity.conversationId);
    const {turn,key,list}=branch(state,identity.turnId,identity.userVariantId);
    const i=list.findIndex(v=>v.id===row.pending_id);
    const slot=list[i];
    if(selected&&slot&&!slot.reply_sequence)fail('history_authority_unavailable','分段媒体收尾尚未接入。');
    if(slot&&!slot.reply_sequence&&['image_tool_ready','sticker_tool_ready','image_pending','image_saved','sticker_saved','image_failed'].includes(slot.finish_reason)){
      const originals=(slot.attachments||[]).filter(a=>a.image_generation?.message_id===slot.id||a.sticker_delivery?.message_id===slot.id);
      if(originals.length||['image_pending','image_failed'].includes(slot.finish_reason)){
        slot.finish_reason=originals.length?(originals.some(a=>a.image_generation)?'image_saved_interrupted':'sticker_saved_interrupted'):'image_failed';
        slot.errorDetail=originals.length?'图片原件已保存，连续回复文字未确认完成。':'绘图未确认完成；不会自动重试，供应商可能已计费。';
        // Keep the original as a member of the interrupted group, but
        // deliberately leave the unconfirmed step out of the usage ledger.
        slot.reply_sequence={id:identity.sequenceId,index:receipts(row).length};
        turn.assistant.activeByUserVariant[key]=i;
      }else{
        list.splice(i,1);
        turn.assistant.activeByUserVariant[key]=Math.min(turn.assistant.activeByUserVariant[key]||0,Math.max(0,list.length-1));
      }
      const stamp=Date.now();state.updated_at=new Date(stamp).toISOString();
      const encoded=JSON.stringify(normalizeState(state));
      const result=await db.batch([
        prepareLegacyHistoryWrite(db,encoded,stamp,identity.conversationId,raw,` AND EXISTS(SELECT 1 FROM chat_reply_runs WHERE sequence_id=? AND status='running' AND pending_id=? AND pending_state IS ? AND receipts_json=? AND updated_at=?)`,[identity.sequenceId,row.pending_id,row.pending_state,row.receipts_json,row.updated_at]),
        stmt(db,`UPDATE chat_reply_runs SET status=?,updated_at=? WHERE sequence_id=? AND status='running' AND pending_id=? AND pending_state IS ? AND receipts_json=? AND updated_at=? AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)`,status,stamp,identity.sequenceId,row.pending_id,row.pending_state,row.receipts_json,row.updated_at,identity.conversationId,encoded)
      ]);
      return changes(result[0])&&changes(result[1]);
    }
  }
  return changes(await stmt(db,`UPDATE chat_reply_runs SET status=?,updated_at=? WHERE sequence_id=? AND status='running' AND receipts_json=? AND pending_id IS ? AND pending_state IS ? AND updated_at=?`,
    status,Date.now(),identity.sequenceId,row.receipts_json,row.pending_id,row.pending_state,row.updated_at).run());
}
export async function recoverStaleReplyRuns(db,now=Date.now(),conversationId=null){
  await ensureChatSchema(db);
  // Reuse the same atomic settlement as explicit cancellation, including
  // media promotion. No provider calls and no replay of uncertain requests.
  const rows=(await stmt(db,`SELECT r.* FROM chat_reply_runs r WHERE status='running' AND updated_at<? AND (? IS NULL OR conversation_id=?)`,now-STALE_MS,conversationId,conversationId).all()).results||[];
  let recovered=0;
  for(const row of rows){
    const identity={conversationId:row.conversation_id,turnId:row.turn_id,userVariantId:row.user_variant_id,sequenceId:row.sequence_id};
    try{
      if(await settleReplyRun(db,identity,'interrupted',{expectedUpdatedAt:row.updated_at}))recovered++;
    }catch(error){
      // A deleted/removed window must not prevent recovery of other windows.
      // If an active source changed, leave it for explicit inspection.
      const live=await stmt(db,'SELECT id FROM conversations WHERE id=? AND deleted_at IS NULL',row.conversation_id).first();
      if(live)throw error;
      if(changes(await stmt(db,`UPDATE chat_reply_runs SET status='interrupted',updated_at=? WHERE sequence_id=? AND status='running' AND updated_at=?`,now,row.sequence_id,row.updated_at).run()))recovered++;
    }
  }
  return recovered;
}

// Old clients cannot silently discard or split a committed group. Explicit
// revision-matched deletion may remove a whole group, not individual members.
export function protectReplyGroupHistory(old,next,{allowDelete=false}={}){
  for(const turn of old.turns){
    const incoming=next.turns.find(t=>t.id===turn.id);
    for(const [key,list] of Object.entries(turn.assistant.variantsByUserVariant)){
      const uid=turn.user.variants[Number(key)]?.id;
      const nextKey=incoming?.user.variants.findIndex(v=>v.id===uid)??-1;
      const variants=nextKey<0?[]:incoming.assistant.variantsByUserVariant[String(nextKey)]||[];
      const groups=new Map();
      for(const v of list)if(v.reply_sequence){const id=v.reply_sequence.id;groups.set(id,[...(groups.get(id)||[]),v]);}
      for(const group of groups.values()){
        const matches=group.map(v=>variants.find(x=>x.id===v.id));
        if(matches.every(v=>!v)&&allowDelete)continue;
        if(matches.some((v,i)=>!v||v.reply_sequence?.id!==group[i].reply_sequence.id||v.reply_sequence.index!==group[i].reply_sequence.index||v.content!==group[i].content||v.finish_reason!==group[i].finish_reason))return 'reply_group_history_changed';
      }
    }
  }
  return null;
}

// Canonical context before the target. The active old alternative of the
// target turn is deliberately excluded; regeneration is a new group.
export function canonicalReplyContext(state,identity,recentTurns=8){
  branch(state,identity.turnId,identity.userVariantId);
  const rounds=[];
  for(const turn of state.turns){
    const key=String(turn.user.active),user=turn.user.variants[turn.user.active];
    const messages=[];
    if(user&&!user.hidden&&(user.content.trim()||user.attachments?.length)){
      const body=user.content||'请查看本轮附件。';
      messages.push({role:'user',content:user.message_source==='official_mcp'?'[来源：官端 ChatGPT / official_mcp]\n'+body:body});
    }
    if(turn.id!==identity.turnId){
      const list=turn.assistant.variantsByUserVariant[key]||[],active=list[turn.assistant.activeByUserVariant[key]];
      const group=active?.reply_sequence?list.filter(v=>v.reply_sequence?.id===active.reply_sequence.id).sort((a,b)=>a.reply_sequence.index-b.reply_sequence.index):active?[active]:[];
      if(group.some((v,i)=>v.reply_sequence&&v.reply_sequence.index!==i))fail('reply_group_history_changed','连续回复组不完整。');
      for(const v of group)if(v.content.trim())messages.push({role:'assistant',content:v.content});
    }
    rounds.push(messages);
    if(turn.id===identity.turnId)break;
  }
  const count=Number.isSafeInteger(recentTurns)&&recentTurns>0?recentTurns:8;
  const messages=rounds.slice(-count).flat();
  while(messages[0]?.role==='assistant')messages.shift();
  if(messages.at(-1)?.role!=='user')fail('reply_run_branch_changed','原用户消息不可读取。');
  return messages;
}
export async function isReplyRunActive(db,cid){
  await ensureChatSchema(db);
  return Boolean(await stmt(db,"SELECT sequence_id FROM chat_reply_runs WHERE conversation_id=? AND status='running'",cid).first());
}

/** A real run owns its entire lifecycle. Each invocation is separate and
 * receives the canonical prior messages from its claimed reservation.
 * No caller-provided assistant content, usage or continuation receipt.
 * Event delivery is not the commit boundary; disconnect never replays. */
export async function executeDurableReplyRun(db,identity,budget,{invoke,emit=()=>{},signal,newMessageId=()=>crypto.randomUUID()}={}){
  if(signal?.aborted)return {status:'cancelled',saved:0};
  if(!await acquireReplyRun(db,identity,budget))fail('reply_run_not_acquired','窗口未启用、额度不足或另一个回复组正在运行。');
  let saved=0,status='completed',failure=null;
  try{
    const row=await rowFor(db,identity);
    emit('reply_group_start',{sequence_id:identity.sequenceId,max_messages:row.max_messages});
    for(let index=0;index<row.max_messages;index++){
      if(signal?.aborted){status='cancelled';break;}
      const messageId=newMessageId();
      if(!await reserveReplyStep(db,identity,messageId,index)){status='permission_or_budget';break;}
      if(signal?.aborted){status='cancelled';break;}
      const claim=await claimReplyStep(db,identity,messageId);
      if(!claim){status='reservation_lost';break;}
      if(signal?.aborted){status='cancelled';break;}
      emit('reply_begin',{message_id:messageId,index});
      const selection=await getWritableHistoryRehearsal(db,identity.conversationId);
      const state=selection?await readSelectedProducerState(db,selection):await readConversationState(db,identity.conversationId);
      const result=await withClaimHeartbeat(db,identity,messageId,()=>invoke({identity,messageId,...claim,state,signal},chunk=>emit('reply_delta',{message_id:messageId,content:chunk})));
      const committed=await commitReplyStep(db,identity,messageId,result.variant,result.receipt);
      if(!committed)fail('reply_commit_unconfirmed','回复未确认写入；不会重放。');
      saved++;
      const committedSelection=await getWritableHistoryRehearsal(db,identity.conversationId);
      emit('reply_committed',{message_id:messageId,index,history:committedSelection?{read_only:true,complete:false,history_revision:await selectedHistoryRevision(committedSelection)}:await readVersionedHistory(db,identity.conversationId)});
      if(signal?.aborted){status='cancelled';break;}
      if(!committed.receipt.continue_requested)break;
      if(!claim.mayContinue){status='limit_reached';break;}
    }
  }catch(error){status=signal?.aborted?'cancelled':'failed';failure=error;}
  if(!await settleReplyRun(db,identity,status))fail('reply_settle_unconfirmed','整组状态未确认，请刷新窗口；不会重试。');
  return {status,saved,...(failure?{error_type:String(failure.type||'reply_failed'),message:String(failure.message||'连续回复中断。').slice(0,1200)}:{})};
}


// One automatic organizer claim per settled group. A lost receipt is not
// retried automatically, just as a lost provider response is not replayed.
export async function claimReplyRunSoil(db,conversationId,sequenceId,tailId,{nativePlanRevision=null,nativePlanModel=null}={}){
  await ensureChatSchema(db);ids(conversationId,sequenceId,tailId);
  const row=await stmt(db,'SELECT * FROM chat_reply_runs WHERE conversation_id=? AND sequence_id=?',conversationId,sequenceId).first();
  if(!row||row.status==='running'||row.soil_state||receipts(row).at(-1)?.message_id!==tailId||(row.native_plan_model||null)!==nativePlanModel)return false;
  const {raw,state,selected}=await source(db,conversationId);
  if(selected)return false;
  const {turn,key,list}=branch(state,row.turn_id,row.user_variant_id);
  const group=list.filter(v=>v.reply_sequence?.id===sequenceId);
  const records=receipts(row);
  if(group.length!==records.length||group.some((v,i)=>v.id!==records[i].message_id||v.reply_sequence.index!==i)
    ||list[turn.assistant.activeByUserVariant[key]]?.id!==tailId)return false;
  return changes(await stmt(db,`UPDATE chat_reply_runs SET soil_state='claimed',soil_updated_at=?,native_plan_soil_revision=? WHERE sequence_id=? AND status!='running' AND soil_state IS NULL AND receipts_json=? AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?) AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')`,
    Date.now(),nativePlanRevision,sequenceId,row.receipts_json,conversationId,raw,conversationId).run());
}
export async function finishReplyRunSoil(db,conversationId,sequenceId,status){
  if(!['done','skipped','failed'].includes(status))fail('reply_soil_status_invalid','整理状态无效。');
  return changes(await stmt(db,"UPDATE chat_reply_runs SET soil_state=?,soil_updated_at=? WHERE conversation_id=? AND sequence_id=? AND soil_state IN ('claimed','committing')",status,Date.now(),conversationId,sequenceId).run());
}


// Native plan inference remains on the authenticated owner's device. The
// ledger binds that client-reported execution to one exact model/step;
// it cannot independently attest the upstream token receipt.
export async function nativePlanRun(db,identity,model){
  await ensureChatSchema(db);
  const row=await rowFor(db,identity);
  if(!row||row.native_plan_model!==model)fail('native_plan_group_missing','套餐回复组身份或模型不匹配。');
  return row;
}
export async function nativePlanClaim(db,identity,model,messageId){
  const row=await nativePlanRun(db,identity,model);
  if(row.status!=='running'||row.pending_state!=='claimed'||row.pending_id!==messageId)fail('native_plan_claim_lost','套餐回复预约已失效。');
  const {state}=await source(db,identity.conversationId);
  if(!state.context_settings.reply_sequence_enabled)fail('native_plan_claim_lost','窗口连续回复授权已撤销。');
  const {list}=branch(state,identity.turnId,identity.userVariantId);
  const budget=remaining(row);
  if(!budget||budget.tokens<=0)fail('native_plan_budget','套餐回复组预算已用尽。');
  return {row,state,index:receipts(row).length,toolBudget:budget.tools,tokenBudget:budget.tokens,
    previous:list.filter(v=>v.reply_sequence?.id===identity.sequenceId),calls:JSON.parse(row.native_plan_calls_json||'[]')};
}
export async function reserveNativePlanTool(db,identity,model,messageId,callId,name,index){
  ids(callId);
  const claim=await nativePlanClaim(db,identity,model,messageId),{row,calls}=claim;
  if(!Number.isSafeInteger(index)||index!==calls.length||index>=claim.toolBudget||calls.some(c=>c.id===callId||!c.done)||
      (['image_generate','voice_create'].includes(name)&&calls.some(c=>c.name===name)))return false;
  // Reserve before a write or paid tool. Lost responses are not replayed.
  return changes(await stmt(db,`UPDATE chat_reply_runs SET native_plan_calls_json=?,updated_at=?
    WHERE sequence_id=? AND status='running' AND pending_state='claimed' AND pending_id=? AND native_plan_model=? AND native_plan_calls_json=?`,
    JSON.stringify([...calls,{id:callId,name,done:false}]),Date.now(),identity.sequenceId,messageId,model,row.native_plan_calls_json).run());
}
export async function claimNativePlanSoilCommit(db,conversationId,sequenceId,model,tailId,revision){
  await ensureChatSchema(db);
  ids(conversationId,sequenceId,tailId);
  const row=await stmt(db,'SELECT * FROM chat_reply_runs WHERE conversation_id=? AND sequence_id=?',conversationId,sequenceId).first();
  if(!row||row.native_plan_model!==model||row.soil_state!=='claimed'||row.native_plan_soil_revision!==revision||
    receipts(row).at(-1)?.message_id!==tailId)return false;
  const {raw,state}=await source(db,conversationId);
  if(state.updated_at!==revision)return false;
  const {turn,key,list}=branch(state,row.turn_id,row.user_variant_id);
  if(list[turn.assistant.activeByUserVariant[key]]?.id!==tailId)return false;
  return changes(await stmt(db,`UPDATE chat_reply_runs SET soil_state='committing',soil_updated_at=?
    WHERE sequence_id=? AND soil_state='claimed' AND native_plan_soil_revision=? AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)
    AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')`,
    Date.now(),sequenceId,revision,conversationId,raw,conversationId).run());
}

export async function finishNativePlanTool(db,identity,model,messageId,callId){
  const {row,calls}=await nativePlanClaim(db,identity,model,messageId);
  if(calls.at(-1)?.id!==callId||calls.at(-1)?.done)return false;
  const next=calls.map(c=>c.id===callId?{...c,done:true}:c);
  return changes(await stmt(db,`UPDATE chat_reply_runs SET native_plan_calls_json=?,updated_at=?
    WHERE sequence_id=? AND native_plan_model=? AND status='running' AND pending_id=? AND pending_state='claimed' AND native_plan_calls_json=?`,
    JSON.stringify(next),Date.now(),identity.sequenceId,model,messageId,row.native_plan_calls_json).run());
}
