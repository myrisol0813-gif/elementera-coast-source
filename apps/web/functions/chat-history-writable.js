// Explicit disposable writable cutover. Never initialized by normal routes.
import {digestBytes} from './coast-archive-v2-chunks.js';
import {ChatStoreError,readTurnWriteReceipt} from './chat-store.js';
import {describeIncrementalOperation,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation,readIncrementalTurn,readIncrementalOrdinalPage} from './chat-history-incremental.js';
const enc=new TextEncoder(),id=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const fail=(type,message,status=409)=>{throw new ChatStoreError(type,message,status);};
const invalid=()=>fail('invalid_history_operation','轮次操作参数无效。',400);
export async function getWritableHistoryRehearsal(db,conversationId){
  if(!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first())return null;
  return db.prepare("SELECT f.* FROM coast_history_freeze_rehearsal f JOIN conversations c ON c.id=f.conversation_id WHERE f.conversation_id=? AND f.read_side='incremental_write' AND c.user_id='owner' AND c.deleted_at IS NULL").bind(conversationId).first();
}
export const selectedHistoryRevision=(selection,revision=selection.target_revision)=>digestBytes(enc.encode(JSON.stringify([selection.conversation_id,selection.selection_epoch,revision])));
const special=t=>t?.turn_type||Object.values(t?.assistant?.variantsByUserVariant||{}).flat().some(v=>v?.reply_sequence||v?.attachments?.length||v?.voice_ids?.length||['image_pending','image_tool_ready','image_saved','sticker_tool_ready','sticker_saved'].includes(v?.finish_reason)||['landing','dream_tide'].includes(v?.generation_source))||t?.user?.variants?.some(v=>v?.attachments?.length);
export const isPublishedArchiveSelection=s=>typeof s?.migration_id==='string'&&s.migration_id.startsWith('archive-publication-');
export async function readSelectedHistoryHeader(db,s){
  const row=isPublishedArchiveSelection(s)?await db.prepare("SELECT header_json,header_sha256 FROM coast_history_archive_publications WHERE publication_id=? AND conversation_id=? AND target_id=? AND root_hash=?").bind(s.migration_id,s.conversation_id,s.target_id,s.source_revision).first():await db.prepare("SELECT header_json,header_sha256 FROM coast_history_migration_runs WHERE migration_id=? AND target_id=? AND source_revision=? AND complete=1 AND cancelled=0").bind(s.migration_id,s.target_id,s.source_revision).first();
  if(!row||await digestBytes(enc.encode(row.header_json))!==row.header_sha256)fail('history_changed','分段头部未确认。');
  return row;
}
export async function writeSelectedHistoryTurn(db,selected,input){
  if(isPublishedArchiveSelection(selected))fail('history_authority_unavailable','归档恢复窗口目前仅供阅读。');
  if(!id(input?.operation_id)||!id(input.turn_id)||!['append','replace','delete'].includes(input.kind)||!/^[a-f0-9]{64}$/.test(input.base_revision||''))invalid();
  const turn=input.turn??null;
  if(input.kind==='delete'?turn!==null:turn?.id!==input.turn_id||!Array.isArray(turn?.user?.variants)||!turn?.assistant?.variantsByUserVariant||special(turn))invalid();
  // Existing pre-migration receipts are immutable and remain replayable
  // even though their original public revision belongs to the old format.
  const prior=await readTurnWriteReceipt(db,selected.conversation_id,{id:input.operation_id,sha:await digestBytes(enc.encode(JSON.stringify({kind:input.kind,turn_id:input.turn_id,base_revision:input.base_revision,turn})))});
  if(prior)return prior;
  const opId='owner-'+input.operation_id;
  const existing=await db.prepare('SELECT base_revision,published_revision FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=?').bind(selected.target_id,opId).first();
  const base=existing?.base_revision??selected.target_revision;
  if(input.base_revision!==await selectedHistoryRevision(selected,base)||!existing?.published_revision&&base!==selected.target_revision)fail('history_changed','历史已变化，请重新读取。');
  let manifest;
  try{manifest=await describeIncrementalOperation({operationId:opId,baseRevision:base,kind:input.kind,turnId:input.turn_id,turn});}catch{invalid();}
  if(turn&&(!manifest.messageIds.length||[...turn.user.variants,...Object.values(turn.assistant.variantsByUserVariant).flat()].some(v=>!id(v?.id)||typeof v.content!=='string')))invalid();
  if(!existing?.published_revision&&input.kind!=='append'){
    let previous;try{previous=await readIncrementalTurn(db,selected.target_id,base,input.turn_id);}catch{fail('history_turn_conflict','轮次不存在或已变化。');}
    if(special(previous.turn))fail('history_special_turn','特殊轮次须通过原有专用流程修改。');
  }
  const selectedForPublication={...selected,target_revision:base};
  const selectionGuard="EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side='incremental_write' AND target_revision=?)";
  try{
    await stageIncrementalManifest(db,selected.target_id,manifest);
    if(!existing?.published_revision&&turn){
      const raw=enc.encode(JSON.stringify(turn)),size=256*1024;
      for(let i=0;i<manifest.partHashes.length;i++)await stageIncrementalPart(db,selected.target_id,opId,i,raw.subarray(i*size,(i+1)*size));
    }
    const receipt=await publishIncrementalOperation(db,selected.target_id,opId,{
      includeCommitOutcome:true,admissionSql:selectionGuard+" AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)",admissionArgs:[selected.conversation_id,selected.token,selected.selection_epoch,base,selected.conversation_id,selected.conversation_id,selected.conversation_id],
      effects:ctx=>[selectedPublicationEffect(db,selectedForPublication,ctx)]
    });
    return {operation_id:input.operation_id,base_revision:input.base_revision,history_revision:await selectedHistoryRevision(selected,receipt.revision),replayed:receipt.replayed};
  }catch(error){
    if(error?.message==='incremental_operation_id_reused')fail('history_operation_reused','操作标识已用于不同内容。');
    fail('history_changed','分段历史写入未确认，请重新读取。');
  }
}

 // Trusted internal producers share the same selected-head publication gate.
 // SQL predicates/effects must originate from a server-side business module.
export function selectedHeadGate(s){
  return {sql:"EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal f JOIN coast_history_inc_heads h ON h.conversation_id=f.target_id AND h.revision=f.target_revision WHERE f.conversation_id=? AND f.token=? AND f.selection_epoch=? AND f.read_side='incremental_write' AND f.target_revision=?)",args:[s.conversation_id,s.token,s.selection_epoch,s.target_revision]};
}
export async function readSelectedProducerState(db,s,{maxBytes=Infinity,maxTurns=Infinity}={}){
  const header=await readSelectedHistoryHeader(db,s);
  const turns=[];let before=null,total=null,bytes=enc.encode(header.header_json).length;
  if(bytes>maxBytes)fail('history_read_capacity','完整历史超过当前读取容量，未裁剪。',413);
  do{
    const page=await readIncrementalOrdinalPage(db,s.target_id,{revision:s.target_revision,before,limit:100});
    total??=page.total_turns;
    if(total!==page.total_turns)fail('history_changed','分段目录已变化。');
    const part=[];
    if(total>maxTurns)fail('history_read_capacity','完整历史超过当前轮次数量限制，未裁剪。',413);
    for(const m of page.turns){
      bytes+=m.byte_length+1;
      if(bytes>maxBytes)fail('history_read_capacity','完整历史超过当前读取容量，未裁剪。',413);
      part.push((await readIncrementalTurn(db,s.target_id,s.target_revision,m.turn_id)).turn);
    }
    turns.unshift(...part);before=page.next_before;
  }while(before!==null);
  const gate=selectedHeadGate(s);
  if(turns.length!==total||!await db.prepare('SELECT 1 WHERE '+gate.sql).bind(...gate.args).first())fail('history_changed','分段版本已变化。');
  return {...JSON.parse(header.header_json),updated_at:selectedHistoryUpdatedAt(s),turns};
}
export async function publishSelectedProducerTurn(db,s,{operationId,kind='replace',turn,admissionSql,admissionArgs,effects}){
  if(isPublishedArchiveSelection(s))fail('history_authority_unavailable','归档恢复窗口目前仅供阅读。');
  const gate=selectedHeadGate(s);
  const manifest=await describeIncrementalOperation({operationId,baseRevision:s.target_revision,kind,turnId:turn.id,turn});
  await stageIncrementalManifest(db,s.target_id,manifest);
  const raw=enc.encode(JSON.stringify(turn)),size=256*1024;
  for(let i=0;i<manifest.partHashes.length;i++)await stageIncrementalPart(db,s.target_id,operationId,i,raw.subarray(i*size,(i+1)*size));
  return publishIncrementalOperation(db,s.target_id,operationId,{
    includeCommitOutcome:true,admissionSql:gate.sql+' AND ('+admissionSql+')',admissionArgs:[...gate.args,...admissionArgs],
    effects:ctx=>[...effects(ctx),selectedPublicationEffect(db,s,ctx)]
  });
}

 // One timestamp for each committed head. A replay never advances it.
export function selectedHistoryUpdatedAt(s){
  if(!Number.isSafeInteger(s.history_updated_at)||s.history_updated_at<=0)fail('history_changed','分段历史时间未确认。');
  return new Date(s.history_updated_at).toISOString();
}
function selectedPublicationEffect(db,s,{revision,gateSql,gateArgs}){
  selectedHistoryUpdatedAt(s);
  const stamp=Math.max(Date.now(),s.history_updated_at+1);
  return {statement:db.prepare("UPDATE coast_history_freeze_rehearsal SET target_revision=?,history_updated_at=? WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side='incremental_write' AND target_revision=? AND history_updated_at=? AND "+gateSql).bind(revision,stamp,s.conversation_id,s.token,s.selection_epoch,s.target_revision,s.history_updated_at,...gateArgs),expectedChanges:1};
}
