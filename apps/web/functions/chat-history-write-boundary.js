// Shared legacy history mutation boundary. The caller's business admission
// predicates and associated receipt/media statements remain in its D1 batch.
// No authority selection or migration is enabled here.
export function prepareLegacyHistoryWrite(db, nextJson, stamp, conversationId, expectedJson, guardSql='', guardArgs=[]){
  if(typeof nextJson!=='string'||typeof expectedJson!=='string')throw new TypeError('history_snapshot_required');
  const set=stamp===null?'state_json=?':'state_json=?,updated_at=?';
  const args=stamp===null?[nextJson]:[nextJson,stamp];
  return db.prepare('UPDATE conversation_states SET '+set+' WHERE conversation_id=? AND state_json=?'+guardSql)
    .bind(...args,conversationId,expectedJson,...guardArgs);
}
