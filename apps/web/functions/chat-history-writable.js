// Explicit disposable writable cutover. Never initialized by normal routes.
import {digestBytes} from './coast-archive-v2-chunks.js';
import {ChatStoreError,readTurnWriteReceipt} from './chat-store.js';
import {describeIncrementalOperation,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation,readIncrementalTurn} from './chat-history-incremental.js';
const enc=new TextEncoder(),id=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const fail=(type,message,status=409)=>{throw new ChatStoreError(type,message,status);};
const invalid=()=>fail('invalid_history_operation','轮次操作参数无效。',400);
export async function getWritableHistoryRehearsal(db,conversationId){
  if(!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first())return null;
  return db.prepare("SELECT f.* FROM coast_history_freeze_rehearsal f JOIN conversations c ON c.id=f.conversation_id WHERE f.conversation_id=? AND f.read_side='incremental_write' AND c.user_id='owner' AND c.deleted_at IS NULL").bind(conversationId).first();
}
export const selectedHistoryRevision=(selection,revision=selection.target_revision)=>digestBytes(enc.encode(JSON.stringify([selection.conversation_id,selection.selection_epoch,revision])));
const special=t=>t?.turn_type||Object.values(t?.assistant?.variantsByUserVariant||{}).flat().some(v=>v?.reply_sequence||v?.attachments?.length||v?.voice_ids?.length||['image_pending','image_tool_ready','image_saved','sticker_tool_ready','sticker_saved'].includes(v?.finish_reason)||['landing','dream_tide'].includes(v?.generation_source))||t?.user?.variants?.some(v=>v?.attachments?.length);
export async function writeSelectedHistoryTurn(db,selected,input){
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
  const selectionGuard="EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side='incremental_write' AND target_revision=?)";
  try{
    await stageIncrementalManifest(db,selected.target_id,manifest);
    if(!existing?.published_revision&&turn){
      const raw=enc.encode(JSON.stringify(turn)),size=256*1024;
      for(let i=0;i<manifest.partHashes.length;i++)await stageIncrementalPart(db,selected.target_id,opId,i,raw.subarray(i*size,(i+1)*size));
    }
    const receipt=await publishIncrementalOperation(db,selected.target_id,opId,{
      includeCommitOutcome:true,admissionSql:selectionGuard,admissionArgs:[selected.conversation_id,selected.token,selected.selection_epoch,base],
      effects:({revision,gateSql,gateArgs})=>[{statement:db.prepare("UPDATE coast_history_freeze_rehearsal SET target_revision=? WHERE conversation_id=? AND token=? AND selection_epoch=? AND read_side='incremental_write' AND target_revision=? AND "+gateSql).bind(revision,selected.conversation_id,selected.token,selected.selection_epoch,base,...gateArgs),expectedChanges:1}]
    });
    return {operation_id:input.operation_id,base_revision:input.base_revision,history_revision:await selectedHistoryRevision(selected,receipt.revision),replayed:receipt.replayed};
  }catch(error){
    if(error?.message==='incremental_operation_id_reused')fail('history_operation_reused','操作标识已用于不同内容。');
    fail('history_changed','分段历史写入未确认，请重新读取。');
  }
}
