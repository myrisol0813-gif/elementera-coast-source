import {isArchivedWindow} from '../chat-history-archive-attachments.js';
import {getWritableHistoryRehearsal,selectedHeadGate} from '../chat-history-writable.js';
import {readIncrementalTurn} from '../chat-history-incremental.js';
import { getConversation, sanitizeId } from '../chat-store.js';
import { apiModelPartnerIdentity, validateCoastIdentity, ownerIdentity } from '../coast-identity.js';
import { MemoryStoreError, bool, clip, first, iso, parseJson, run } from './memory-db.js';
import {
  MAX_SOIL_TEXT,
  MAX_SOURCE_TEXT,
  normalizeAfterthoughts,
  normalizeSoilCandidates,
} from './memory-normalize.js';
import { ensureMemorySchema } from './memory-schema.js';
import { soilSnapshotStatement } from './memory-soil-history.js';

export function soilFromRow(row) {
  return {
    conversation_id: row.conversation_id,
    current_text: row.current_text || '',
    afterthoughts: normalizeAfterthoughts(parseJson(row.afterthoughts_json, [])),
    memory_candidates: normalizeSoilCandidates(parseJson(row.memory_candidates_json, [])),
    seed_candidates: normalizeSoilCandidates(parseJson(row.seed_candidates_json, [])),
    user_portrait_candidate: parseJson(row.user_portrait_candidate_json, null),
    self_portrait_candidate: parseJson(row.self_portrait_candidate_json, null),
    manual_locked: Number(row.manual_locked || 0) === 1,
    auto_refresh_enabled: Number(row.auto_refresh_enabled ?? 1) === 1,
    organized_through_turn_id: row.organized_through_turn_id || '',
    source_assistant_id: row.source_assistant_id || '',
    actor: row.actor || 'owner',
    surface: row.surface || 'web_manual',
    model_label: row.model_label || null,
    model_nickname: row.model_nickname || null,
    symbol: row.symbol || '',
    display_author: row.display_author || '屋主',
    source_conversation_id: row.source_conversation_id || row.conversation_id,
    source_turn_id: row.source_turn_id || null,
    tool_call_id: row.tool_call_id || null,
    revision: Math.max(1, Number(row.revision || 1)),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

async function ensureSoilRow(db, conversationId) {
  await getConversation(db, conversationId);
  if(await isArchivedWindow(db,conversationId))throw new MemoryStoreError('archive_window_read_only','归档思维壤只能通过历史浏览读取。',409);
  const timestamp = Date.now();
  await run(db, `INSERT OR IGNORE INTO conversation_soils (
    conversation_id, current_text,
    afterthoughts_json, memory_candidates_json, seed_candidates_json,
    user_portrait_candidate_json, self_portrait_candidate_json,
    manual_locked, auto_refresh_enabled, revision, created_at, updated_at
  ) VALUES (?, '', '[]', '[]', '[]', 'null', 'null', 0, 1, 1, ?, ?)`, [conversationId, timestamp, timestamp]);
}

export async function readSoil(db, id) {
  await ensureMemorySchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await ensureSoilRow(db, conversationId);
  return soilFromRow(await first(db, 'SELECT * FROM conversation_soils WHERE conversation_id = ?', [conversationId]));
}

export async function writeSoil(db, id, value = {}, { automatic = false, provenance = {}, snapshotBranch = null, expectedRevision = null, expectedHistoryUpdatedAt = null, historySelection = null } = {}) {
  await ensureMemorySchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  const current = await readSoil(db, conversationId);
  const selected=await getWritableHistoryRehearsal(db,conversationId);
  let historyGate=null;
  if(automatic&&selected){
    if(!historySelection||historySelection.conversation_id!==conversationId||historySelection.token!==selected.token||historySelection.selection_epoch!==selected.selection_epoch||historySelection.target_revision!==selected.target_revision||expectedRevision===null||expectedHistoryUpdatedAt!==selected.history_updated_at||!snapshotBranch?.turn_id||!snapshotBranch?.assistant?.id)
      throw new MemoryStoreError('history_authority_unavailable','分段历史的自动整理尚未获得当前权威版本。',409);
    let turn;
    try{turn=(await readIncrementalTurn(db,selected.target_id,selected.target_revision,snapshotBranch.turn_id)).turn;}catch{throw new MemoryStoreError('reply_sequence_soil_stale','原回复已变化，未覆盖原数据。',409);}
    if(!Object.values(turn.assistant?.variantsByUserVariant||{}).flat().some(v=>v.id===snapshotBranch.assistant.id&&!v.hidden&&v.finish_reason==='stop'))throw new MemoryStoreError('reply_sequence_soil_stale','原回复已变化，未覆盖原数据。',409);
    historyGate=selectedHeadGate(selected);
  }else if(automatic){
    if(historySelection)throw new MemoryStoreError('reply_sequence_soil_stale','历史权威已变化，未覆盖原数据。',409);
    if(await first(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'"))historyGate={sql:"NOT EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND read_side='incremental_write')",args:[conversationId]};
  }
  if(expectedRevision!==null&&current.revision!==expectedRevision)
    throw new MemoryStoreError('reply_sequence_soil_stale','整理期间纸条已变化，未覆盖原数据。',409);
  if (automatic && (current.manual_locked || !current.auto_refresh_enabled)) {
    throw new MemoryStoreError('soil_locked', '整理当前对话的纸条已由屋主手动锁定。', 409);
  }
  const has = (name) => Object.prototype.hasOwnProperty.call(value, name);
  const changesContent = ['current_text', 'afterthoughts', 'memory_candidates', 'seed_candidates', 'user_portrait_candidate', 'self_portrait_candidate', 'organized_through_turn_id'].some(has);
  const next = {
    current_text: has('current_text') ? clip(value.current_text, MAX_SOIL_TEXT) : current.current_text,
    afterthoughts: has('afterthoughts') ? normalizeAfterthoughts(value.afterthoughts) : current.afterthoughts,
    memory_candidates: has('memory_candidates') ? normalizeSoilCandidates(value.memory_candidates) : current.memory_candidates,
    seed_candidates: has('seed_candidates') ? normalizeSoilCandidates(value.seed_candidates) : current.seed_candidates,
    user_portrait_candidate: has('user_portrait_candidate') ? (value.user_portrait_candidate || null) : current.user_portrait_candidate,
    self_portrait_candidate: has('self_portrait_candidate') ? (value.self_portrait_candidate || null) : current.self_portrait_candidate,
    organized_through_turn_id: has('organized_through_turn_id') ? clip(value.organized_through_turn_id, 180) : current.organized_through_turn_id,
    manual_locked: has('manual_locked') ? bool(value.manual_locked) : (!automatic && changesContent ? true : current.manual_locked),
    auto_refresh_enabled: has('auto_refresh_enabled') ? bool(value.auto_refresh_enabled) : current.auto_refresh_enabled,
  };
  const identity = provenance.identity
    ? validateCoastIdentity(provenance.identity)
    : automatic ? apiModelPartnerIdentity({
      model_label: provenance.model_label || current.model_label || '未标注模型',
      model_nickname: provenance.model_nickname,
    })
    : ownerIdentity();
  const timestamp = Date.now();
  const updateSql = `UPDATE conversation_soils SET
    current_text = ?, afterthoughts_json = ?, memory_candidates_json = ?, seed_candidates_json = ?,
    user_portrait_candidate_json = ?, self_portrait_candidate_json = ?,
    manual_locked = ?, auto_refresh_enabled = ?, organized_through_turn_id = ?, source_assistant_id = ?,
    actor = ?, surface = ?, model_label = ?, model_nickname = ?, symbol = ?, display_author = ?,
    source_conversation_id = ?, source_turn_id = ?, tool_call_id = ?,
    revision = revision + 1, updated_at = ?
    WHERE conversation_id = ?
    AND (? IS NULL OR revision = ?)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND updated_at=?))${historyGate?' AND '+historyGate.sql:''}`;
  const updateValues = [
    next.current_text,
    JSON.stringify(next.afterthoughts),
    JSON.stringify(next.memory_candidates),
    JSON.stringify(next.seed_candidates),
    JSON.stringify(next.user_portrait_candidate),
    JSON.stringify(next.self_portrait_candidate),
    next.manual_locked ? 1 : 0,
    next.auto_refresh_enabled ? 1 : 0,
    next.organized_through_turn_id,
    snapshotBranch?.assistant?.id || current.source_assistant_id || '',
    identity.actor,
    identity.surface,
    identity.model_label,
    identity.model_nickname,
    identity.symbol,
    identity.display_author,
    clip(provenance.source_conversation_id || conversationId, 200),
    clip(provenance.source_turn_id, 200) || null,
    clip(provenance.tool_call_id, 240) || null,
    timestamp,
    conversationId,
    expectedRevision,expectedRevision,
    selected&&automatic?null:expectedHistoryUpdatedAt,conversationId,selected&&automatic?null:expectedHistoryUpdatedAt,
    ...(historyGate?.args||[]),
  ];
  const snapshot = snapshotBranch ? soilSnapshotStatement(db, conversationId, snapshotBranch, {
    current_text: next.current_text,
    afterthoughts: next.afterthoughts,
    revision: current.revision + 1,
    model_label: identity.model_label || '',
    display_author: identity.display_author || '',
  }, expectedRevision!==null||historyGate?{updatedAt:timestamp,revision:current.revision+1}:null) : null;
  if (snapshot) {
    // D1 batch commits both writes, or neither.
    const results=await db.batch([db.prepare(updateSql).bind(...updateValues), snapshot]);
    if((expectedRevision!==null||historyGate)&&results[0]?.meta?.changes!==1)
      throw new MemoryStoreError('reply_sequence_soil_stale','整理期间纸条或聊天记录已变化，未覆盖原数据。',409);
  } else {
    const result=await run(db, updateSql, updateValues);
    if((expectedRevision!==null||historyGate)&&result?.meta?.changes!==1)
      throw new MemoryStoreError('reply_sequence_soil_stale','整理期间纸条或聊天记录已变化，未覆盖原数据。',409);
  }
  return readSoil(db, conversationId);
}

export async function writeSoilCurrentText(db, id, value = {}, { provenance = {} } = {}) {
  await ensureMemorySchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await ensureSoilRow(db, conversationId);
  const currentText = String(value.current_text ?? '').trim();
  if (!currentText || currentText.length > MAX_SOURCE_TEXT) {
    throw new MemoryStoreError('invalid_request', '当前对话纸条整理 current_text 必须为 1 到 12000 个字符。');
  }
  const identity = validateCoastIdentity(provenance.identity);
  const sourceConversationId = clip(
    provenance.source_conversation_id || conversationId,
    200,
  );
  const sourceTurnId = clip(provenance.source_turn_id, 200) || null;
  const toolCallId = clip(provenance.tool_call_id, 240) || null;
  const timestamp = Date.now();
  const result = await run(db, `UPDATE conversation_soils SET
    current_text = ?,
    actor = ?, surface = ?, model_label = ?, model_nickname = ?, symbol = ?, display_author = ?,
    source_conversation_id = ?, source_turn_id = ?, tool_call_id = ?,
    tool_call_ids_json = CASE
      WHEN ? IS NULL THEN tool_call_ids_json
      ELSE json_insert(tool_call_ids_json, '$[#]', ?)
    END,
    revision = revision + 1, updated_at = ?
    WHERE conversation_id = ?
      AND (? IS NULL OR NOT EXISTS (
        SELECT 1 FROM json_each(tool_call_ids_json) WHERE value = ?
      ))`, [
    currentText,
    identity.actor,
    identity.surface,
    identity.model_label,
    identity.model_nickname,
    identity.symbol,
    identity.display_author,
    sourceConversationId,
    sourceTurnId,
    toolCallId,
    toolCallId,
    toolCallId,
    timestamp,
    conversationId,
    toolCallId,
    toolCallId,
  ]);
  const soil = await readSoil(db, conversationId);
  const changes = Number(result?.meta?.changes || 0);
  const idempotent = Boolean(toolCallId && changes === 0);
  if (changes === 0 && !idempotent) {
    throw new MemoryStoreError('room_soil_write_failed', '当前对话纸条整理没有完成写入。', 500);
  }
  return { soil, idempotent };
}
