import { API, requestJson } from '../../core/api.js';
import {normalizeState} from '../chat-state.js';

// A server-side media tool can legitimately change only the exact reserved
// assistant variant while inference is running. Never adopt a newer revision
// just because a read succeeded: verify the rest of the snapshot is unchanged.
export function rebaseReservedMedia(baseValue,freshValue,{turnId,userId,messageId}){
  if(!baseValue?.history_revision||!freshValue?.history_revision)return null;
  const base=normalizeState(baseValue),fresh=normalizeState(freshValue);
  function locate(state){
    const turn=state.turns.find(t=>t.id===turnId);
    const index=turn?.user.variants.findIndex(v=>v.id===userId)??-1;
    if(index<0||turn.user.active!==index)return null;
    const list=turn.assistant.variantsByUserVariant[String(index)]||[];
    const matches=list.filter(v=>v.id===messageId);
    return matches.length===1?matches[0]:null;
  }
  const before=locate(base),after=locate(fresh);
  if(!after)return null;
  if(!before){
    // The tool created the slot on demand. Remove only that exact new
    // last variant for the comparison, then retain the authoritative copy.
    if(!['image_saved','sticker_saved','image_failed'].includes(after.finish_reason)||after.content)return null;
    if((after.attachments||[]).some(a=>a.image_generation?.message_id!==messageId&&a.sticker_delivery?.message_id!==messageId))return null;
    const bt=base.turns.find(t=>t.id===turnId),ft=fresh.turns.find(t=>t.id===turnId);
    const key=String(ft.user.active),list=ft.assistant.variantsByUserVariant[key];
    if(list.at(-1)?.id!==messageId||!bt)return null;
    ft.assistant.variantsByUserVariant[key]=list.slice(0,-1);
    ft.assistant.activeByUserVariant[key]=bt.assistant.activeByUserVariant[key];
    delete base.history_revision;delete fresh.history_revision;
    delete base.history_capacity;delete fresh.history_capacity;
    delete base.updated_at;delete fresh.updated_at;
    return JSON.stringify(base)===JSON.stringify(fresh)?normalizeState(freshValue):null;
  }
  if(!['image_tool_ready','sticker_tool_ready'].includes(before.finish_reason))return null;
  if(!['image_saved','sticker_saved','image_failed'].includes(after.finish_reason))return null;
  if(after.content!==before.content&&!(after.finish_reason==='image_saved'&&after.content===''))return null;
  const originals=before.attachments||[],received=after.attachments||[];
  if(['image_saved','sticker_saved'].includes(after.finish_reason)&&!received.some(a=>!originals.some(b=>b.id===a.id)))return null;
  if(originals.some(a=>!received.some(b=>JSON.stringify(b)===JSON.stringify(a))))return null;
  if(received.some(a=>!originals.some(b=>b.id===a.id)&&a.image_generation?.message_id!==messageId&&a.sticker_delivery?.message_id!==messageId))return null;
  // Only these fields are written by the reserved media lifecycle.
  for(const field of ['attachments','finish_reason','content','errorDetail','created_at']){
    if(Object.hasOwn(before,field))after[field]=before[field];else delete after[field];
  }
  delete base.history_revision;delete fresh.history_revision;
  delete base.history_capacity;delete fresh.history_capacity;
  delete base.updated_at;delete fresh.updated_at;
  if(JSON.stringify(base)!==JSON.stringify(fresh))return null;
  return normalizeState(freshValue);
}

// A failed read must retain the original revision for normal conflict recovery.
export async function readReservedMediaRebase(baseline, conversationId, identity) {
  if (!baseline?.history_revision) return null;
  try {
    const fresh = await requestJson(API.history + '?conversation_id=' + encodeURIComponent(conversationId));
    return rebaseReservedMedia(baseline, fresh.history, identity);
  } catch { return null; }
}

// An array index can be reused after a deletion or a branch change.
export function ownsVariant(history,turnId,appended){
  const turn=history?.turns?.find(t=>t.id===turnId);
  const id=turn?.assistant?.variantsByUserVariant?.[String(appended.userIndex)]?.[appended.assistantIndex]?.id;
  return Boolean(id&&id===appended.variant?.id&&turn.user?.variants?.[appended.userIndex]?.id===appended.turn?.user?.variants?.[appended.userIndex]?.id);
}
