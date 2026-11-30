// Explicit selected-authority client. Partial read pages are never saved.
import {API,ApiError} from '../../core/api.js';
import {createSegmentedHistoryReader} from './history-segment-reader.js';
const validId=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const validHash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const fail=(type,message,status=409)=>{throw new ApiError(message,{type,status});};
export function createSelectedHistoryClient(conversationId,{fetcher=(...args)=>fetch(...args)}={}){
  const reader=createSegmentedHistoryReader(conversationId,{fetcher});
  // Snapshot request bytes and identity once; network retries never change
  // their base revision or payload, and never fall back to full-state PUT.
  const issued=new WeakSet();
  function prepare(page,{kind,turnId,turn=null,operationId=crypto.randomUUID()}={}){
    if(page?.conversation_id!==conversationId||page.source!=='d1-segmented-v1'||page.write_contract?.version!==1||!validHash(page.history_revision))fail('history_authority_unavailable','此目录未授权分段单轮保存。');
    if(!['append','replace','delete'].includes(kind)||!validId(turnId)||!validId(operationId)||operationId.length>154||(kind==='delete'?turn!==null:turn?.id!==turnId))fail('invalid_history_operation','轮次操作参数无效。',400);
    const body=JSON.stringify({operation_id:operationId,base_revision:page.history_revision,kind,turn_id:turnId,turn});
    const limit=page.write_contract.max_body_bytes;
    if(!Number.isSafeInteger(limit)||limit<=0||new TextEncoder().encode(body).length>limit)fail('history_operation_capacity','单轮请求超过当前服务端容量，未提交。',413);
    const operation=Object.freeze({body,operationId,baseRevision:page.history_revision,turnId,kind});
    issued.add(operation);return operation;
  }
  async function submit(operation,{signal}={}){
    if(!issued.has(operation))fail('invalid_history_operation','请使用同一客户端准备的原操作。',400);
    signal?.throwIfAborted();
    const r=await fetcher(API.history+'?'+new URLSearchParams({conversation_id:conversationId,operation:'turn'}),{method:'POST',credentials:'same-origin',cache:'no-store',signal,headers:{Accept:'application/json','Content-Type':'application/json','X-Coast-History-Authority':'d1-segmented-v1'},body:operation.body});
    const value=await r.json().catch(()=>null);
    if(!r.ok)fail(value?.error?.type||'history_write_failed',value?.error?.message||'历史写入未确认。',r.status);
    if(value?.ok!==true||value.source!=='d1-segmented-v1'||value.operation_id!==operation.operationId||value.base_revision!==operation.baseRevision||!validHash(value.history_revision)||typeof value.replayed!=='boolean')fail('history_write_unconfirmed','保存回执无法验证，请保留原操作。');
    return Object.freeze({...value});
  }
  return {page:reader.page,turn:reader.turn,prepare,submit};
}
