// Isolated server-owned single text reply. No public route or default provider.
import {getWritableHistoryRehearsal,selectedHeadGate,readSelectedProducerState,publishSelectedProducerTurn,selectedHistoryRevision} from './chat-history-writable.js';
import {acquireSingleChatRun,maintainSingleChatRun} from './chat-single-run.js';
import {canonicalReplyContext} from './chat-reply-run.js';
import {normalizeState,ChatStoreError} from './chat-store.js';
const fail=(type,message)=>{throw new ChatStoreError(type,message,409);};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
// The durable attempt ledger is used only by the explicitly enabled HTTP
// rehearsal. A claimed/uncertain attempt can never call the model twice.
async function ensureAttempts(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_history_single_abandonments(conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,request_sha TEXT NOT NULL,token TEXT NOT NULL,selection_epoch INTEGER NOT NULL,PRIMARY KEY(conversation_id,message_id))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_history_single_attempts(conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,request_sha TEXT NOT NULL,token TEXT NOT NULL,selection_epoch INTEGER NOT NULL,base_revision TEXT NOT NULL,committed_revision TEXT,PRIMARY KEY(conversation_id,message_id))").run();
}
async function abandonment(db,cid,mid){
  if(!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_single_abandonments'").first())return null;
  return db.prepare('SELECT * FROM coast_history_single_abandonments WHERE conversation_id=? AND message_id=?').bind(cid,mid).first();
}
function verifyAttempt(row,selection,hash){
  if(row&&(row.request_sha!==hash||row.token!==selection.token||row.selection_epoch!==selection.selection_epoch))fail('single_reply_identity_conflict','原生成身份或权威已变化。');
}
// Explicit retirement is a server-side fence, not merely deletion of a
// browser journal. It is serialized against the active single-run lease.
export async function abandonSelectedSingleAttempt(db,{conversationId,messageId,requestHash}){
  if(!id(conversationId)||!id(messageId)||!/^[a-f0-9]{64}$/.test(requestHash||''))fail('single_reply_invalid','生成身份无效。');
  const selection=await getWritableHistoryRehearsal(db,conversationId);
  if(!selection)fail('history_authority_unavailable','分段权威已变化。');
  await ensureAttempts(db);
  const prior=await abandonment(db,conversationId,messageId);
  verifyAttempt(prior,selection,requestHash);
  if(prior)return {message_id:messageId,request_sha:requestHash,status:'abandoned'};
  const gate=selectedHeadGate(selection);
  const result=await db.prepare("INSERT OR IGNORE INTO coast_history_single_abandonments(conversation_id,message_id,request_sha,token,selection_epoch) SELECT ?,?,?,?,? WHERE "+gate.sql+" AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?) AND NOT EXISTS(SELECT 1 FROM coast_history_single_attempts WHERE conversation_id=? AND message_id=? AND (request_sha<>? OR token<>? OR selection_epoch<>? OR committed_revision IS NOT NULL))").bind(conversationId,messageId,requestHash,selection.token,selection.selection_epoch,...gate.args,conversationId,conversationId,messageId,requestHash,selection.token,selection.selection_epoch).run();
  if(result.meta?.changes!==1){
    const after=await abandonment(db,conversationId,messageId);
    verifyAttempt(after,selection,requestHash);
    if(!after)fail('single_reply_abandon_blocked','原生成仍在执行、已经完成或身份已变化，请先查询状态。');
  }
  return {message_id:messageId,request_sha:requestHash,status:'abandoned'};
}
// A status read does not reserve a claim, execute a provider, or create a table.
export async function readSelectedSingleAttempt(db,{conversationId,messageId,requestHash}){
  if(!id(conversationId)||!id(messageId)||!/^[a-f0-9]{64}$/.test(requestHash||''))fail('single_reply_invalid','生成身份无效。');
  const selection=await getWritableHistoryRehearsal(db,conversationId);
  if(!selection)fail('history_authority_unavailable','分段权威已变化，未查询旧生成。');
  const retired=await abandonment(db,conversationId,messageId);
  verifyAttempt(retired,selection,requestHash);
  const table=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_single_attempts'").first();
  const row=table?await db.prepare('SELECT * FROM coast_history_single_attempts WHERE conversation_id=? AND message_id=?').bind(conversationId,messageId).first():null;
  if(row&&(row.request_sha!==requestHash||row.token!==selection.token||row.selection_epoch!==selection.selection_epoch))fail('single_reply_identity_conflict','原生成身份或权威已变化。');
  const gate=selectedHeadGate(selection);
  if(!await db.prepare('SELECT 1 WHERE '+gate.sql).bind(...gate.args).first())fail('history_changed','历史已变化，请重新查询。');
  return {message_id:messageId,request_sha:requestHash,status:retired?'abandoned':!row?'not_claimed':row.committed_revision?'completed':'unconfirmed',...(row?.committed_revision?{history_revision:await selectedHistoryRevision(selection,row.committed_revision)}:{})};
}
export async function executeSelectedSingleTextRehearsal(db,identity,{invoke,signal,recentTurns=8,now=Date.now(),expectedRevision=null,attemptHash=null}={}){

  if(typeof invoke!=='function'||![identity.conversationId,identity.turnId,identity.userVariantId,identity.messageId].every(id))fail('single_reply_invalid','单条回复身份无效。');
  if(signal?.aborted)return {status:'cancelled'};
  const selected=await getWritableHistoryRehearsal(db,identity.conversationId);
  if(!selected)fail('history_authority_unavailable','隔离分段权威不存在。');
  if(attemptHash!==null){
    if(!/^[a-f0-9]{64}$/.test(attemptHash)||!/^[a-f0-9]{64}$/.test(expectedRevision||''))fail('single_reply_invalid','生成版本或请求身份无效。');
    await ensureAttempts(db);
    const retired=await abandonment(db,identity.conversationId,identity.messageId);
    verifyAttempt(retired,selected,attemptHash);
    if(retired)fail('single_reply_abandoned','原生成已明确放弃，不会再次调用模型。');
    const prior=await db.prepare('SELECT * FROM coast_history_single_attempts WHERE conversation_id=? AND message_id=?').bind(identity.conversationId,identity.messageId).first();
    if(prior){
      if(prior.request_sha!==attemptHash||prior.token!==selected.token||prior.selection_epoch!==selected.selection_epoch||prior.base_revision!==expectedRevision)fail('single_reply_identity_conflict','生成身份已用于其他请求。');
      if(!prior.committed_revision)fail('single_reply_attempt_unconfirmed','原生成已经认领或结果未确认；不会再次调用模型。');
      return {status:'completed',message_id:identity.messageId,history_revision:await selectedHistoryRevision(selected,prior.committed_revision),replayed:true};
    }
  }
  if(expectedRevision!==null&&expectedRevision!==await selectedHistoryRevision(selected))fail('history_changed','历史版本已变化，未调用模型。');
  const claim=await acquireSingleChatRun(db,identity.conversationId,now,{selected});
  if(!claim)fail('window_execution_busy','窗口已有任务或版本已变化。');
  const lease=maintainSingleChatRun(db,claim,signal);
  try{
    const state=await readSelectedProducerState(db,selected,{maxBytes:32*1024*1024,maxTurns:9999}),turn=state.turns.at(-1);
    const user=turn?.user?.variants?.[turn.user.active],key=String(turn?.user?.active);
    const list=turn?.assistant?.variantsByUserVariant?.[key];
    if(turn?.id!==identity.turnId||turn.turn_type||user?.id!==identity.userVariantId||user.hidden||!user.content.trim()||user.attachments?.length||!Array.isArray(list)||list.length)fail('single_reply_branch_changed','仅支持最新普通纯文本待回复轮次。');
    if(state.turns.some(t=>[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()].some(v=>v.id===identity.messageId)))fail('single_reply_identity_conflict','消息身份已存在。');
    const gate=selectedHeadGate(selected),claimSql='EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=? AND claim_id=?)',claimArgs=[claim.conversationId,claim.claimId];
    if(!await db.prepare('SELECT 1 WHERE '+gate.sql+' AND '+claimSql).bind(...gate.args,...claimArgs).first())fail('single_reply_claim_lost','生成认领已失效。');
    if(lease.signal.aborted)return {status:'cancelled'};
    if(await db.prepare('SELECT 1 FROM coast_history_inc_message_ids WHERE conversation_id=? AND message_id=?').bind(selected.target_id,identity.messageId).first())fail('single_reply_identity_conflict','消息身份已经登记或退役。');
    if(attemptHash!==null){
      const reserved=await db.prepare('INSERT OR IGNORE INTO coast_history_single_attempts(conversation_id,message_id,request_sha,token,selection_epoch,base_revision) SELECT ?,?,?,?,?,? WHERE '+gate.sql+' AND '+claimSql+' AND NOT EXISTS(SELECT 1 FROM coast_history_single_abandonments WHERE conversation_id=? AND message_id=?)').bind(identity.conversationId,identity.messageId,attemptHash,selected.token,selected.selection_epoch,expectedRevision,...gate.args,...claimArgs,identity.conversationId,identity.messageId).run();
      if(reserved.meta?.changes!==1)fail('single_reply_attempt_unconfirmed','生成身份已认领或版本已变化，不会再次调用模型。');
    }
    const messages=canonicalReplyContext(state,identity,recentTurns);
    const result=await invoke({messages,state,selection:selected,signal:lease.signal,messageId:identity.messageId});
    if(lease.signal.aborted)return {status:'cancelled'};
    if(typeof result?.content!=='string'||!result.content.trim()||result.finish_reason!=='stop'||result.attachments?.length||result.voice_ids?.length||result.tool_calls?.length)fail('single_reply_incomplete','只接收已确认完成的纯文字回复。');
    turn.assistant.variantsByUserVariant[key]=[{id:identity.messageId,content:result.content,created_at:new Date().toISOString(),model_id:result.model_id,finish_reason:'stop',generation_source:'chat',...(result.usage?{usage:result.usage}:{}),...(result.desk_slip?{desk_slip:result.desk_slip,archive_retained_desk_slip:true}:{})}];
    turn.assistant.activeByUserVariant[key]=0;
    const normalized=normalizeState(state);
    if(state.turns.slice(0,-1).some((t,i)=>JSON.stringify(t)!==JSON.stringify(normalized.turns[i])))fail('single_reply_multi_turn_required','需要多轮原子更新，不裁剪其他记录。');
    const publication=await publishSelectedProducerTurn(db,selected,{operationId:'single-'+claim.claimId,turn:normalized.turns.at(-1),admissionSql:claimSql,admissionArgs:claimArgs,
      effects:({revision,gateSql,gateArgs})=>[
        ...(attemptHash!==null?[{statement:db.prepare('UPDATE coast_history_single_attempts SET committed_revision=? WHERE conversation_id=? AND message_id=? AND request_sha=? AND committed_revision IS NULL AND '+gateSql).bind(revision,identity.conversationId,identity.messageId,attemptHash,...gateArgs),expectedChanges:1}]:[]),
        {statement:db.prepare('DELETE FROM chat_single_runs WHERE conversation_id=? AND claim_id=? AND '+gateSql).bind(...claimArgs,...gateArgs),expectedChanges:1}
      ]});
    if(publication.replayed)fail('single_reply_commit_unconfirmed','不重复确认已发布请求。');
    return {status:'completed',message_id:identity.messageId,history_revision:await selectedHistoryRevision(selected,publication.revision),...(attemptHash!==null?{replayed:false}:{})};
  }finally{await lease.close();}
}
