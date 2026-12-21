// Internal SQL capability only. Never read a sequence ID from an untrusted
// manual media request. A settled/uncertain group cannot perform more writes.
export function replyMediaGuard({conversationId,turnId,userId,messageId,sequenceId=null,singleClaim=null}){
  if(sequenceId!==null)return {
    sql:"EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND turn_id=? AND user_variant_id=? AND sequence_id=? AND status='running' AND pending_id=? AND pending_state='claimed')",
    args:[conversationId,turnId,userId,sequenceId,messageId]
  };
  return {
    sql:"NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')"+(singleClaim?" AND EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=? AND claim_id=?)":""),
    args:singleClaim?[conversationId,conversationId,singleClaim]:[conversationId]
  };
}
export async function canUseReplyMedia(db,identity){
  const guard=replyMediaGuard(identity);
  const row=await db.prepare('SELECT 1 AS allowed WHERE '+guard.sql).bind(...guard.args).first();
  return row?.allowed===1;
}

// Fingerprint the actual user branch and its existing alternatives. The
// current reply ID is omitted so image and sticker tools can share one slot.
export function mediaBranchKey(turn,messageId){
  if(!turn)return null;
  const i=turn.user.active,user=turn.user.variants[i];
  if(!user||user.hidden)return null;
  return JSON.stringify([user,(turn.assistant.variantsByUserVariant[String(i)]||[]).filter(v=>v.id!==messageId)]);
}
export function mediaTarget(state,turnId,messageId,{lazy=false}={}){
  const turn=state.turns.find(t=>t.id===turnId),i=turn?.user?.active,user=turn?.user?.variants?.[i];
  if(!user||user.hidden||!messageId)return null;
  const list=turn.assistant.variantsByUserVariant[String(i)]||[],v=list.find(x=>x.id===messageId);
  if(v)return !v.hidden&&['sticker_tool_ready','sticker_saved','image_tool_ready','image_saved'].includes(v.finish_reason)?{uid:user.id,v,key:mediaBranchKey(turn,messageId)}:null;
  if(!lazy||list.length>=20||state.turns.some(t=>[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()].some(x=>x.id===messageId)))return null;
  return {uid:user.id,v:null,key:mediaBranchKey(turn,messageId)};
}
