import {getWritableHistoryRehearsal,selectedHeadGate} from './chat-history-writable.js';
import {readIncrementalTurn} from './chat-history-incremental.js';
import { attachmentOrigin } from './attachment-origin.js';
import { ensureChatSchema, getConversation, readConversationState } from './chat-store.js';
import { ensureChatAttachmentSchema } from './chat-attachments.js';
import { ensureVoiceSchema } from './voice-clips.js';
import { ensureMemorySchema } from './memory-store.js';
import { ensureMediaLabelSchema } from './coast-vault-media-labels.js';

export const TREASURE_LIMITS = Object.freeze({
  note_chars: 1200, result_page: 40, excerpt_chars: 12000, paragraphs_per_item: 40,
});

export class TreasureError extends Error {
  constructor(type, message, status = 400) {
    super(message);
    this.type = type;
    this.status = status;
  }
}

function validId(value, label) {
  const id = String(value || '').trim();
  if (!id || id.length > 160 || !/^[a-zA-Z0-9_:.-]+$/.test(id)) {
    throw new TreasureError('invalid_' + label, '找不到对应的收藏来源。');
  }
  return id;
}

function like(value) {
  return '%' + String(value).replace(/[!%_]/g, (ch) => '!' + ch) + '%';
}

async function initialize(db) {
  await ensureChatSchema(db);
  await db.prepare(
    'CREATE TABLE IF NOT EXISTS coast_vault_treasures (' +
    'id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, ' +
    'conversation_id TEXT NOT NULL, turn_id TEXT, message_id TEXT, source_id TEXT NOT NULL, ' +
    'role TEXT, excerpt TEXT NOT NULL, selections_json TEXT NOT NULL, notes TEXT NOT NULL, ' +
    'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)'
  ).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_coast_vault_treasures_time ON coast_vault_treasures(updated_at DESC)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_coast_vault_treasures_conversation ON coast_vault_treasures(conversation_id)').run();
}

export function selectTreasureParagraphs(text, requested) {
  if (requested == null) return { excerpt: text, indices: [] };
  const pieces = String(text).split(/\n\s*\n/);
  if (!Array.isArray(requested) || !requested.length || requested.length > TREASURE_LIMITS.paragraphs_per_item) {
    throw new TreasureError('invalid_selection', '请至少选中一个有效自然段。');
  }
  const indices = [...new Set(requested)];
  if (indices.length !== requested.length || indices.some(i =>
    !Number.isInteger(i) || i < 0 || i >= pieces.length)) {
    throw new TreasureError('invalid_selection', '段落序号与原文不匹配。');
  }
  indices.sort((a, b) => a - b);
  return { excerpt: indices.map(i => pieces[i]).join('\n\n'), indices };
}

function findMessage(state, id) {
  for (const turn of state.turns || []) {
    for (const user of turn.user?.variants || []) {
      if (user.id === id && !user.hidden) return { turn, variant: user, role: 'user' };
    }
    for (const list of Object.values(turn.assistant?.variantsByUserVariant || {})) {
      for (const assistant of list || []) {
        if (assistant.id === id) return { turn, variant: assistant, role: 'assistant' };
      }
    }
  }
  return null;
}

function shape(row) {
  return {
    id: row.id, kind: row.kind, conversation_id: row.conversation_id,
    turn_id: row.turn_id, message_id: row.message_id, source_id: row.source_id,
    role: row.role, excerpt: row.excerpt,
    paragraph_indices: JSON.parse(row.selections_json || '[]'),
    notes: row.notes, display_name: row.display_name || '', created_at: row.created_at, updated_at: row.updated_at,
  };
}

export async function listTreasures(db, { kind = 'all', q = '', cursor = 0, conversation_id = '', turn_id = '' } = {}) {
  await initialize(db);
  await ensureMediaLabelSchema(db);
  const type = String(kind || 'all');
  if (!['all', 'text', 'soil', 'audio', 'image', 'file'].includes(type)) {
    throw new TreasureError('invalid_kind', '收藏分类无效。');
  }
  const query = String(q || '').trim();
  if (query.length > 100) throw new TreasureError('invalid_query', '搜索词不能超过 100 字。');
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    throw new TreasureError('invalid_cursor', '收藏翻页位置无效。');
  }
  const conversationId = conversation_id ? validId(conversation_id, 'conversation') : '';
  const turnId = turn_id ? validId(turn_id, 'turn') : '';
  const result = await db.prepare(
    "SELECT t.*, labels.display_name AS display_name FROM coast_vault_treasures t JOIN conversations c ON c.id = t.conversation_id " +
    "LEFT JOIN coast_vault_media_labels labels ON labels.source_key = t.source_key " +
    "WHERE c.user_id = 'owner' AND c.deleted_at IS NULL AND c.conversation_kind = 'chat' " +
    "AND (? = 'all' OR t.kind = ?) " +
    "AND (? = '' OR t.conversation_id = ?) AND (? = '' OR t.turn_id = ?) " +
    "AND (t.excerpt LIKE ? ESCAPE '!' OR t.notes LIKE ? ESCAPE '!' OR COALESCE(labels.display_name, '') LIKE ? ESCAPE '!') " +
    "ORDER BY t.updated_at DESC, t.id DESC LIMIT ? OFFSET ?"
  ).bind(type, type, conversationId, conversationId, turnId, turnId,
    like(query), like(query), like(query), TREASURE_LIMITS.result_page + 1, offset).all();
  const rows = result?.results || [];
  return {
    items: rows.slice(0, TREASURE_LIMITS.result_page).map(shape),
    next_cursor: rows.length > TREASURE_LIMITS.result_page ? String(offset + TREASURE_LIMITS.result_page) : null,
    limits: TREASURE_LIMITS,
  };
}

async function selectedSourceTurn(db,selection,turnId){
  if(!turnId)return {turns:[]};
  const live=await db.prepare('SELECT 1 FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=? AND deleted=0').bind(selection.target_id,turnId).first();
  if(!live)return {turns:[]};
  try{return {turns:[(await readIncrementalTurn(db,selection.target_id,selection.target_revision,turnId)).turn]};}
  catch{throw new TreasureError('source_changed','收藏来源版本已变化，请重新读取。',409);}
}
export async function resolveTreasureSource(db, input = {}, authority=undefined) {
  await initialize(db);
  const conversationId = validId(input.conversation_id, 'conversation');
  const sourceId = validId(input.source_id || input.message_id, 'source');
  const kind = String(input.kind || '');
  if (!['text', 'soil', 'audio', 'image', 'file'].includes(kind)) {
    throw new TreasureError('invalid_kind', '暂不支持该收藏类型。');
  }
  await getConversation(db, conversationId);
  const selection=authority===undefined?await getWritableHistoryRehearsal(db,conversationId):authority;
  const notes = String(input.notes || '').trim();
  if (notes.length > TREASURE_LIMITS.note_chars) throw new TreasureError('notes_too_long', '备注最多 1200 字。');
  let messageId = null, turnId = null, role = null, excerpt = '', indices = [];
  if (kind === 'text') {
    const identity=selection?await db.prepare('SELECT turn_id FROM coast_history_inc_message_ids WHERE conversation_id=? AND message_id=?').bind(selection.target_id,sourceId).first():null;
    const state=selection?await selectedSourceTurn(db,selection,identity?.turn_id):await readConversationState(db,conversationId);
    const found = findMessage(state, sourceId);
    if (!found || (selection&&found.variant.hidden===true)) throw new TreasureError('source_not_found', '这条聊天原文已不存在。', 404);
    const selected = selectTreasureParagraphs(found.variant.content, input.paragraph_indices);
    excerpt = selected.excerpt;
    indices = selected.indices;
    messageId = sourceId;
    turnId = found.turn.id;
    role = found.role;
  } else if (kind === 'soil') {
    await ensureMemorySchema(db);
    const row = await db.prepare(
      'SELECT conversation_id, turn_id, assistant_message_id, current_text, afterthoughts_json ' +
      'FROM conversation_soil_snapshots WHERE conversation_id = ? AND assistant_message_id = ?'
    ).bind(conversationId, sourceId).first();
    if (!row) throw new TreasureError('source_not_found', '这一轮原位思维壤已不存在。', 404);
    let thoughts = [];
    try { thoughts = JSON.parse(row.afterthoughts_json || '[]'); } catch { /* invalid legacy layer */ }
    const sections = [row.current_text, ...(Array.isArray(thoughts) ? thoughts : [])]
      .flatMap(item => String(item || '').split(/\n\s*\n/))
      .map(item => item.trim()).filter(Boolean);
    if (!sections.length) throw new TreasureError('source_empty', '这一层思维壤没有可珍藏的正文。', 409);
    const selected = selectTreasureParagraphs(sections.join('\n\n'), input.paragraph_indices);
    excerpt = selected.excerpt;
    indices = selected.indices;
    messageId = row.assistant_message_id;
    turnId = row.turn_id;
    role = 'assistant';
  } else if (kind === 'audio') {
    await ensureVoiceSchema(db);
    const row = await db.prepare(
      'SELECT id, turn_id, message_id, text FROM coast_voice_clips WHERE id = ? AND conversation_id = ?'
    ).bind(sourceId, conversationId).first();
    if (!row) throw new TreasureError('source_not_found', '这段已生成语音不存在，未重新生成。', 404);
    excerpt = row.text || '';
    turnId = row.turn_id;
    messageId = row.message_id;
    role = 'assistant';
  } else {
    await ensureChatAttachmentSchema(db);
    const row = await db.prepare(
      'SELECT id, turn_id, name, kind, mime, size FROM chat_attachments WHERE id = ? AND conversation_id = ?'
    ).bind(sourceId, conversationId).first();
    if (!row || row.kind !== kind) throw new TreasureError('source_not_found', '这份图片或附件已不存在。', 404);
    excerpt = row.name || '';
    turnId = row.turn_id;
    const origin=attachmentOrigin(selection?await selectedSourceTurn(db,selection,row.turn_id):await readConversationState(db,conversationId),row);
    if(selection&&row.turn_id&&(!origin.role||!origin.messageId))throw new TreasureError('source_not_found','当前历史无法唯一确认原件的消息来源。',409);
    if(origin.status==='ambiguous')throw new TreasureError('source_ambiguous','同一原件关联了不同发送者，不能猜测收藏来源。',409);
    // Legacy human attachment favorites stored no message ID. Keep restore
    // compatibility while giving new assistant originals their exact variant.
    role=String(row.id).startsWith('att_dream_')&&row.turn_id==null?'assistant':origin.role || 'user';
    messageId=origin.role==='assistant'?origin.messageId:null;
    if(origin.role==='assistant'&&!messageId)throw new TreasureError('source_ambiguous','无法唯一确认助手图片所属消息。',409);
  }
  if (excerpt.length > TREASURE_LIMITS.excerpt_chars) {
    throw new TreasureError('excerpt_too_long', '单条摘录最多 12000 字。');
  }
  // A provider/imported message ID may recur in another conversation.
  // Tie the unique favorite to its owner conversation, not just the message.
  const sourceKey = kind + ':' + conversationId + ':' + sourceId;
  if(selection){const gate=selectedHeadGate(selection);if(!await db.prepare('SELECT 1 WHERE '+gate.sql).bind(...gate.args).first())throw new TreasureError('source_changed','收藏来源版本已变化，请重新读取。',409);}
  return {sourceKey,kind,conversationId,turnId,messageId,sourceId,role,excerpt,indices,notes};
}

export async function saveTreasure(db,input={}){
  const cid=validId(input.conversation_id,'conversation');
  const selection=await getWritableHistoryRehearsal(db,cid);
  const {sourceKey,kind,conversationId,turnId,messageId,sourceId,role,excerpt,indices,notes}=await resolveTreasureSource(db,input,selection);
  const hasSelection=!!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'").first();
  const fence=selection?selectedHeadGate(selection):hasSelection?{sql:"NOT EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=? AND read_side='incremental_write')",args:[cid]}:null;
  const now = Date.now();
  const id = 'treasure_' + crypto.randomUUID();
  // The original may be attached to a formal autonomous message between the
  // read above and this write. Require the exact source binding at insertion.
  const autonomousImage=kind==='image'&&sourceId.startsWith('att_dream_');
  const autonomousVoice=kind==='audio'&&sourceId.startsWith('voice_dream_');
  const guard=autonomousImage?" WHERE EXISTS(SELECT 1 FROM chat_attachments WHERE id=? AND conversation_id=? AND turn_id IS ?)":autonomousVoice?" WHERE EXISTS(SELECT 1 FROM coast_voice_clips WHERE id=? AND conversation_id=? AND turn_id IS ? AND message_id IS ?)":" WHERE 1";
  const resultWrite=await db.prepare(
    'INSERT INTO coast_vault_treasures (id,source_key,kind,conversation_id,turn_id,message_id,source_id,role,excerpt,selections_json,notes,created_at,updated_at) ' +
    'SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?'+guard+(fence?' AND '+fence.sql:'')+' ON CONFLICT(source_key) DO UPDATE SET ' +
    'turn_id = excluded.turn_id, message_id = excluded.message_id, role = excluded.role, excerpt = excluded.excerpt, selections_json = excluded.selections_json, notes = excluded.notes, updated_at = excluded.updated_at'
  ).bind(id, sourceKey, kind, conversationId, turnId, messageId, sourceId, role,
    excerpt, JSON.stringify(indices), notes, now, now,...(autonomousImage?[sourceId,conversationId,turnId]:autonomousVoice?[sourceId,conversationId,turnId,messageId]:[]),...(fence?.args||[])).run();
  if(!resultWrite.meta?.changes)throw new TreasureError('source_changed','原件刚刚关联到正式消息，请刷新后重新收藏。',409);
  const result = await db.prepare('SELECT * FROM coast_vault_treasures WHERE source_key = ?').bind(sourceKey).first();
  return shape(result);
}

export async function updateTreasure(db, id, { notes } = {}) {
  await initialize(db);
  const key = validId(id, 'treasure');
  if (typeof notes !== 'string' || notes.length > TREASURE_LIMITS.note_chars) {
    throw new TreasureError('invalid_notes', '备注最多 1200 字。');
  }
  const changed = await db.prepare(
    "UPDATE coast_vault_treasures SET notes = ?, updated_at = ? WHERE id = ? " +
    "AND conversation_id IN (SELECT id FROM conversations WHERE user_id = 'owner' " +
    "AND deleted_at IS NULL AND conversation_kind = 'chat')"
  ).bind(notes, Date.now(), key).run();
  if (!changed?.meta?.changes) throw new TreasureError('not_found', '收藏不存在。', 404);
  return shape(await db.prepare('SELECT * FROM coast_vault_treasures WHERE id = ?').bind(key).first());
}

export async function removeTreasure(db, id) {
  await initialize(db);
  const key = validId(id, 'treasure');
  const response = await db.prepare(
    "DELETE FROM coast_vault_treasures WHERE id = ? " +
    "AND conversation_id IN (SELECT id FROM conversations WHERE user_id = 'owner' " +
    "AND deleted_at IS NULL AND conversation_kind = 'chat')"
  ).bind(key).run();
  return { removed: Boolean(response?.meta?.changes), media_deleted: false };
}

export const ensureTreasureSchema = initialize;
