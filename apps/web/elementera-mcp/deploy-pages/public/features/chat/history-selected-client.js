// Explicit selected-authority client. Partial read pages are never saved.
import {API,ApiError} from '../../core/api.js';
import {createSegmentedHistoryReader} from './history-segment-reader.js';
const validId=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const validHash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const fail=(type,message,status=409)=>{throw new ApiError(message,{type,status});};
const journalPrefix='coast.history.selected.pending.v1.';
const utf8=new TextEncoder();
const digest=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',utf8.encode(value))),v=>v.toString(16).padStart(2,'0')).join('');
export function createSelectedHistoryClient(conversationId,{fetcher=(...args)=>fetch(...args),storage=null}={}){
  const reader=createSegmentedHistoryReader(conversationId,{fetcher});
  // Snapshot request bytes and identity once; network retries never change
  // their base revision or payload, and never fall back to full-state PUT.
  const issued=new WeakSet();
  function prepare(page,{kind,turnId,turn=null,operationId=crypto.randomUUID()}={}){
    if(page?.conversation_id!==conversationId||page.source!=='d1-segmented-v1'||page.write_contract?.version!==1||!validHash(page.history_revision))fail('history_authority_unavailable','此目录未授权分段单轮保存。');
    if(!['append','replace','delete'].includes(kind)||!validId(turnId)||!validId(operationId)||operationId.length>154||operationId.startsWith('generate:')||(kind==='delete'?turn!==null:turn?.id!==turnId))fail('invalid_history_operation','轮次操作参数无效。',400);
    const body=JSON.stringify({operation_id:operationId,base_revision:page.history_revision,kind,turn_id:turnId,turn});
    const limit=page.write_contract.max_body_bytes;
    if(!Number.isSafeInteger(limit)||limit<=0||new TextEncoder().encode(body).length>limit)fail('history_operation_capacity','单轮请求超过当前服务端容量，未提交。',413);
    const operation=Object.freeze({body,operationId,baseRevision:page.history_revision,turnId,kind});
    issued.add(operation);return operation;
  }
  // Prepare only from a confirmed saved user turn, never a caller-supplied
  // message list. Generation and storage receipts are separate operations.
  function prepareGeneration(page,{turnId,userVariantId,messageId=crypto.randomUUID(),model,settings={},context={}}={}){
    if(page?.conversation_id!==conversationId||page.source!=='d1-segmented-v1'||page.write_contract?.generation!=='single-text-v1'||!validHash(page.history_revision))fail('history_authority_unavailable','分段纯文字生成尚未开放。');
    if(![turnId,userVariantId,messageId].every(validId)||typeof model!=='string'||!model.trim()||model.startsWith('chatgpt-plan:')||!context||Object.keys(context).some(k=>!['local_date','local_datetime','reality_context','recent_entry_ids','cross_window'].includes(k)))fail('single_reply_invalid','生成身份或设置无效。',400);
    const body=JSON.stringify({conversation_id:conversationId,source_turn_id:turnId,user_variant_id:userVariantId,message_id:messageId,base_revision:page.history_revision,history_text_only:true,model,settings,...context});
    const limit=page.write_contract.max_body_bytes;
    if(!Number.isSafeInteger(limit)||limit<=0||utf8.encode(body).length>limit)fail('history_operation_capacity','生成请求超过服务端容量。',413);
    const operation=Object.freeze({body,operationId:'generate:'+messageId,baseRevision:page.history_revision,turnId,kind:'generate'});
    issued.add(operation);return operation;
  }
  const prefix=journalPrefix+encodeURIComponent(conversationId)+':';
  const slot=id=>prefix+encodeURIComponent(id);
  function journalError(){fail('history_recovery_unavailable','本机待确认记录不可安全保存或读取，未自动重发。');}
  async function decode(raw,key){
    let entry,input;
    try{
      entry=JSON.parse(raw);input=JSON.parse(entry.body);
      if(entry.version!==1||entry.conversation_id!==conversationId||typeof entry.body!=='string'||utf8.encode(entry.body).length>2*1024*1024||!validHash(entry.sha256)||await digest(entry.body)!==entry.sha256||!validHash(input.base_revision))journalError();
      if(input.history_text_only===true){
        if(input.conversation_id!==conversationId||![input.source_turn_id,input.user_variant_id,input.message_id].every(validId)||key!==slot('generate:'+input.message_id)||typeof input.model!=='string'||!input.model.trim())journalError();
        input={...input,operation_id:'generate:'+input.message_id,turn_id:input.source_turn_id,kind:'generate'};
      }else if(!validId(input.operation_id)||input.operation_id.length>154||key!==slot(input.operation_id)||!validId(input.turn_id)||!['append','replace','delete'].includes(input.kind)||(input.kind==='delete'?input.turn!==null:input.turn?.id!==input.turn_id))journalError();
      return {entry,input};
    }catch{journalError();}
  }
  async function persist(operation){
    if(!storage)return null;
    const key=slot(operation.operationId);
    const value=JSON.stringify({version:1,conversation_id:conversationId,body:operation.body,sha256:await digest(operation.body)});
    try{
      const prior=storage.getItem(key);
      if(prior!==null&&prior!==value)journalError();
      if(prior===null)storage.setItem(key,value);
      if(storage.getItem(key)!==value)journalError();
    }catch{journalError();}
    return {key,value};
  }
  async function pending(){
    if(!storage)return [];
    const found=[];
    try{
      for(let i=0;i<storage.length;i++){
        const key=storage.key(i);
        if(!key?.startsWith(prefix))continue;
        const raw=storage.getItem(key);
        if(raw===null)continue;
        const {input}=await decode(raw,key);
        found.push(Object.freeze({operationId:input.operation_id,baseRevision:input.base_revision,turnId:input.turn_id,kind:input.kind}));
      }
    }catch{journalError();}
    return found;
  }
  async function recover(operationId){
    if(!storage||!(validId(operationId)||typeof operationId==='string'&&operationId.startsWith('generate:')&&validId(operationId.slice(9))))journalError();
    const key=slot(operationId);
    let raw;
    try{raw=storage.getItem(key);}catch{journalError();}
    if(raw===null)journalError();
    const {entry,input}=await decode(raw,key);
    const operation=Object.freeze({body:entry.body,operationId:input.operation_id,baseRevision:input.base_revision,turnId:input.turn_id,kind:input.kind});
    issued.add(operation);return operation;
  }
  async function submit(operation,{signal}={}){
    if(!issued.has(operation)||operation.kind==='generate')fail('invalid_history_operation','请使用同一客户端准备的原保存操作。',400);
    signal?.throwIfAborted();
    const journal=await persist(operation);
    signal?.throwIfAborted();
    const r=await fetcher(API.history+'?'+new URLSearchParams({conversation_id:conversationId,operation:'turn'}),{method:'POST',credentials:'same-origin',cache:'no-store',signal,headers:{Accept:'application/json','Content-Type':'application/json','X-Coast-History-Authority':'d1-segmented-v1'},body:operation.body});
    const value=await r.json().catch(()=>null);
    if(!r.ok)fail(value?.error?.type||'history_write_failed',value?.error?.message||'历史写入未确认。',r.status);
    if(value?.ok!==true||value.source!=='d1-segmented-v1'||value.operation_id!==operation.operationId||value.base_revision!==operation.baseRevision||!validHash(value.history_revision)||typeof value.replayed!=='boolean')fail('history_write_unconfirmed','保存回执无法验证，请保留原操作。');
    // Only a verified receipt may clear its identical journal entry. If
    // local cleanup fails, retain the recoverable request rather than lie
    // about the successful remote commit.
    let recovery_pending=false;
    if(journal)try{
      if(storage.getItem(journal.key)===journal.value)storage.removeItem(journal.key);
      recovery_pending=storage.getItem(journal.key)!==null;
    }catch{recovery_pending=true;}
    return Object.freeze({...value,recovery_pending});
  }
  async function finishGeneration(operation,value,journal){
    const input=JSON.parse(operation.body);
    if(value?.ok!==true||value.source!=='d1-segmented-v1'||value.message_id!==input.message_id||!['completed','abandoned'].includes(value.status)||(value.status==='completed'&&!validHash(value.history_revision)))fail('single_reply_unconfirmed','原生成未确认完成，请保留原请求并查询状态。');
    let recovery_pending=false;
    if(journal)try{
      if(storage.getItem(journal.key)===journal.value)storage.removeItem(journal.key);
      recovery_pending=storage.getItem(journal.key)!==null;
    }catch{recovery_pending=true;}
    return Object.freeze({...value,recovery_pending});
  }
  async function submitGeneration(operation,{signal}={}){
    if(!issued.has(operation)||operation.kind!=='generate'||!storage)fail('single_reply_invalid','生成前须保存原请求，未调用模型。',400);
    // A recovered or already-submitted request is status-only on the client.
    if(storage.getItem(slot(operation.operationId))!==null)fail('single_reply_attempt_unconfirmed','已有原请求，请先查询状态；不会重新调用模型。');
    signal?.throwIfAborted();
    const journal=await persist(operation);
    signal?.throwIfAborted();
    const r=await fetcher(API.chat,{method:'POST',credentials:'same-origin',cache:'no-store',signal,headers:{Accept:'application/json','Content-Type':'application/json'},body:operation.body});
    const value=await r.json().catch(()=>null);
    if(!r.ok)fail(value?.error?.type||'single_reply_unconfirmed',value?.error?.message||'原生成未确认，请查询状态。',r.status);
    if(value?.status!=='completed')fail('single_reply_unconfirmed','原生成未确认，请查询状态。');
    return finishGeneration(operation,value,journal);
  }
  async function inspectGeneration(operation,{signal}={}){
    if(!issued.has(operation)||operation.kind!=='generate'||!storage)fail('single_reply_invalid','生成身份无效。',400);
    signal?.throwIfAborted();
    const key=slot(operation.operationId),raw=storage.getItem(key);
    if(raw===null)journalError();
    const {entry,input}=await decode(raw,key);
    if(entry.body!==operation.body)journalError();
    const r=await fetcher(API.history+'?'+new URLSearchParams({operation:'single-status',conversation_id:conversationId,message_id:input.message_id,request_sha:entry.sha256}),{method:'GET',credentials:'same-origin',cache:'no-store',signal,headers:{Accept:'application/json'}});
    const value=await r.json().catch(()=>null);
    if(!r.ok)fail(value?.error?.type||'single_reply_unconfirmed',value?.error?.message||'生成状态未确认。',r.status);
    if(value?.ok!==true||value.source!=='d1-segmented-v1'||value.message_id!==input.message_id||value.request_sha!==entry.sha256||!['not_claimed','unconfirmed','completed','abandoned'].includes(value.status))fail('single_reply_unconfirmed','生成状态回执未确认。');
    if(['completed','abandoned'].includes(value.status))return finishGeneration(operation,value,{key,value:raw});
    return Object.freeze({...value,recovery_pending:true});
  }
  async function abandonGeneration(operation,{signal}={}){
    if(!issued.has(operation)||operation.kind!=='generate'||!storage)fail('single_reply_invalid','生成身份无效。',400);
    signal?.throwIfAborted();
    const key=slot(operation.operationId),raw=storage.getItem(key);
    if(raw===null)journalError();
    const {entry,input}=await decode(raw,key);
    if(entry.body!==operation.body)journalError();
    const r=await fetcher(API.history+'?'+new URLSearchParams({operation:'single-abandon',conversation_id:conversationId}),{method:'POST',credentials:'same-origin',cache:'no-store',signal,headers:{Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify({message_id:input.message_id,request_sha:entry.sha256})});
    const value=await r.json().catch(()=>null);
    if(!r.ok)fail(value?.error?.type||'single_reply_unconfirmed',value?.error?.message||'放弃未确认。',r.status);
    if(value?.status!=='abandoned'||value.request_sha!==entry.sha256)fail('single_reply_unconfirmed','放弃回执未确认。');
    return finishGeneration(operation,value,{key,value:raw});
  }
  return {page:reader.page,turn:reader.turn,prepare,submit,pending,recover,prepareGeneration,submitGeneration,inspectGeneration,abandonGeneration};
}
