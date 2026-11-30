// Isolated server-owned single text reply. No public route or default provider.
import {getWritableHistoryRehearsal,selectedHeadGate,readSelectedProducerState,publishSelectedProducerTurn,selectedHistoryRevision} from './chat-history-writable.js';
import {acquireSingleChatRun,maintainSingleChatRun} from './chat-single-run.js';
import {canonicalReplyContext} from './chat-reply-run.js';
import {normalizeState,ChatStoreError} from './chat-store.js';
const fail=(type,message)=>{throw new ChatStoreError(type,message,409);};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
export async function executeSelectedSingleTextRehearsal(db,identity,{invoke,signal,recentTurns=8,now=Date.now()}={}){
  if(typeof invoke!=='function'||![identity.conversationId,identity.turnId,identity.userVariantId,identity.messageId].every(id))fail('single_reply_invalid','单条回复身份无效。');
  if(signal?.aborted)return {status:'cancelled'};
  const selected=await getWritableHistoryRehearsal(db,identity.conversationId);
  if(!selected)fail('history_authority_unavailable','隔离分段权威不存在。');
  const claim=await acquireSingleChatRun(db,identity.conversationId,now,{selected});
  if(!claim)fail('window_execution_busy','窗口已有任务或版本已变化。');
  const lease=maintainSingleChatRun(db,claim,signal);
  try{
    const state=await readSelectedProducerState(db,selected),turn=state.turns.at(-1);
    const user=turn?.user?.variants?.[turn.user.active],key=String(turn?.user?.active);
    const list=turn?.assistant?.variantsByUserVariant?.[key];
    if(turn?.id!==identity.turnId||turn.turn_type||user?.id!==identity.userVariantId||user.hidden||!user.content.trim()||user.attachments?.length||!Array.isArray(list)||list.length)fail('single_reply_branch_changed','仅支持最新普通纯文本待回复轮次。');
    if(state.turns.some(t=>[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()].some(v=>v.id===identity.messageId)))fail('single_reply_identity_conflict','消息身份已存在。');
    const gate=selectedHeadGate(selected),claimSql='EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=? AND claim_id=?)',claimArgs=[claim.conversationId,claim.claimId];
    if(!await db.prepare('SELECT 1 WHERE '+gate.sql+' AND '+claimSql).bind(...gate.args,...claimArgs).first())fail('single_reply_claim_lost','生成认领已失效。');
    if(lease.signal.aborted)return {status:'cancelled'};
    if(await db.prepare('SELECT 1 FROM coast_history_inc_message_ids WHERE conversation_id=? AND message_id=?').bind(selected.target_id,identity.messageId).first())fail('single_reply_identity_conflict','消息身份已经登记或退役。');
    const messages=canonicalReplyContext(state,identity,recentTurns);
    const result=await invoke({messages,signal:lease.signal,messageId:identity.messageId});
    if(lease.signal.aborted)return {status:'cancelled'};
    if(typeof result?.content!=='string'||!result.content.trim()||result.finish_reason!=='stop'||result.attachments?.length||result.voice_ids?.length||result.tool_calls?.length)fail('single_reply_incomplete','只接收已确认完成的纯文字回复。');
    turn.assistant.variantsByUserVariant[key]=[{id:identity.messageId,content:result.content,created_at:new Date().toISOString(),model_id:result.model_id,finish_reason:'stop',generation_source:'chat',...(result.usage?{usage:result.usage}:{})}];
    turn.assistant.activeByUserVariant[key]=0;
    const normalized=normalizeState(state);
    if(state.turns.slice(0,-1).some((t,i)=>JSON.stringify(t)!==JSON.stringify(normalized.turns[i])))fail('single_reply_multi_turn_required','需要多轮原子更新，不裁剪其他记录。');
    const publication=await publishSelectedProducerTurn(db,selected,{operationId:'single-'+claim.claimId,turn:normalized.turns.at(-1),admissionSql:claimSql,admissionArgs:claimArgs,
      effects:({gateSql,gateArgs})=>[{statement:db.prepare('DELETE FROM chat_single_runs WHERE conversation_id=? AND claim_id=? AND '+gateSql).bind(...claimArgs,...gateArgs),expectedChanges:1}]});
    if(publication.replayed)fail('single_reply_commit_unconfirmed','不重复确认已发布请求。');
    return {status:'completed',message_id:identity.messageId,history_revision:await selectedHistoryRevision(selected,publication.revision)};
  }finally{await lease.close();}
}
