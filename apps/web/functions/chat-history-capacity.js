// Online snapshot envelope, independent of model context and attachment payloads.
export const HISTORY_LIMIT_BYTES=1800000;
export const HISTORY_WARNING_BYTES=1500000;
export const HISTORY_REPLY_HEADROOM_BYTES=32000;
export const HISTORY_CAPACITY_CODE='history_capacity';
export function historyBytes(raw){return new TextEncoder().encode(raw).length;}
export function historyCapacity(raw){
  const used_bytes=historyBytes(raw);
  return {used_bytes,limit_bytes:HISTORY_LIMIT_BYTES,warning_bytes:HISTORY_WARNING_BYTES,
    remaining_bytes:Math.max(0,HISTORY_LIMIT_BYTES-used_bytes),warning:used_bytes>=HISTORY_WARNING_BYTES};
}
export function historyCapacityMessage(used,limit=HISTORY_LIMIT_BYTES){
  return '在线窗口需要 '+used+' UTF-8 字节，安全容量为 '+limit+' 字节；未覆盖或裁剪原记录。请保留原件，换新窗口继续。';
}
export function assertHistoryCapacity(raw,headroom=0){
  const used=historyBytes(raw);
  if(used+headroom>HISTORY_LIMIT_BYTES)throw Object.assign(new Error(historyCapacityMessage(used+headroom)),{name:'HistoryCapacityError',type:HISTORY_CAPACITY_CODE,status:413});
  return raw;
}
export function isHistoryCapacityError(error){
  return error?.type===HISTORY_CAPACITY_CODE||String(error?.message||'').includes('coast_history_capacity');
}
export async function requireReplyHeadroom(db,cid){
  const row=await db.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').bind(cid).first();
  if(row?.state_json)assertHistoryCapacity(row.state_json,HISTORY_REPLY_HEADROOM_BYTES);
}
export async function installHistoryCapacityGuard(db){
  // Last-line protection for direct SQL writers, including media and restore.
  // Existing rows remain readable. No migration, pruning or alternate storage.
  for(const [operation,event] of [['insert','INSERT'],['update','UPDATE OF state_json']]){
    await db.prepare(`CREATE TRIGGER IF NOT EXISTS coast_history_capacity_${operation}_v1 BEFORE ${event} ON conversation_states
      WHEN length(CAST(NEW.state_json AS BLOB)) > ${HISTORY_LIMIT_BYTES}
      BEGIN SELECT RAISE(ABORT,'coast_history_capacity'); END`).run();
  }
}
