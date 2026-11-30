import {getWritableHistoryRehearsal,readSelectedProducerState,selectedHeadGate} from './chat-history-writable.js';
import {TreasureError} from './coast-vault-treasures.js';
import { ensureTreasureSchema, TREASURE_LIMITS } from './coast-vault-treasures.js';

export const LEGACY_HEART_BATCH = 12;

// Explicit, resumable and idempotent. This routine never clears historical
// favorite booleans or overwrites notes in newer treasure records.
export async function inspectLegacyHearts(db, { cursor = 0, apply = false } = {}) {
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    throw new Error('legacy_cursor_invalid');
  }
  await ensureTreasureSchema(db);
  const selectedTable=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first();
  const read = selectedTable?await db.prepare(
    "SELECT c.id AS conversation_id,CASE WHEN f.conversation_id IS NULL THEN s.state_json ELSE NULL END AS state_json,f.conversation_id AS selected_id FROM conversations c JOIN conversation_states s ON s.conversation_id=c.id LEFT JOIN coast_history_freeze_rehearsal f ON f.conversation_id=c.id AND f.read_side='incremental_write' WHERE c.user_id='owner' AND c.deleted_at IS NULL AND c.conversation_kind='chat' AND (s.state_json LIKE '%\"favorite\":true%' OR f.conversation_id IS NOT NULL) ORDER BY c.created_at ASC,c.id ASC LIMIT ? OFFSET ?"
  ).bind(LEGACY_HEART_BATCH+1,offset).all():await db.prepare(
    "SELECT c.id AS conversation_id, s.state_json FROM conversations c " +
    "JOIN conversation_states s ON s.conversation_id = c.id " +
    "WHERE c.user_id = 'owner' AND c.deleted_at IS NULL AND c.conversation_kind = 'chat' " +
    "AND s.state_json LIKE '%\"favorite\":true%' " +
    "ORDER BY c.created_at ASC, c.id ASC LIMIT ? OFFSET ?"
  ).bind(LEGACY_HEART_BATCH + 1, offset).all();
  const rows = (read?.results || []).slice(0, LEGACY_HEART_BATCH);
  let selectedBytes=32*1024*1024;
  let recognized = 0, inserted = 0, oversized = 0;
  for (const row of rows) {
    const selection=selectedTable?await getWritableHistoryRehearsal(db,row.conversation_id):null;
    if(Boolean(row.selected_id)!==Boolean(selection))throw new TreasureError('history_changed','旧红心读取期间权威已变化，请重试。',409);
    let state,fence=null;
    if(selection){
      try{state=await readSelectedProducerState(db,selection,{maxBytes:selectedBytes,maxTurns:9999});}
      catch(e){throw new TreasureError(e?.type||'history_changed',e?.type==='history_read_capacity'?'红心读取超过32 MiB或9999轮保护容量，未裁剪。':'旧红心来源未确认，请重试。',e?.status||409);}
      selectedBytes-=new TextEncoder().encode(JSON.stringify(state)).length;
      if(selectedBytes<0)throw new TreasureError('history_read_capacity','红心读取超过32 MiB保护容量，未裁剪。',413);
      fence=selectedHeadGate(selection);
    }else{
      try{state=JSON.parse(row.state_json);}catch{continue;}
      if(selectedTable)fence={sql:"EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?) AND NOT EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND read_side='incremental_write')",args:[row.conversation_id,row.state_json,row.conversation_id]};
    }
    for (const turn of state.turns || []) {
      for (const variants of Object.values(turn?.assistant?.variantsByUserVariant || {})) {
        for (const item of variants || []) {
          if (item?.favorite !== true || !item.id || typeof item.content !== 'string'||(selection&&item.hidden===true)) continue;
          recognized += 1;
          // Never silently slice away an owner's long historic heart.
          // Keep its original state untouched and report it for manual selection.
          if (item.content.length > TREASURE_LIMITS.excerpt_chars) {
            oversized += 1;
            continue;
          }
          if (!apply) continue;
          const timestamp = Date.parse(item.created_at || '') || Date.now();
          const response = await db.prepare(
            'INSERT OR IGNORE INTO coast_vault_treasures ' +
            '(id,source_key,kind,conversation_id,turn_id,message_id,source_id,role,excerpt,selections_json,notes,created_at,updated_at) ' +
            (fence?'SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE '+fence.sql:'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          ).bind('treasure_' + crypto.randomUUID(), 'text:' + row.conversation_id + ':' + item.id, 'text',
            row.conversation_id, turn.id, item.id, item.id, 'assistant',
            item.content, '[]', '', timestamp, timestamp,...(fence?.args||[])).run();
          if(fence&&!await db.prepare('SELECT 1 WHERE '+fence.sql).bind(...fence.args).first())throw new TreasureError('history_changed','旧红心来源已变化，请重新扫描；已确认的收藏不会重复写入。',409);
          inserted += Number(response?.meta?.changes) || 0;
        }
      }
    }
    if(fence&&!await db.prepare('SELECT 1 WHERE '+fence.sql).bind(...fence.args).first())throw new TreasureError('history_changed','旧红心来源已变化，请重新扫描。',409);
  }
  return {
    dry_run: !apply, recognized, inserted, oversized,
    next_cursor: (read?.results || []).length > LEGACY_HEART_BATCH
      ? String(offset + LEGACY_HEART_BATCH) : null,
    note: '只补充完整可保存的旧红心；超长原文保留在旧窗口中并计入 oversized，不静默截断。不会清除旧红心或覆盖备注。',
  };
}
