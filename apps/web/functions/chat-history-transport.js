// Versioned transport for the current authoritative V4 row. No migration or
// write switch. Raw stored bytes are used, without triggering read recovery.
import {ChatStoreError,ensureChatSchema} from './chat-store.js';
import {digestBytes} from './coast-archive-v2-chunks.js';
import {HISTORY_SEGMENT_BYTES,planHistorySegments} from './chat-history-shadow.js';
import {readIncrementalPage,readIncrementalOrdinalPage,readIncrementalManifest,readIncrementalPart} from './chat-history-incremental.js';
import {readVerifiedHistoryMigrationRehearsal} from './chat-history-migration.js';
import {getWritableHistoryRehearsal,selectedHistoryRevision,selectedHistoryUpdatedAt} from './chat-history-writable.js';
import {json,securityHeaders} from './http.js';
const enc=new TextEncoder();
const fail=(type,message,status=400)=>{throw new ChatStoreError(type,message,status);};
function number(query,key,fallback){
  const value=query.get(key);
  if(value===null)return fallback;
  if(!/^(0|[1-9][0-9]*)$/.test(value)||!Number.isSafeInteger(Number(value)))fail('invalid_history_view','历史分页参数无效。');
  return Number(value);
}

 // Explicit server-side rehearsal opt-in; never accepts a target, token or
 // migration ID from HTTP. A selected target must belong to the owner window.
async function selectedSegmentedRead(db,id){
  const exists=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first();
  if(!exists)return null;
  return db.prepare(`SELECT f.* FROM coast_history_freeze_rehearsal f JOIN conversations c ON c.id=f.conversation_id
    WHERE f.conversation_id=? AND f.read_side IN ('incremental','incremental_write') AND c.user_id='owner' AND c.deleted_at IS NULL`).bind(id).first();
}
async function readSelectedSegmentedTransport(db,query,id,view,revision,selected,writeBodyLimit,generationEnabled){
  // The public revision also binds the selection epoch, so switching away and
  // back never makes an old cursor valid even for identical source bytes.
  const current=await selectedHistoryRevision(selected);
  if(revision!==null&&revision!==current)fail('history_changed','历史读取版本已变化，请重新读取目录。',409);
  const shared={ok:true,contract_version:1,read_only:true,complete:false,source:'d1-segmented-v1',history_revision:current,conversation_id:id,part_bytes:HISTORY_SEGMENT_BYTES};
  let result;
  try{
    const writable=selected.read_side==='incremental_write';
    let verified,header;
    if(writable){
      const row=await db.prepare("SELECT header_json,header_sha256 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND source_revision=? AND complete=1 AND cancelled=0").bind(selected.migration_id,selected.target_id,selected.source_revision).first();
      if(!row||await digestBytes(enc.encode(row.header_json))!==row.header_sha256)throw Error('cutover_candidate_changed');
      header={...JSON.parse(row.header_json),updated_at:selectedHistoryUpdatedAt(selected)};
    }else{
      verified=await readVerifiedHistoryMigrationRehearsal(db,selected.migration_id);
      if(verified.target_id!==selected.target_id||verified.target_revision!==selected.target_revision||verified.source_revision!==selected.source_revision)throw Error('cutover_candidate_changed');
      header=verified.header;
    }
    if(view==='page'){
      const before=number(query,'before',null),limit=number(query,'limit',50);
      if(limit<1||limit>100||!writable&&before!==null&&before>verified.total_turns)fail('invalid_history_view','历史分页参数无效。');
      const page=await (writable?readIncrementalOrdinalPage:readIncrementalPage)(db,selected.target_id,{revision:selected.target_revision,before,limit});
      const end=before??page.total_turns,start=Math.max(0,end-limit);
      if(!writable&&page.total_turns!==verified.total_turns||page.turns.length!==end-start||page.turns.some((t,i)=>t.position!==start+i)||page.next_before!==(start>0?start:null))throw Error('cutover_page_mismatch');
      result=json({...shared,total_turns:page.total_turns,next_before:page.next_before,header,turns:page.turns,...(writable&&writeBodyLimit>0?{write_contract:{version:1,max_body_bytes:writeBodyLimit,...(generationEnabled?{generation:'single-text-v1'}:{})}}:{})});
    }else{
      const turnId=query.get('turn_id');
      if(!turnId||turnId.length>200)fail('invalid_history_view','轮次标识无效。');
      const m=await readIncrementalManifest(db,selected.target_id,selected.target_revision,turnId);
      if(view==='manifest')result=json({...shared,turn_id:turnId,byte_length:m.byte_length,sha256:m.sha256,part_hashes:m.part_hashes});
      else{
        const index=number(query,'part_index',-1);
        if(index<0||index>=m.part_hashes.length)fail('invalid_history_view','分片序号无效。');
        const part=await readIncrementalPart(db,selected.target_id,selected.target_revision,turnId,index);
        result=new Response(part.data,{headers:securityHeaders({'Content-Type':'application/octet-stream','Content-Length':String(part.data.length),'X-Coast-History-Revision':current,'X-Coast-Part-Sha256':part.sha256,'X-Coast-Part-Index':String(index)})});
      }
    }
  }catch(error){
    if(error instanceof ChatStoreError)throw error;
    if(error?.message==='invalid_incremental_cursor')fail('invalid_history_view','历史分页参数无效。');
    if(error?.message==='incremental_turn_missing')fail('history_turn_not_found','轮次不存在。',404);
    fail('history_view_unavailable','分段历史无法安全读取；未修改原记录。',409);
  }
  const after=await selectedSegmentedRead(db,id);
  if(!after||after.selection_epoch!==selected.selection_epoch||after.token!==selected.token||after.target_id!==selected.target_id||after.target_revision!==selected.target_revision)
    fail('history_changed','历史读取版本已变化，请重新读取目录。',409);
  return result;
}

export async function readHistoryTransport(request,db,{rehearsalRead=false,writeBodyLimit=0,generationEnabled=false}={}){
  const query=new URL(request.url).searchParams,view=query.get('view'),id=query.get('conversation_id');
  if(!['page','manifest','part'].includes(view)||!id||!/^[A-Za-z0-9_.:-]{1,160}$/.test(id))fail('invalid_history_view','历史读取参数无效。');
  const revision=query.get('revision');
  if((view!=='page'||query.has('before')||revision!==null)&&!(/^[a-f0-9]{64}$/.test(revision||'')))fail('invalid_history_revision','请提供有效的历史版本。');
  await ensureChatSchema(db);
  const writable=await getWritableHistoryRehearsal(db,id);
  if(writable&&!rehearsalRead)fail('history_authority_unavailable','分段权威历史暂不可用，不读取旧副本。',409);
  if(rehearsalRead){const selected=writable??await selectedSegmentedRead(db,id);if(selected)return readSelectedSegmentedTransport(db,query,id,view,revision,selected,writeBodyLimit,generationEnabled);}
  const read=()=>db.prepare("SELECT s.state_json FROM conversations c JOIN conversation_states s ON s.conversation_id=c.id WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL").bind(id).first();
  const row=await read();
  if(typeof row?.state_json!=='string')fail('conversation_not_found','聊天窗口或历史不存在。',404);
  const current=await digestBytes(enc.encode(row.state_json));
  if(revision!==null&&revision!==current)fail('history_changed','历史已变化，请重新读取目录。',409);
  let state,plan;
  try{
    state=JSON.parse(row.state_json);
    if(state?.version!==4||!Array.isArray(state.turns))throw Error('invalid V4');
    if(view==='page')plan=await planHistorySegments(row.state_json);
  }catch{fail('history_view_unavailable','历史结构无法安全分段；原记录未被修改。',409);}
  const shared={ok:true,contract_version:1,read_only:true,complete:false,source:'d1-json-v4',history_revision:current,conversation_id:id,part_bytes:HISTORY_SEGMENT_BYTES};
  let result;
  if(view==='page'){
    const before=number(query,'before',state.turns.length),limit=number(query,'limit',50);
    if(before<0||before>state.turns.length||limit<1||limit>100)fail('invalid_history_view','历史分页参数无效。');
    const start=Math.max(0,before-limit);
    result=json({...shared,total_turns:state.turns.length,next_before:start>0?start:null,header:JSON.parse(plan.header_json),turns:plan.turns.slice(start,before).map(t=>({turn_id:t.id,position:t.position,byte_length:t.bytes,sha256:t.sha256,part_count:t.parts}))});
  }else{
    const turnId=query.get('turn_id');
    if(!turnId||turnId.length>200)fail('invalid_history_view','轮次标识无效。');
    const matches=state.turns.filter(t=>t.id===turnId);
    if(matches.length!==1)fail('history_turn_not_found','轮次不存在或身份重复。',404);
    const raw=enc.encode(JSON.stringify(matches[0]));
    const count=Math.ceil(raw.length/HISTORY_SEGMENT_BYTES);
    if(view==='manifest'){
      const hashes=[];
      for(let i=0;i<count;i++)hashes.push(await digestBytes(raw.subarray(i*HISTORY_SEGMENT_BYTES,(i+1)*HISTORY_SEGMENT_BYTES)));
      result=json({...shared,turn_id:turnId,byte_length:raw.length,sha256:await digestBytes(raw),part_hashes:hashes});
    }else{
      const index=number(query,'part_index',-1);
      if(index<0||index>=count)fail('invalid_history_view','分片序号无效。');
      const chunk=raw.slice(index*HISTORY_SEGMENT_BYTES,(index+1)*HISTORY_SEGMENT_BYTES);
      result=new Response(chunk,{headers:securityHeaders({'Content-Type':'application/octet-stream','Content-Length':String(chunk.length),'X-Coast-History-Revision':current,'X-Coast-Part-Sha256':await digestBytes(chunk),'X-Coast-Part-Index':String(index)})});
    }
  }
  const after=await read();
  if(after?.state_json!==row.state_json||await getWritableHistoryRehearsal(db,id))fail('history_changed','历史已变化，请重新读取目录。',409);
  return result;
}
