import {getWritableHistoryRehearsal,readSelectedProducerState,publishSelectedProducerTurn} from './chat-history-writable.js';
import {prepareLegacyHistoryWrite} from './chat-history-write-boundary.js';
import { recoverImageTasks, protectImageHistory } from './image-task-recovery.js';
import { protectReplyGroupHistory, recoverStaleReplyRuns, isReplyRunActive } from './chat-reply-run.js';
import { ensureChatSchema as ensureSchema } from './chat-schema.js';
import { sanitizeFurnitureRuns } from './tool-furniture-summary.js';

const USER_ID = 'owner';
const MAX_CONTENT = 12000;
const MAX_AVATAR = 500 * 1024;
const MAX_DESK_SLIP_JSON = 256000;
const MAX_TURNS = 400;
const DEFAULT_TITLES = new Set(['', '新聊天', '未命名对话', '主聊天']);
const ROOM_TYPES = new Set(['main', 'radio', 'lighthouse']);
const MESSAGE_SOURCES = new Set(['owner_web', 'official_mcp', 'rikkahub']);
const GENERATION_SOURCES = new Set(['chat', 'landing', 'relay', 'radio', 'lighthouse', 'other', 'dream_tide']);
export const REALITY_CONTEXT_FIELDS = Object.freeze([
  'date', 'time', 'battery', 'weather', 'location', 'recent_app', 'app_usage', 'calendar', 'steps',
]);
const REALITY_CONTEXT_FIELD_SET = new Set(REALITY_CONTEXT_FIELDS);

export class ChatStoreError extends Error {
  constructor(type, message, status = 400) {
    super(message);
    this.name = 'ChatStoreError';
    this.type = type;
    this.status = status;
  }
}

export function hasChatDatabase(env) {
  return Boolean(env?.COAST_CHAT_DB && typeof env.COAST_CHAT_DB.prepare === 'function');
}

export function sanitizeId(value, fallback = 'id') {
  const clean = String(value || '').replace(/[^\w:.-]/g, '_').slice(0, 160);
  return clean || `${fallback}_${crypto.randomUUID()}`;
}

export function normalizeRoomType(value, fallback = 'main') {
  const clean = String(value || fallback).trim();
  if (!ROOM_TYPES.has(clean)) throw new ChatStoreError('invalid_room_type', '聊天窗口类型无效。', 400);
  return clean;
}

export function sanitizeTitle(value, fallback = '新聊天') {
  const clean = String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["“”'。.!！?？]+$/g, '')
    .trim()
    .slice(0, 40);
  return clean || fallback;
}

export function isDefaultTitle(value) {
  return DEFAULT_TITLES.has(String(value || '').trim());
}

function nowMs() {
  return Date.now();
}

function iso(value) {
  const timestamp = Number(value || 0);
  return Number.isFinite(timestamp) && timestamp > 0
    ? new Date(timestamp).toISOString()
    : new Date().toISOString();
}

function clip(value, max = MAX_CONTENT) {
  return String(value ?? '').slice(0, max);
}

function clamp(value, length) {
  return length < 1 ? 0 : Math.min(Math.max(0, Number(value) || 0), length - 1);
}


 // Generated-image provenance belongs to the exact assistant variant reference.
function normalizeImageGeneration(value, assistantId) {
  const model = /^[a-z0-9][a-z0-9_.-]{0,79}\/[a-z0-9][a-z0-9_.-]{0,119}(?::free)?$/i;
  if (!assistantId || !value || typeof value !== 'object' || Array.isArray(value) ||
      value.message_id !== assistantId || value.provider !== 'openrouter' ||
      typeof value.requested_model !== 'string' || !model.test(value.requested_model) ||
      typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 4000) return null;
  const out = {message_id:assistantId,provider:'openrouter',requested_model:value.requested_model,prompt:value.prompt};
  if (typeof value.reported_model === 'string' && model.test(value.reported_model)) out.reported_model=value.reported_model;
  if (typeof value.cost_usd === 'number' && Number.isFinite(value.cost_usd) && value.cost_usd>=0) out.cost_usd=value.cost_usd;
  return out;
}

function normalizeAttachments(value, assistantId) {
  return (Array.isArray(value) ? value : []).slice(0, 12).map((item) => {
    const id = sanitizeId(item?.id || '', 'attachment');
    const type = item?.type === 'image' ? 'image' : 'file';
    const name = clip(item?.name || '附件', 180).replace(/[\r\n\t]+/g, ' ').trim();
    const mime = clip(item?.mime || 'application/octet-stream', 120).trim();
    const size = Math.max(0, Math.trunc(Number(item?.size) || 0));
    const storageKey = clip(item?.storage_key || '', 220).trim();
    const createdAt = typeof item?.created_at === 'string' ? item.created_at : new Date().toISOString();
    if (!item?.id || !name || !storageKey) return null;
    const imageGeneration=type==='image'?normalizeImageGeneration(item.image_generation,assistantId):null;
    const sticker=item?.sticker_delivery;
    const stickerDelivery=type==='image'&&assistantId&&sticker?.message_id===assistantId&&typeof sticker.sticker_id==='string'&&/^sticker_[A-Za-z0-9_.:-]{1,152}$/.test(sticker.sticker_id)
      ?{message_id:assistantId,sticker_id:sticker.sticker_id}:null;
    return { id, type, name, mime, size, storage_key: storageKey, created_at: createdAt, ...(imageGeneration?{image_generation:imageGeneration}:{}), ...(stickerDelivery?{sticker_delivery:stickerDelivery}:{}) };
  }).filter(Boolean);
}

function normalizeUsage(value, allowPartial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const required = ['prompt_tokens', 'completion_tokens', 'total_tokens'];
  const counts = [...required, 'reasoning_tokens', 'cached_tokens', 'cache_write_tokens'];
  const out = {};
  for (const key of counts) {
    const n = value[key];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[key] = Math.trunc(n);
  }
  if (!allowPartial && !required.every(key => key in out)) return null;
  for (const key of ['cache_discount', 'cost']) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}

// Local echoes travel with the variant; only explicitly supported, redacted metadata fields.
function normalizePortableEcho(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  const redact = s => s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-|or-v1-)[A-Za-z0-9_-]{8,}/gi, '[REDACTED]')
    .replace(/bce-v3\/[A-Za-z0-9_./-]+/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]');
  for (const [key, limit] of Object.entries({provider:180, requested_model:180, resolved_model:180,
    reasoning_text:16000, reasoning_summary:8000, finish_reason:120, native_finish_reason:120})) {
    if (typeof value[key] === 'string' && value[key]) out[key] = redact(value[key]).slice(0, limit);
  }
  if (Object.keys(out).length === 0) return null;
  out.reasoning_status = out.reasoning_text || out.reasoning_summary ? 'returned' : 'not_returned';
  if (typeof value.is_stream === 'boolean') out.is_stream = value.is_stream;
  if (value.request && typeof value.request === 'object') {
    const req = {};
    if (typeof value.request.max_tokens === 'number' && Number.isSafeInteger(value.request.max_tokens) && value.request.max_tokens > 0) req.max_tokens = value.request.max_tokens;
    if (typeof value.request.stream === 'boolean') req.stream = value.request.stream;
    if (Object.keys(req).length) out.request = req;
  }
  return out;
}

export function normalizeContextSettings(value = {}) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const fields = [...new Set((Array.isArray(raw.reality_fields) ? raw.reality_fields : [])
    .map((item) => String(item || '').trim())
    .filter((item) => REALITY_CONTEXT_FIELD_SET.has(item)))];
  const weatherCity = clip(raw.weather_city, 80).replace(/[\r\n\t]+/g, ' ').trim();
  return {
    reality_enabled: raw.reality_enabled === true,
    reality_fields: fields,
    short_reply_mode: raw.short_reply_mode === true,
    ...(raw.dream_readback_enabled === true ? { dream_readback_enabled: true } : {}),
    ...(raw.segmented_bubbles === true ? { segmented_bubbles: true } : {}),
    ...(Number.isSafeInteger(raw.sticker_display_size) && raw.sticker_display_size >= 64 && raw.sticker_display_size <= 256 ? { sticker_display_size: raw.sticker_display_size } : {}),
    ...(typeof raw.workbench_prompt === 'string' ? { workbench_prompt: raw.workbench_prompt.slice(0, 4000) } : {}),
    ...(raw.cross_window_auto === true ? { cross_window_auto: true } : {}),
    ...(raw.local_model_tools_enabled === true ? { local_model_tools_enabled: true } : {}),
    ...(raw.local_model_write_enabled === true ? { local_model_write_enabled: true } : {}),
    ...(raw.sticker_send_enabled === true ? { sticker_send_enabled: true } : {}),
    ...(raw.sticker_add_enabled === true ? { sticker_add_enabled: true } : {}),
    ...(raw.reply_sequence_enabled === true ? { reply_sequence_enabled: true } : {}),
    ...(Number.isSafeInteger(raw.reply_sequence_max_messages) && raw.reply_sequence_max_messages >= 1 && raw.reply_sequence_max_messages <= 20 ? { reply_sequence_max_messages: raw.reply_sequence_max_messages } : {}),
    ...(Number.isSafeInteger(raw.reply_sequence_tool_budget) && raw.reply_sequence_tool_budget >= 0 && raw.reply_sequence_tool_budget <= 128 ? { reply_sequence_tool_budget: raw.reply_sequence_tool_budget } : {}),
    ...(Number.isSafeInteger(raw.reply_sequence_token_budget) && raw.reply_sequence_token_budget >= 1 && raw.reply_sequence_token_budget <= 1000000 ? { reply_sequence_token_budget: raw.reply_sequence_token_budget } : {}),
    weather_city: weatherCity,
  };
}

function normalizeDeskSlip(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const encoded = JSON.stringify(value);
    if (!encoded || encoded.length > MAX_DESK_SLIP_JSON) return null;
    return JSON.parse(encoded);
  } catch {
    return null;
  }
}

async function run(db, sql, params = []) {
  return db.prepare(sql).bind(...params).run();
}

async function first(db, sql, params = []) {
  return db.prepare(sql).bind(...params).first();
}

async function all(db, sql, params = []) {
  const result = await db.prepare(sql).bind(...params).all();
  return result?.results || [];
}

export async function ensureChatSchema(db) {
  return ensureSchema(db, normalizeState);
}

function conversationFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title || '新聊天',
    room_type: normalizeRoomType(row.room_type || 'main'),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    deleted_at: row.deleted_at ? iso(row.deleted_at) : null,
    title_manual: Number(row.title_manual || 0) === 1,
    title_generated_at: row.title_generated_at ? iso(row.title_generated_at) : null,
    title_model_id: row.title_model_id || null,
    source: String(row.source || 'coast').trim() || 'coast',
    source_window_id: row.source_window_id || null,
  };
}

function normalizeVariant(value = {}, prefix = 'variant') {
  if (typeof value?.content !== 'string') return null;
  const errorDetail = String(value.errorDetail || '')
    .split('\n')
    .filter((line) => !/^history sync:/i.test(line.trim()))
    .join('\n')
    .trim()
    .slice(0, MAX_CONTENT);
  const finishReason = String(value.finish_reason || '').trim().slice(0, 80);
  const modelId = String(value.model_id || '').trim().slice(0, 180);
  const modelEcho = prefix.startsWith("user") ? null : normalizePortableEcho(value.model_echo);
  const usage = normalizeUsage(value.usage, !!modelEcho);
  const generationSource = GENERATION_SOURCES.has(value.generation_source) ? value.generation_source : '';
  const dogtalkSnapshotId = value.dogtalk_snapshot_id
    ? sanitizeId(value.dogtalk_snapshot_id, 'dogtalk_snapshot')
    : '';
  const messageSource = MESSAGE_SOURCES.has(value.message_source) ? value.message_source : '';
  const displayAuthor = clip(value.display_author, 180).trim();
  const sourceModelLabel = clip(value.source_model_label || value.model_label, 180).trim();
  const furnitureRuns = sanitizeFurnitureRuns(value.furniture_runs);
  const attachments = normalizeAttachments(value.attachments, prefix.startsWith('assistant') ? value.id : null);
  const voiceIds=generationSource==='dream_tide'&&prefix.startsWith('assistant')&&Array.isArray(value.voice_ids)?[...new Set(value.voice_ids.filter(id=>typeof id==='string'&&/^voice_dream_[A-Za-z0-9_.:-]{1,148}$/.test(id)))].slice(0,12):[];
  const deskSlip = normalizeDeskSlip(value.desk_slip);
  const seq=value.reply_sequence;
  const sequence=prefix.startsWith('assistant')&&seq&&typeof seq.id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(seq.id)&&Number.isInteger(seq.index)&&seq.index>=0&&seq.index<20?{id:seq.id,index:seq.index}:null;
  return {
    id: sanitizeId(value.id || crypto.randomUUID(), prefix),
    content: String(value.content),
    created_at: typeof value.created_at === 'string' ? value.created_at : new Date().toISOString(),
    liked: Boolean(value.liked),
    favorite: Boolean(value.favorite),
    ...(value.hidden === true ? { hidden: true } : {}),
    ...(value.input_type === 'landing_letter' ? { input_type: 'landing_letter' } : {}),
    ...(modelId ? { model_id: modelId } : {}),
    ...(usage ? { usage } : {}),
    ...(modelEcho ? { model_echo: modelEcho } : {}),
    ...(finishReason ? { finish_reason: finishReason } : {}),
    ...(sequence ? { reply_sequence: sequence } : {}),
    ...(generationSource ? { generation_source: generationSource } : {}),
    ...(dogtalkSnapshotId ? { dogtalk_snapshot_id: dogtalkSnapshotId } : {}),
    ...(messageSource ? { message_source: messageSource } : {}),
    ...(displayAuthor ? { display_author: displayAuthor } : {}),
    ...(sourceModelLabel ? { source_model_label: sourceModelLabel } : {}),
    ...(furnitureRuns.length ? { furniture_runs: furnitureRuns } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(voiceIds.length ? { voice_ids:voiceIds } : {}),
    ...(deskSlip ? { desk_slip: deskSlip, ...(value.archive_retained_desk_slip === true ? { archive_retained_desk_slip: true } : {}) } : {}),
    ...(errorDetail ? { errorDetail } : {}),
  };
}

function normalizeTurn(value = {}) {
  const userVariants = (Array.isArray(value?.user?.variants) ? value.user.variants : [])
    .map((variant) => normalizeVariant(variant, 'user_variant'))
    .filter(Boolean);
  const branchCount = Math.max(1, userVariants.length);
  const variantsByUserVariant = {};
  const activeByUserVariant = {};

  for (let index = 0; index < branchCount; index += 1) {
    const key = String(index);
    const assistants = Array.isArray(value?.assistant?.variantsByUserVariant?.[key])
      ? value.assistant.variantsByUserVariant[key]
      : [];
    variantsByUserVariant[key] = assistants
      .map((variant) => normalizeVariant(variant, 'assistant_variant'))
      .filter(Boolean);
    activeByUserVariant[key] = clamp(
      value?.assistant?.activeByUserVariant?.[key],
      variantsByUserVariant[key].length || 1,
    );
  }

  const wakeActivityId = typeof value.wake_activity_id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value.wake_activity_id) ? value.wake_activity_id : '';
  const turnType = value.turn_type === 'landing' ? 'landing' : value.turn_type === 'dream_tide' && !userVariants.length && wakeActivityId ? 'dream_tide' : '';
  const modelId = turnType ? clip(value.model_id, 180) : '';
  return {
    id: sanitizeId(value.id || crypto.randomUUID(), 'turn'),
    ...(turnType ? { turn_type: turnType, model_id: modelId } : {}),
    ...(turnType === 'dream_tide' ? { wake_activity_id: wakeActivityId } : {}),
    user: {
      active: clamp(value?.user?.active, userVariants.length || 1),
      variants: userVariants,
    },
    assistant: { activeByUserVariant, variantsByUserVariant },
  };
}

function keepCurrentDeskSlip(turns) {
  let current = null;
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex];
    const userIndex = clamp(turn?.user?.active, turn?.user?.variants?.length || 1);
    const key = String(userIndex);
    const assistants = turn?.assistant?.variantsByUserVariant?.[key] || [];
    if (!assistants.length) continue;
    const assistantIndex = clamp(turn?.assistant?.activeByUserVariant?.[key], assistants.length || 1);
    current = assistants[assistantIndex] || null;
    break;
  }
  for (const turn of turns) {
    for (const assistants of Object.values(turn?.assistant?.variantsByUserVariant || {})) {
      for (const variant of assistants) {
        if (variant !== current && variant.archive_retained_desk_slip !== true) delete variant.desk_slip;
      }
    }
  }
}

export function normalizeState(value = {}) {
  const raw = value?.history || value || {};
  const turns = (Array.isArray(raw.turns) ? raw.turns : [])
    .map(normalizeTurn)
    .filter((turn) => turn.user.variants.length || Object.values(turn.assistant.variantsByUserVariant).some((list) => list.length));
  keepCurrentDeskSlip(turns);
  return {
    version: 4,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
    context_settings: normalizeContextSettings(raw.context_settings),
    turns,
  };
}

function normalizeStringList(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').map((item) => item.slice(0, 180)).slice(0, 60)
    : [];
}

export function normalizeProfile(value = {}) {
  const avatar = clip(value.assistant_avatar_dataurl ?? value.assistantAvatarDataUrl ?? '', MAX_AVATAR + 1);
  if (avatar.length > MAX_AVATAR) {
    throw new ChatStoreError('profile_avatar_too_large', '头像数据过大，未写入服务器。', 413);
  }
  const modelBox = value.model_box || value.modelBox || {};
  return {
    assistant_avatar_dataurl: avatar,
    current_chat_model: clip(value.current_chat_model ?? value.currentChatModel ?? '', 180),
    current_image_model: clip(value.current_image_model ?? value.currentImageModel ?? '', 180),
    model_box: {
      chat: normalizeStringList(modelBox.chat),
      free: normalizeStringList(modelBox.free),
      image: normalizeStringList(modelBox.image),
    },
  };
}

function emptyProfile() {
  return {
    assistant_avatar_dataurl: '',
    current_chat_model: '',
    current_image_model: '',
    model_box: { chat: [], free: [], image: [] },
  };
}

export async function readProfile(db) {
  await ensureChatSchema(db);
  const row = await first(db, `SELECT assistant_avatar_dataurl, current_chat_model, current_image_model, model_box_json
    FROM chat_profiles WHERE user_id = ?`, [USER_ID]);
  if (!row) return emptyProfile();
  let modelBox = {};
  try {
    modelBox = JSON.parse(row.model_box_json || '{}');
  } catch {
    modelBox = {};
  }
  return normalizeProfile({
    assistant_avatar_dataurl: row.assistant_avatar_dataurl || '',
    current_chat_model: row.current_chat_model || '',
    current_image_model: row.current_image_model || '',
    model_box: modelBox,
  });
}

export async function writeProfile(db, value) {
  await ensureChatSchema(db);
  const profile = normalizeProfile(value || {});
  const timestamp = nowMs();
  await run(db, `INSERT INTO chat_profiles (
      user_id, assistant_avatar_dataurl, current_chat_model, current_image_model, model_box_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      assistant_avatar_dataurl = excluded.assistant_avatar_dataurl,
      current_chat_model = excluded.current_chat_model,
      current_image_model = excluded.current_image_model,
      model_box_json = excluded.model_box_json,
      updated_at = excluded.updated_at`, [
    USER_ID,
    profile.assistant_avatar_dataurl || null,
    profile.current_chat_model || null,
    profile.current_image_model || null,
    JSON.stringify(profile.model_box),
    timestamp,
  ]);
  return profile;
}

async function conversationRow(db, conversationId) {
  return first(db, `SELECT id, title, room_type, created_at, updated_at, deleted_at, title_manual, title_generated_at, title_model_id, source, source_window_id
    FROM conversations WHERE id = ? AND user_id = ?`, [conversationId, USER_ID]);
}

async function requireActiveConversation(db, conversationId) {
  const row = await conversationRow(db, conversationId);
  if (!row) throw new ChatStoreError('conversation_not_found', '聊天窗口不存在。', 404);
  if (row.deleted_at) throw new ChatStoreError('conversation_deleted', '这个聊天窗口已经删除。', 410);
  return row;
}

export async function getConversation(db, id) {
  await ensureChatSchema(db);
  const row=await requireActiveConversation(db,sanitizeId(id,'conversation'));
  const selected=await getWritableHistoryRehearsal(db,row.id);
  return conversationFromRow(selected?{...row,updated_at:selected.history_updated_at}:row);
}

export async function listConversations(db) {
  await ensureChatSchema(db);
  const selectedTable=await first(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'");
  const rows=selectedTable?await all(db,`SELECT c.id,c.title,c.room_type,c.created_at,COALESCE(f.history_updated_at,c.updated_at) AS updated_at,c.deleted_at,c.title_manual,c.title_generated_at,c.title_model_id,c.source,c.source_window_id
    FROM conversations c LEFT JOIN coast_history_freeze_rehearsal f ON f.conversation_id=c.id AND f.read_side='incremental_write'
    WHERE c.user_id=? AND c.deleted_at IS NULL AND c.conversation_kind='chat' ORDER BY updated_at DESC,c.created_at DESC,c.id DESC`,[USER_ID]):await all(db,`SELECT id, title, room_type, created_at, updated_at, deleted_at, title_manual, title_generated_at, title_model_id, source, source_window_id
    FROM conversations
    WHERE user_id = ? AND deleted_at IS NULL AND conversation_kind = 'chat'
    ORDER BY updated_at DESC, created_at DESC`,[USER_ID]);
  return rows.map(conversationFromRow);
}

export async function createConversation(db, title = '新聊天', roomType = 'main') {
  await ensureChatSchema(db);
  const room_type = normalizeRoomType(roomType);
  const timestamp = nowMs();
  const id = sanitizeId(crypto.randomUUID(), 'conversation');
  const cleanTitle = sanitizeTitle(title);
  await run(db, `INSERT INTO conversations (
    id, user_id, title, created_at, updated_at, deleted_at, title_manual,
    title_generated_at, title_model_id, conversation_kind, room_type, source, source_window_id
  ) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, NULL, 'chat', ?, 'coast', NULL)`, [id, USER_ID, cleanTitle, timestamp, timestamp, room_type]);
  await writeStateRow(db, id, normalizeState(), timestamp);
  return conversationFromRow({
    id,
    title: cleanTitle,
    room_type,
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: null,
    title_manual: 0,
    title_generated_at: null,
    title_model_id: null,
    source: 'coast',
    source_window_id: null,
  });
}

export async function latestConversationByType(db, roomType) {
  await ensureChatSchema(db);
  const type = normalizeRoomType(roomType);
  const selectedTable=await first(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_freeze_rehearsal'");
  const row=selectedTable?await first(db,`SELECT c.id,c.title,c.room_type,c.created_at,COALESCE(f.history_updated_at,c.updated_at) AS updated_at,c.deleted_at,c.title_manual,c.title_generated_at,c.title_model_id,c.source,c.source_window_id
    FROM conversations c LEFT JOIN coast_history_freeze_rehearsal f ON f.conversation_id=c.id AND f.read_side='incremental_write'
    WHERE c.user_id=? AND c.deleted_at IS NULL AND c.conversation_kind='chat' AND c.room_type=? ORDER BY updated_at DESC,c.created_at DESC,c.id DESC LIMIT 1`,[USER_ID,type]):await first(db,`SELECT id, title, room_type, created_at, updated_at, deleted_at, title_manual, title_generated_at, title_model_id, source, source_window_id
    FROM conversations WHERE user_id = ? AND deleted_at IS NULL AND conversation_kind = 'chat' AND room_type = ?
    ORDER BY updated_at DESC, created_at DESC LIMIT 1`,[USER_ID,type]);
  return conversationFromRow(row);
}

export async function renameConversation(db, id, title) {
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await requireActiveConversation(db, conversationId);
  const timestamp = nowMs();
  await run(db, `UPDATE conversations
    SET title = ?, title_manual = 1, updated_at = ?
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, [
    sanitizeTitle(title), timestamp, conversationId, USER_ID,
  ]);
  return conversationFromRow(await requireActiveConversation(db, conversationId));
}

export async function setGeneratedTitle(db, id, title, modelId = '') {
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await requireActiveConversation(db, conversationId);
  const timestamp = nowMs();
  await run(db, `UPDATE conversations
    SET title = ?, title_generated_at = ?, title_model_id = ?, updated_at = ?
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL
      AND (title_manual IS NULL OR title_manual != 1)
      AND title_generated_at IS NULL`, [
    sanitizeTitle(title), timestamp, clip(modelId, 180).trim() || null, timestamp, conversationId, USER_ID,
  ]);
  return conversationFromRow(await requireActiveConversation(db, conversationId));
}

export async function deleteConversation(db, id) {
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  const row = await conversationRow(db, conversationId);
  if (!row) throw new ChatStoreError('conversation_not_found', '聊天窗口不存在。', 404);
  if (row.deleted_at) return conversationFromRow(row);
  const timestamp = nowMs();
  await run(db, `UPDATE conversations SET deleted_at = ?, updated_at = ?
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, [timestamp, timestamp, conversationId, USER_ID]);
  return conversationFromRow(await conversationRow(db, conversationId));
}

// Imported historical desk receipts are immutable evidence. A client that
// does not yet understand the archive flag must not erase a retained receipt
// when updating the same message. Explicitly deleted variants stay deleted.
async function carryArchiveDeskSlips(db, conversationId, state) {
  const row = await first(db, 'SELECT state_json FROM conversation_states WHERE conversation_id = ?', [conversationId]);
  if (!row?.state_json) return;
  const old = normalizeState(JSON.parse(row.state_json));
  const retained = new Map();
  for (const turn of old.turns) for (const v of Object.values(turn.assistant.variantsByUserVariant).flat()) {
    if (v.archive_retained_desk_slip === true && v.desk_slip) retained.set(v.id, v.desk_slip);
  }
  if (!retained.size) return;
  for (const turn of state.turns) for (const v of Object.values(turn.assistant.variantsByUserVariant).flat()) {
    if (retained.has(v.id)) {
      v.desk_slip = retained.get(v.id);
      v.archive_retained_desk_slip = true;
    }
  }
}

async function writeStateRow(db, conversationId, state, timestamp = nowMs()) {
  await run(db, `INSERT INTO conversation_states (conversation_id, state_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      state_json = excluded.state_json,
      updated_at = excluded.updated_at`, [conversationId, JSON.stringify(normalizeState(state)), timestamp]);
}

// Revision is an opaque digest of the exact authoritative stored snapshot.
async function historyRevision(stateJson) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stateJson));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

export async function readConversationState(db, id, {withRevision=false}={}) {
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  const active=await requireActiveConversation(db, conversationId);
  if(await getWritableHistoryRehearsal(db,conversationId))throw new ChatStoreError('history_authority_unavailable','此窗口的分段权威历史不能通过旧完整接口读取。',409);
  await recoverStaleReplyRuns(db,Date.now(),conversationId);
  if(active?.source==='rikkahub')await (await import('./rikkahub-import-store.js')).migrateLegacyRikkaAttachments(db,conversationId);
  const row = await first(db, 'SELECT state_json, updated_at FROM conversation_states WHERE conversation_id = ?', [conversationId]);
  if (!row?.state_json) {
    throw new ChatStoreError('conversation_state_missing', '聊天记录不存在，未创建替代数据。', 500);
  }
  try {
    let storedJson=row.state_json;
    const state=normalizeState(JSON.parse(storedJson));
    // The group ledger, rather than the legacy image timer, owns its
    // active reservations. Otherwise a long active run could lose its slot.
    if(!await isReplyRunActive(db,conversationId)&&recoverImageTasks(state)){
      const stamp=nowMs();state.updated_at=iso(stamp);
      storedJson=JSON.stringify(normalizeState(state));
      const changed=await prepareLegacyHistoryWrite(db,storedJson,stamp,conversationId,row.state_json).run();
      if(changed.meta?.changes!==1)return readConversationState(db,conversationId,{withRevision});
    }
    return withRevision?{state,revision:await historyRevision(storedJson)}:state;
  } catch {
    throw new ChatStoreError('conversation_state_corrupt', '聊天记录格式损坏，未覆盖原数据。', 500);
  }
}


// Transport-only version receipt. Do not persist or archive it as history data.
export async function readVersionedHistory(db,id) {
  const {state,revision}=await readConversationState(db,id,{withRevision:true});
  return {...state,history_revision:revision};
}


// A sent message is an actual assistant-only turn, never a hidden user stub.
// The wake lease and reserved tool event are checked in the same CAS write.
// No inference is started here. A lost response is not a reason to replay.
export async function appendDreamMessage(db,claim,step,index,body,now=Date.now(),imageIds=[],stickerIds=[],voiceIds=[],contextReceipt=null){
  if(typeof body!=='string'||body.length>12000||(!body.trim()&&!(Array.isArray(imageIds)&&imageIds.length)&&!(Array.isArray(stickerIds)&&stickerIds.length)&&!(Array.isArray(voiceIds)&&voiceIds.length))||
      !Number.isSafeInteger(step)||step<0||!Number.isSafeInteger(index)||index<0||
      !Array.isArray(imageIds)||imageIds.length>12||new Set(imageIds).size!==imageIds.length||imageIds.some(v=>typeof v!=='string'||!/^att_dream_[A-Za-z0-9_.:-]{1,150}$/.test(v))||
      !Array.isArray(stickerIds)||imageIds.length+stickerIds.length>12||stickerIds.some(v=>typeof v!=='string'||!/^sticker_[A-Za-z0-9_.:-]{1,152}$/.test(v))||
      !Array.isArray(voiceIds)||voiceIds.length>12||new Set(voiceIds).size!==voiceIds.length||voiceIds.some(v=>typeof v!=='string'||!/^voice_dream_[A-Za-z0-9_.:-]{1,148}$/.test(v))||
      !/^[A-Za-z0-9_.:-]{1,100}$/.test(claim?.claimId||''))return {ok:false,reason:'invalid_message'};
  await ensureChatSchema(db);
  const cid=claim.conversationId,tid='turn_dream_'+claim.claimId+'_'+step+'_'+index,mid='msg_dream_'+claim.claimId+'_'+step+'_'+index;
  const selected=await getWritableHistoryRehearsal(db,cid);
  if(selected&&(imageIds.length||stickerIds.length||voiceIds.length))return {ok:false,reason:'segmented_media_not_supported'};
  const row=selected?null:await first(db,'SELECT state_json FROM conversation_states WHERE conversation_id=?',[cid]);
  if(!selected&&!row?.state_json)return {ok:false,reason:'history_missing'};
  const state=selected?await readSelectedProducerState(db,selected):normalizeState(JSON.parse(row.state_json));
  if(state.turns.some(t=>t.id===tid||[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()].some(v=>v.id===mid)))return {ok:false,reason:'message_already_exists'};
  // The existing history envelope is bounded. Never silently evict an old
  // turn just because an autonomous tool attempted to append a new message.
  if(!selected&&state.turns.length>=MAX_TURNS)return {ok:false,reason:'history_capacity'};
  const events=(await db.prepare("SELECT step_index,call_index,tool_name,status,receipt_json FROM dream_tide_tool_events WHERE claim_id=? AND (step_index<? OR (step_index=? AND call_index<?)) ORDER BY step_index,call_index").bind(claim.claimId,step,step,index).all()).results||[];
  // Media is explicitly selected by the model, not automatically forwarded.
  // Only originals produced by successful earlier events of this very claim
  // can move from the independent activity library into a formal message.
  const attachments=[];
  for(const imageId of imageIds){
    const event=events.find(e=>e.tool_name==='image_generate'&&e.status==='completed'&&
      imageId==='att_dream_'+claim.claimId+'_'+e.step_index+'_'+e.call_index&&
      e.receipt_json&&JSON.parse(e.receipt_json).record_id===imageId);
    if(!event)return {ok:false,reason:'image_source_invalid'};
    const image=await first(db,'SELECT id,name,mime,size,created_at FROM chat_attachments WHERE id=? AND conversation_id=? AND turn_id IS NULL AND kind=\'image\'',[imageId,cid]);
    if(!image||!['image/png','image/jpeg','image/webp'].includes(image.mime)||!Number.isSafeInteger(image.size)||image.size<1||image.size>8*1024*1024)return {ok:false,reason:'image_unavailable'};
    attachments.push({id:image.id,type:'image',name:image.name,mime:image.mime,size:image.size,storage_key:'chat-attachment:'+image.id,created_at:iso(image.created_at)});
  }
  const generatedAttachments=attachments.slice(),stickers=[];
  if(stickerIds.length){
    if(state.context_settings?.sticker_send_enabled!==true)return {ok:false,reason:'sticker_not_authorized'};
    const grant=await first(db,"SELECT 1 AS permitted FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1 AND json_extract(config_json,'$.execution.allowStickerSend')=1 AND json_extract(config_json,'$.execution.allowMessage')=1",[cid,claim.revision]);
    if(!grant)return {ok:false,reason:'sticker_not_authorized'};
    const {resolveStickerOriginal}=await import('./sticker-library.js');
    for(const stickerId of stickerIds){
      const source=await resolveStickerOriginal(db,stickerId,{allowSend:true});
      const id='att_'+crypto.randomUUID();
      const attachment={id,type:'image',name:source.name,mime:source.mime,size:source.bytes.length,storage_key:'chat-attachment:'+id,created_at:iso(now),sticker_delivery:{message_id:mid,sticker_id:stickerId}};
      attachments.push(attachment);stickers.push({source,attachment});
    }
  }
  if(voiceIds.length){
    const grant=await first(db,"SELECT 1 AS permitted FROM dream_tide_arms WHERE conversation_id=? AND revision=? AND enabled=1 AND json_extract(config_json,'$.execution.allowVoice')=1",[cid,claim.revision]);
    if(!grant)return {ok:false,reason:'voice_not_authorized'};
    const {voiceClipAudio}=await import('./voice-clips.js');
    for(const voiceId of voiceIds){
      const event=events.find(e=>e.tool_name==='voice_create'&&e.status==='completed'&&voiceId==='voice_dream_'+claim.claimId+'_'+e.step_index+'_'+e.call_index&&e.receipt_json&&JSON.parse(e.receipt_json).record_id===voiceId);
      if(!event)return {ok:false,reason:'voice_source_invalid'};
      const clip=await first(db,"SELECT audio_bytes FROM coast_voice_clips WHERE id=? AND conversation_id=? AND turn_id IS NULL AND message_id IS NULL AND source='dream_tide'",[voiceId,cid]);
      if(!clip||!Number.isSafeInteger(clip.audio_bytes)||clip.audio_bytes<1||clip.audio_bytes>4*1024*1024)return {ok:false,reason:'voice_unavailable'};
      if((await voiceClipAudio(db,voiceId)).length!==clip.audio_bytes)return {ok:false,reason:'voice_unavailable'};
    }
  }
  const boundary=events.findLastIndex(e=>e.tool_name==='dream_send_message'&&e.status==='completed');
  const furniture=sanitizeFurnitureRuns(events.slice(boundary+1).flatMap(e=>{
    if(!['completed','failed'].includes(e.status)||!e.receipt_json)return [];
    const item=JSON.parse(e.receipt_json).furniture;
    return item?.id==='dream:'+claim.claimId+':'+e.step_index+':'+e.call_index?[item]:[];
  }));
  const persisted=await first(db,'SELECT result_json FROM dream_tide_runs WHERE claim_id=? AND conversation_id=?',[claim.claimId,cid]);
  const sourceContext=contextReceipt??(persisted?.result_json?JSON.parse(persisted.result_json).context:null);
  const context={};
  if(sourceContext&&typeof sourceContext==='object'){
    if(['prepared_not_confirmed_delivery','provider_response_received'].includes(sourceContext.stage))context.stage=sourceContext.stage;
    for(const key of ['estimated_tokens','comfort_ceiling','trimmed_count','omitted_turns'])if(Number.isSafeInteger(sourceContext[key])&&sourceContext[key]>=0)context[key]=sourceContext[key];
    if(typeof sourceContext.over_budget==='boolean')context.over_budget=sourceContext.over_budget;
    const kept={};
    for(const key of ["custom_instructions","project_instructions","user_portrait","global_excerpt","soil","memory","worldbook","dogtalk","cross_window","workbench","reality","response_mode"]){const value=sourceContext.kept?.[key];if(typeof value==='boolean'||Number.isSafeInteger(value)&&value>=0)kept[key]=value;}
    if(Object.keys(kept).length)context.kept=kept;
  }
  const priorEvents=events.slice(boundary+1);
  const wakeReceipt={activity_id:claim.claimId,request_index:step,context,tool_count:priorEvents.length,
    tools:priorEvents.slice(0,128).map(event=>{const receipt=event.receipt_json?JSON.parse(event.receipt_json):{};return {step_index:event.step_index,call_index:event.call_index,tool_name:event.tool_name,status:event.status,
      ...(typeof receipt.record_id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(receipt.record_id)?{record_id:receipt.record_id}:{})};})};
  const deskSlip={summary:'自主消息 · 历史桌面',comfort:'仅记录发送时已确认的活动事实；不保存隐藏推理、请求原文或工具结果全文。',wake_receipt:wakeReceipt};
  const stamp=iso(now);
  state.turns.push(normalizeTurn({id:tid,turn_type:'dream_tide',wake_activity_id:claim.claimId,model_id:claim.modelId,user:{active:0,variants:[]},
    assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:mid,content:body,created_at:stamp,model_id:claim.modelId,generation_source:'dream_tide',finish_reason:'stop',furniture_runs:furniture,attachments,voice_ids:voiceIds,desk_slip:deskSlip,archive_retained_desk_slip:true}]}}}));
  state.updated_at=stamp;
  if(selected){
    const normalized=normalizeState(state),turn=normalized.turns.at(-1);
    if(state.turns.slice(0,-1).some((t,i)=>JSON.stringify(t)!==JSON.stringify(normalized.turns[i])))return {ok:false,reason:'segmented_multi_turn_required'};
    const admission="EXISTS(SELECT 1 FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id JOIN dream_tide_tool_events e ON e.claim_id=r.claim_id JOIN conversations c ON c.id=r.conversation_id WHERE r.claim_id=? AND r.conversation_id=? AND r.arm_revision=? AND r.model_id=? AND r.status='running' AND a.enabled=1 AND a.revision=r.arm_revision AND json_extract(a.config_json,'$.execution.allowMessage')=1 AND e.step_index=? AND e.call_index=? AND e.tool_name='dream_send_message' AND e.status='claimed' AND c.user_id='owner' AND c.deleted_at IS NULL AND c.room_type='main' AND c.source='coast' AND c.conversation_kind='chat')";
    const args=[claim.claimId,cid,claim.revision,claim.modelId,step,index];
    const published=await publishSelectedProducerTurn(db,selected,{operationId:'dream-'+mid,kind:'append',turn,admissionSql:admission,admissionArgs:args,
      effects:({gateSql,gateArgs})=>[
        {statement:db.prepare("INSERT INTO dream_tide_arrivals(conversation_id,turn_id,message_id) SELECT ?,?,? WHERE "+gateSql).bind(cid,tid,mid,...gateArgs),expectedChanges:1},
        {statement:db.prepare("UPDATE dream_tide_tool_events SET status='completed',receipt_json=?,finished_at=? WHERE claim_id=? AND step_index=? AND call_index=? AND tool_name='dream_send_message' AND status='claimed' AND "+gateSql).bind(JSON.stringify({ok:true,record_id:mid}),now,claim.claimId,step,index,...gateArgs),expectedChanges:1}
      ]});
    return published.replayed?{ok:false,reason:'message_already_exists'}:{ok:true,record_id:mid,turn_id:tid};
  }
  const nextState=JSON.stringify(normalizeState(state));
  const mediaGuard=generatedAttachments.map(()=> " AND EXISTS(SELECT 1 FROM chat_attachments WHERE id=? AND conversation_id=? AND turn_id IS NULL AND kind='image' AND mime=? AND size=?)").join('');
  const stickerGuard=stickers.length?" AND json_extract((SELECT config_json FROM dream_tide_arms WHERE conversation_id=? AND revision=?),'$.execution.allowStickerSend')=1"+
    stickers.map(()=> " AND EXISTS(SELECT 1 FROM coast_sticker_library x JOIN chat_attachments a ON a.id=x.attachment_id AND a.conversation_id=x.conversation_id JOIN conversations c ON c.id=a.conversation_id WHERE x.id=? AND x.enabled=1 AND x.updated_at=? AND x.conversation_id=? AND x.attachment_id=? AND a.size=? AND a.mime=? AND c.deleted_at IS NULL AND c.user_id='owner')").join(''):'';
  const stickerArgs=stickers.length?[cid,claim.revision,...stickers.flatMap(({source})=>[source.id,source.sourceRevision,source.sourceConversationId,source.sourceAttachmentId,source.bytes.length,source.mime])]:[];
  const voiceGuard=voiceIds.length?" AND NOT EXISTS(SELECT 1 FROM json_each(?) v WHERE NOT EXISTS(SELECT 1 FROM coast_voice_clips clip WHERE clip.id=v.value AND clip.conversation_id=conversation_states.conversation_id AND clip.turn_id IS NULL AND clip.message_id IS NULL AND clip.source='dream_tide' AND clip.audio_bytes BETWEEN 1 AND 4194304))":"";
  const statement=prepareLegacyHistoryWrite(db,nextState,now,cid,row.state_json,`
    AND EXISTS(SELECT 1 FROM dream_tide_runs r JOIN dream_tide_arms a ON a.conversation_id=r.conversation_id
    JOIN dream_tide_tool_events e ON e.claim_id=r.claim_id JOIN conversations c ON c.id=r.conversation_id
    WHERE r.claim_id=? AND r.conversation_id=? AND r.arm_revision=? AND r.model_id=? AND r.status='running'
    AND a.enabled=1 AND a.revision=r.arm_revision AND json_extract(a.config_json,'$.execution.allowMessage')=1
    AND e.step_index=? AND e.call_index=? AND e.tool_name='dream_send_message' AND e.status='claimed'
    AND c.user_id='owner' AND c.deleted_at IS NULL AND c.room_type='main' AND c.source='coast' AND c.conversation_kind='chat')`+mediaGuard+stickerGuard+voiceGuard,[claim.claimId,cid,claim.revision,claim.modelId,step,index,...generatedAttachments.flatMap(a=>[a.id,cid,a.mime,a.size]),...stickerArgs,...(voiceIds.length?[JSON.stringify(voiceIds)]:[])]);
  // D1 batch is atomic. The original is linked only if the exact new message
  // state exists; the CAS itself checks every selected original is unbound.
  const linked=generatedAttachments.map(a=>db.prepare(
    'UPDATE chat_attachments SET turn_id=?,updated_at=? WHERE id=? AND conversation_id=? AND turn_id IS NULL AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)'
  ).bind(tid,now,a.id,cid,cid,nextState));
  const copied=[];
  for(const {source,attachment:a} of stickers){
    copied.push(db.prepare('INSERT INTO chat_attachments (id,conversation_id,turn_id,kind,name,mime,size,data,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)').bind(a.id,cid,tid,'image',a.name,a.mime,a.size,new Uint8Array(),now,now,cid,nextState));
    for(let p=0,i=0;p<source.bytes.length;p+=1500000,i++)copied.push(db.prepare('INSERT INTO chat_attachment_chunks (attachment_id,chunk_index,data) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM chat_attachments WHERE id=? AND turn_id=?)').bind(a.id,i,source.bytes.slice(p,p+1500000),a.id,tid));
  }
  const voiceLinks=voiceIds.map(id=>db.prepare("UPDATE coast_voice_clips SET turn_id=?,message_id=? WHERE id=? AND conversation_id=? AND turn_id IS NULL AND message_id IS NULL AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)").bind(tid,mid,id,cid,cid,nextState));
  const arrival=db.prepare("INSERT OR IGNORE INTO dream_tide_arrivals(conversation_id,turn_id,message_id) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)").bind(cid,tid,mid,cid,nextState);
  const favorites=[];
  if(imageIds.length||voiceIds.length){
    const {ensureTreasureSchema}=await import('./coast-vault-treasures.js');
    await ensureTreasureSchema(db);
    for(const [kind,ids] of [['image',imageIds],['audio',voiceIds]]){
      if(ids.length)favorites.push(db.prepare("UPDATE coast_vault_treasures SET turn_id=?,message_id=?,role='assistant' WHERE conversation_id=? AND kind=? AND source_id IN (SELECT value FROM json_each(?)) AND turn_id IS NULL AND message_id IS NULL AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)").bind(tid,mid,cid,kind,JSON.stringify(ids),cid,nextState));
    }
  }
  const result=(await db.batch([statement,...linked,...copied,...voiceLinks,...favorites,arrival]))[0];
  if(result.meta?.changes!==1)return {ok:false,reason:'message_write_unconfirmed'};
  await run(db,'UPDATE conversations SET updated_at=MAX(updated_at,?) WHERE id=? AND user_id=? AND deleted_at IS NULL',[now,cid,USER_ID]);
  return {ok:true,record_id:mid,turn_id:tid};
}

// Reject transport projections before normalization can turn them into empty
// or shortened histories. Existing full V4 and legacy {turns:[]} writes remain valid.
export function requireCompleteHistoryWrite(value){
  const payload=value?.history??value;
  const marked=v=>v?.read_only===true||v?.complete===false||v?.metadata_only===true||
    (v?.contract_version===1&&(Object.hasOwn(v,'part_bytes')||Object.hasOwn(v,'next_before')||Object.hasOwn(v,'turn_id')));
  if(marked(value)||marked(payload)||!payload||!Array.isArray(payload.turns)||
      payload.turns.some(t=>!t||typeof t!=='object'||Array.isArray(t)||
        (Object.hasOwn(t,'turn_id')&&!t.user&&!t.assistant))){
    throw new ChatStoreError('history_partial','只读、分段或不完整的历史不能覆盖完整聊天记录。',409);
  }
}

async function hasHistoryRollback(db,id){
  if(!await first(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='coast_history_rollback_receipts'"))return false;
  return !!await first(db,'SELECT token FROM coast_history_rollback_receipts WHERE conversation_id=? LIMIT 1',[id]);
}
// Full-state clients are permitted after rollback only on a fresh revision.
// Register both old and new identities in the same transaction as the CAS.
function fullHistoryIdentityClaims(old,state,allowDelete){
  const collect=turns=>{
    const ids=new Map(),turnIds=new Set();
    for(const t of turns){
      if(turnIds.has(t.id))throw new ChatStoreError('history_identity_conflict','轮次身份重复。',409);
      turnIds.add(t.id);
      for(const [mid,role,parent] of turnIdentities(t)){
        if(ids.has(mid))throw new ChatStoreError('history_identity_conflict','消息身份重复。',409);
        ids.set(mid,[mid,t.id,role,parent,1]);
      }
    }
    return ids;
  };
  const prior=collect(old.turns),incoming=collect(state.turns);
  for(const [mid,p] of prior){
    const n=incoming.get(mid);
    if(!n&&!allowDelete)throw new ChatStoreError('history_delete_revision_required','删除历史需要当前删除版本。',409);
    if(n&&p.slice(1,4).some((x,i)=>x!==n[i+1]))throw new ChatStoreError('history_identity_conflict','消息身份所属分支发生变化。',409);
  }
  for(const [mid,n] of incoming)if(!prior.has(mid))prior.set(mid,[...n.slice(0,4),0]);
  return JSON.stringify([...prior.values()]);
}
async function commitRestoredFullHistory(db,id,previous,nextJson,timestamp,old,state,allowDelete){
  const claims=fullHistoryIdentityClaims(old,state,allowDelete);
  if(new TextEncoder().encode(claims).length>1500000)throw new ChatStoreError('history_identity_capacity','消息身份清单超过安全写入容量，请使用轮次操作。',409);
  const args=[claims,id],conflict=turnIdentityConflictSql();
  if(await first(db,conflict,args))throw new ChatStoreError('history_identity_conflict','消息身份已经退役或属于其他分支。',409);
  const q=(sql,...values)=>db.prepare(sql).bind(...values);
  const result=await db.batch([
    prepareLegacyHistoryWrite(db,nextJson,timestamp,id,previous," AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND user_id='owner' AND deleted_at IS NULL) AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?) AND NOT EXISTS("+conflict+")",[id,id,id,id,...args]),
    // changes() is scoped to the immediately previous statement in the batch.
    // Neither the timestamp nor identity ledger may change on a lost CAS.
    q("UPDATE conversations SET updated_at=? WHERE id=? AND user_id='owner' AND deleted_at IS NULL AND changes()=1",timestamp,id),
    q("INSERT OR IGNORE INTO coast_history_write_identities(conversation_id,message_id,turn_id,role,parent_id) SELECT ?,json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),json_extract(j.value,'$[2]'),json_extract(j.value,'$[3]') FROM json_each(?) j WHERE changes()=1",id,claims)
  ]);
  if(result[0]?.meta?.changes!==1||result[1]?.meta?.changes!==1)throw new ChatStoreError('history_changed','历史或执行状态发生变化，未确认保存。',409);
}

async function writeConversationStateInternal(db, id, value, {deleteRevision=null,baseRevision=null,withRevision=false,operation=null}={}) {
  requireCompleteHistoryWrite(value);
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await requireActiveConversation(db, conversationId);
  const state = normalizeState(value);
  const previous = await first(db,'SELECT state_json FROM conversation_states WHERE conversation_id=?',[conversationId]);
  if(!previous?.state_json)throw new ChatStoreError('conversation_state_missing','聊天记录不存在，未创建替代数据。',409);
  if(baseRevision!==null && baseRevision!==await historyRevision(previous.state_json))throw new ChatStoreError('history_changed','聊天记录已经变化；未覆盖原记录。',409);
  const restoredFull=!operation&&await hasHistoryRollback(db,conversationId);
  if(restoredFull&&baseRevision===null)throw new ChatStoreError('history_revision_required','恢复后的历史须携带最新版本才能完整保存。',409);
  const old=normalizeState(JSON.parse(previous.state_json));
  const allowDelete=deleteRevision!==null&&deleteRevision===old.updated_at;
  // Stale or older clients may not accidentally erase sent wake messages.
  for(const t of old.turns.filter(t=>t.turn_type==='dream_tide')){
    const next=state.turns.find(v=>v.id===t.id);
    if(!next){if(!allowDelete)throw new ChatStoreError('wake_history_changed','历史中有新到的自主消息，请刷新。',409);continue;}
    const previous=t.assistant.variantsByUserVariant['0']||[],incoming=next.assistant.variantsByUserVariant['0']||[];
    if(next.turn_type!=='dream_tide'||next.wake_activity_id!==t.wake_activity_id||previous.some(v=>!incoming.some(n=>n.id===v.id&&n.content===v.content&&n.generation_source===v.generation_source&&JSON.stringify(n.attachments||[])===JSON.stringify(v.attachments||[])&&JSON.stringify(n.voice_ids||[])===JSON.stringify(v.voice_ids||[]))))
      throw new ChatStoreError('wake_history_changed','自主消息来源或正文发生变化，请刷新。',409);
  }
  const groupConflict=protectReplyGroupHistory(old,state,{allowDelete});
  if(groupConflict)throw new ChatStoreError(groupConflict,'连续回复历史已经变化；请刷新后按整组操作。',409);
  const conflict=protectImageHistory(old,state,{allowDelete});
  if(conflict)throw new ChatStoreError(conflict,conflict==='image_pending'?'绘图仍在进行；请刷新原窗口，不覆盖任务。':'历史已包含新生成的图片，请刷新后再明确删除。',409);
  await carryArchiveDeskSlips(db, conversationId, state);
  const timestamp = nowMs();
  state.updated_at=iso(timestamp);
  const nextJson=JSON.stringify(normalizeState(state));
  if(operation){
    const revision=await historyRevision(nextJson),nonce=crypto.randomUUID();
    const bind=(sql,...args)=>db.prepare(sql).bind(...args);
    const gate="EXISTS(SELECT 1 FROM coast_history_write_receipts WHERE conversation_id=? AND operation_id=? AND nonce=?)";
    // Identity claims and their receipt share the same transaction and nonce.
    const identityJson=JSON.stringify(operation.identities);
    const identityConflict=turnIdentityConflictSql();

    const results=await db.batch([
      bind(`INSERT OR IGNORE INTO coast_history_write_receipts(conversation_id,operation_id,request_sha,base_revision,revision,nonce)
        SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)
        AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND user_id='owner' AND deleted_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')
        AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')
        AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?)
        AND NOT EXISTS(${identityConflict})`,
        conversationId,operation.id,operation.sha,baseRevision,revision,nonce,conversationId,previous.state_json,conversationId,conversationId,conversationId,conversationId,identityJson,conversationId),
      bind(`INSERT OR IGNORE INTO coast_history_write_identities(conversation_id,message_id,turn_id,role,parent_id)
        SELECT ?,json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]'),json_extract(j.value,'$[2]'),json_extract(j.value,'$[3]')
        FROM json_each(?) j WHERE ${gate}`,conversationId,identityJson,conversationId,operation.id,nonce),
      prepareLegacyHistoryWrite(db,nextJson,timestamp,conversationId,previous.state_json,' AND '+gate,[conversationId,operation.id,nonce]),
      bind('UPDATE conversations SET updated_at=? WHERE id=? AND '+gate,timestamp,conversationId,conversationId,operation.id,nonce)
    ]);
    if(results[0]?.meta?.changes===1&&results[2]?.meta?.changes===1)return {operation_id:operation.id,base_revision:baseRevision,history_revision:revision,replayed:false};
    const prior=await readTurnWriteReceipt(db,conversationId,operation);
    if(prior)return prior;
    throw new ChatStoreError('history_changed','历史或执行状态已变化，未提交轮次操作。',409);
  }
  if(restoredFull){
    await commitRestoredFullHistory(db,conversationId,previous.state_json,nextJson,timestamp,old,normalizeState(state),allowDelete);
    return withRevision?{state,revision:await historyRevision(nextJson)}:state;
  }
  const changed=await prepareLegacyHistoryWrite(db,nextJson,timestamp,conversationId,previous.state_json," AND EXISTS (SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL) AND NOT EXISTS (SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')",[conversationId,conversationId]).run();
  if(changed.meta?.changes!==1)throw new ChatStoreError('history_changed','聊天在保存时发生变化，请刷新；未覆盖原记录。',409);
  await run(db, `UPDATE conversations SET updated_at = ?
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, [timestamp, conversationId, USER_ID]);
  state.updated_at = iso(timestamp);
  return withRevision?{state,revision:await historyRevision(nextJson)}:state;
}

export async function writeConversationState(db,id,value,options={}){
  const {deleteRevision=null,baseRevision=null,withRevision=false}=options;
  return writeConversationStateInternal(db,id,value,{deleteRevision,baseRevision,withRevision});
}
const operationIdentity=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(x);
const turnWriteError=()=>new ChatStoreError('invalid_history_operation','轮次操作参数或消息身份无效。',400);
export async function ensureHistoryWriteLedgers(db){
  await run(db,'CREATE TABLE IF NOT EXISTS coast_history_write_receipts (conversation_id TEXT NOT NULL,operation_id TEXT NOT NULL,request_sha TEXT NOT NULL,base_revision TEXT NOT NULL,revision TEXT NOT NULL,nonce TEXT NOT NULL,PRIMARY KEY(conversation_id,operation_id))');
  await run(db,'CREATE TABLE IF NOT EXISTS coast_history_write_identities (conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,turn_id TEXT NOT NULL,role TEXT NOT NULL,parent_id TEXT NOT NULL,PRIMARY KEY(conversation_id,message_id))');
}
export async function readTurnWriteReceipt(db,id,operation){
  const r=await first(db,'SELECT request_sha,base_revision,revision FROM coast_history_write_receipts WHERE conversation_id=? AND operation_id=?',[id,operation.id]);
  if(!r)return null;
  if(r.request_sha!==operation.sha)throw new ChatStoreError('history_operation_reused','操作标识已用于不同内容。',409);
  return {operation_id:operation.id,base_revision:r.base_revision,history_revision:r.revision,replayed:true};
}
function turnIdentities(t){
  const users=t?.user?.variants,branches=t?.assistant?.variantsByUserVariant;
  if(!Array.isArray(users)||!branches||typeof branches!=='object'||Array.isArray(branches))throw turnWriteError();
  const result=[];
  const add=(v,role,parent)=>{if(!operationIdentity(v?.id)||typeof v.content!=='string')throw turnWriteError();result.push([v.id,role,parent]);};
  for(const u of users)add(u,'user','');
  for(const [key,vs] of Object.entries(branches)){
    const i=Number(key);
    if(!Number.isSafeInteger(i)||i<0||String(i)!==key||i>=Math.max(1,users.length)||!Array.isArray(vs))throw turnWriteError();
    for(const v of vs)add(v,'assistant',users[i]?.id||'');
  }
  if(new Set(result.map(x=>x[0])).size!==result.length)throw turnWriteError();
  return result;
}
// A registered message is bound to its original turn, role and parent.
 // If it no longer appears in the current target turn, its ID is retired.
function turnIdentityConflictSql(){
  return `SELECT 1 FROM json_each(?) j JOIN coast_history_write_identities i ON i.message_id=json_extract(j.value,'$[0]')
    WHERE i.conversation_id=? AND (json_extract(j.value,'$[4]')=0 OR
      i.turn_id<>json_extract(j.value,'$[1]') OR i.role<>json_extract(j.value,'$[2]') OR i.parent_id<>json_extract(j.value,'$[3]'))`;
}
// Explicit per-turn operations over legacy authority. No segmented storage switch.
// Only ordinary turns accepted; specialized producers retain their own protocols.
export async function writeHistoryTurnOperation(db,id,input){
  if(!operationIdentity(id)||!operationIdentity(input?.operation_id)||!operationIdentity(input.turn_id)||
     !/^[a-f0-9]{64}$/.test(input.base_revision||'')||!['append','replace','delete'].includes(input.kind))throw turnWriteError();
  const {operation_id,turn_id,base_revision,kind}=input;
  const turn=input.turn??null;
  if(kind==='delete'?turn!==null:turn?.id!==turn_id||!!turn.turn_type)throw turnWriteError();
  const incoming=turn?turnIdentities(turn):[];
  if(turn&&!incoming.length)throw turnWriteError();
  await ensureChatSchema(db);await requireActiveConversation(db,id);
  await ensureHistoryWriteLedgers(db);
  const operation={id:operation_id,sha:await historyRevision(JSON.stringify({kind,turn_id,base_revision,turn}))};
  const replay=await readTurnWriteReceipt(db,id,operation);if(replay)return replay;
  const previous=await first(db,'SELECT state_json FROM conversation_states WHERE conversation_id=?',[id]);
  if(!previous?.state_json||await historyRevision(previous.state_json)!==base_revision){
    // An identical concurrent request may have committed after the first receipt lookup.
    const committed=await readTurnWriteReceipt(db,id,operation);if(committed)return committed;
    throw new ChatStoreError('history_changed','历史已变化，请重新读取。',409);
  }
  const state=normalizeState(JSON.parse(previous.state_json)),index=state.turns.findIndex(t=>t.id===turn_id);
  if((kind==='append')!==(index===-1)||state.turns.filter(t=>t.id===turn_id).length>1)throw new ChatStoreError('history_turn_conflict','轮次不存在或已存在。',409);
  const special=t=>t?.turn_type||Object.values(t?.assistant?.variantsByUserVariant||{}).flat().some(v=>v.reply_sequence||['image_pending','image_tool_ready','image_saved','sticker_tool_ready','sticker_saved'].includes(v.finish_reason)||['landing','dream_tide'].includes(v.generation_source));
  if(special(turn)||special(state.turns[index]))throw new ChatStoreError('history_special_turn','特殊轮次须通过原有专用流程修改。',409);
  const known=new Map();
  for(const t of state.turns)for(const [mid,role,parent] of turnIdentities(t)){
    if(known.has(mid))throw new ChatStoreError('history_identity_conflict','现有历史消息身份重复。',409);
    known.set(mid,[t.id,role,parent]);
  }
  for(const [mid,role,parent] of incoming){
    const prior=known.get(mid);
    if(prior&&(prior[0]!==turn_id||prior[1]!==role||prior[2]!==parent))throw new ChatStoreError('history_identity_conflict','消息身份或所属分支发生冲突。',409);
  }
  // Register both removed and surviving identities of the touched turn.
  // This is intentionally limited to this protocol until all producers are migrated.
  const touched=new Map();
  if(index>=0)for(const [mid,role,parent] of turnIdentities(state.turns[index]))touched.set(mid,[mid,turn_id,role,parent,1]);
  for(const [mid,role,parent] of incoming)if(!touched.has(mid))touched.set(mid,[mid,turn_id,role,parent,0]);
  operation.identities=[...touched.values()];
  if(await first(db,turnIdentityConflictSql(),[JSON.stringify(operation.identities),id])){
    // A concurrent identical commit can have registered these IDs after our
    // snapshot read; its immutable receipt takes precedence over the preflight.
    const committed=await readTurnWriteReceipt(db,id,operation);if(committed)return committed;
    throw new ChatStoreError('history_identity_conflict','消息身份已经退役或属于其他分支。',409);
  }
  if(kind==='append')state.turns.push(turn);
  else if(kind==='replace')state.turns[index]=turn;
  else state.turns.splice(index,1);
  try{return await writeConversationStateInternal(db,id,state,{baseRevision:base_revision,deleteRevision:kind==='delete'?state.updated_at:null,operation});}
  catch(e){if(e?.type==='history_changed'){const retry=await readTurnWriteReceipt(db,id,operation);if(retry)return retry;}throw e;}
}

async function listActiveMessages(db) {
  await ensureChatSchema(db);
  const rows = await all(db, `SELECT c.id AS conversation_id, c.title, c.room_type, s.state_json
    FROM conversations c
    JOIN conversation_states s ON s.conversation_id = c.id
    WHERE c.user_id = ? AND c.deleted_at IS NULL AND c.conversation_kind = 'chat' AND c.source != 'rikkahub'
    ORDER BY c.updated_at ASC`, [USER_ID]);
  const messages = [];

  for (const row of rows) {
    let state;
    try {
      state = JSON.parse(row.state_json || '{}');
    } catch {
      continue;
    }
    for (const turn of Array.isArray(state?.turns) ? state.turns : []) {
      const users = Array.isArray(turn?.user?.variants) ? turn.user.variants : [];
      const userIndex = clamp(turn?.user?.active, users.length || 1);
      const user = users[userIndex];
      const assistants = Array.isArray(turn?.assistant?.variantsByUserVariant?.[String(userIndex)])
        ? turn.assistant.variantsByUserVariant[String(userIndex)]
        : [];
      const assistantIndex = clamp(
        turn?.assistant?.activeByUserVariant?.[String(userIndex)],
        assistants.length || 1,
      );
      const assistant = assistants[assistantIndex];
      for (const [role, variant] of [['user', user], ['assistant', assistant]]) {
        const createdAt = Date.parse(String(variant?.created_at || ''));
        if (!Number.isFinite(createdAt) || createdAt <= 0 || typeof variant?.content !== 'string' || !variant.content.trim()) continue;
        messages.push({
          conversation_id: row.conversation_id,
          conversation_title: row.title || '新聊天',
          room_type: normalizeRoomType(row.room_type || 'main'),
          turn_id: turn.id || null,
          variant_id: variant.id || null,
          role,
          content: variant.content.slice(0, MAX_CONTENT),
          created_at: new Date(createdAt).toISOString(),
        });
      }
    }
  }
  return messages.sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at));
}

function landingFromRow(row) {
  if (!row) return { sent: false };
  return {
    sent: true,
    model_id: row.model_id,
    landing_version: Number(row.landing_version || 0),
    landing_text_hash: row.letter_hash,
    assistant_turn_id: row.assistant_turn_id,
    sent_at: iso(row.sent_at),
  };
}

export async function readLandingStatus(db, id, model) {
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await requireActiveConversation(db, conversationId);
  const modelId = clip(model, 180).trim();
  if (!modelId) throw new ChatStoreError('invalid_request', '没有可递信的当前模型。', 400);
  const row = await first(db, `SELECT model_id, letter_hash, assistant_turn_id, landing_version, sent_at
    FROM conversation_landing_letters
    WHERE conversation_id = ? AND model_id = ?
    ORDER BY landing_version DESC
    LIMIT 1`, [conversationId, modelId]);
  return landingFromRow(row);
}

export async function writeLandingExchange(db, id, value = {}) {
  await ensureChatSchema(db);
  const conversationId = sanitizeId(id, 'conversation');
  await requireActiveConversation(db, conversationId);
  const modelId = clip(value.model_id, 180).trim();
  const assistantModelId = clip(value.assistant_model_id || modelId, 180).trim();
  const letterText = clip(value.letter_text);
  const letterHash = clip(value.letter_hash, 128).trim();
  const assistantText = String(value.assistant_text ?? '');
  const finishReason = clip(value.finish_reason, 80).trim();
  const usage = normalizeUsage(value.usage);
  const furnitureRuns = sanitizeFurnitureRuns(value.furniture_runs);
  const deskSlip = normalizeDeskSlip(value.desk_slip);
  if (!modelId || !letterText.trim() || !letterHash || !assistantText.trim()) {
    throw new ChatStoreError('invalid_request', '登岛信或模型回复不完整。', 400);
  }

  // A landing reply is an append operation, not a replacement of the
  // pre-inference history supplied by the caller.
  const previous=await first(db,'SELECT state_json FROM conversation_states WHERE conversation_id=?',[conversationId]);
  if(!previous?.state_json)throw new ChatStoreError('conversation_state_missing','聊天记录不存在，未创建替代数据。',409);
  const state=normalizeState(JSON.parse(previous.state_json));
  const timestamp = nowMs();
  const createdAt = iso(timestamp);
  const turnId = sanitizeId(crypto.randomUUID(), 'landing_turn');
  const userVariantId = sanitizeId(crypto.randomUUID(), 'landing_user');
  const assistantVariantId = sanitizeId(crypto.randomUUID(), 'landing_assistant');
  state.turns.push(normalizeTurn({
    id: turnId,
    turn_type: 'landing',
    model_id: modelId,
    user: {
      active: 0,
      variants: [{
        id: userVariantId,
        content: letterText,
        hidden: true,
        input_type: 'landing_letter',
        created_at: createdAt,
      }],
    },
    assistant: {
      activeByUserVariant: { 0: 0 },
      variantsByUserVariant: { 0: [{
        id: assistantVariantId,
        content: assistantText,
        created_at: createdAt,
        ...(assistantModelId ? { model_id: assistantModelId } : {}),
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finish_reason: finishReason } : {}),
        ...(furnitureRuns.length ? { furniture_runs: furnitureRuns } : {}),
        ...(deskSlip ? { desk_slip: deskSlip } : {}),
        generation_source: 'landing',
      }] },
    },
  }));
  keepCurrentDeskSlip(state.turns);
  state.updated_at = createdAt;

  const latest = await first(db, `SELECT MAX(landing_version) AS version
    FROM conversation_landing_letters
    WHERE conversation_id = ? AND model_id = ?`, [conversationId, modelId]);
  const landingVersion = Number(latest?.version || 0) + 1;
  const landingId = sanitizeId(crypto.randomUUID(), 'landing_letter');
  const nextJson=JSON.stringify(state);
  const statements = [
    prepareLegacyHistoryWrite(db,nextJson,timestamp,conversationId,previous.state_json,`
      AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND user_id=? AND deleted_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')`,[conversationId,USER_ID,conversationId]),
    db.prepare(`INSERT INTO conversation_landing_letters (
      id, conversation_id, model_id, letter_text, letter_hash, assistant_turn_id,
      landing_version, sent_at, created_at, updated_at
    ) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(
      SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)`)
      .bind(landingId, conversationId, modelId, letterText, letterHash, turnId, landingVersion, timestamp, timestamp, timestamp,conversationId,nextJson),
    db.prepare(`UPDATE conversations SET updated_at = MAX(updated_at,?)
      WHERE id=? AND user_id=? AND deleted_at IS NULL AND EXISTS(
      SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)`)
      .bind(timestamp,conversationId,USER_ID,conversationId,nextJson),
  ];
  const results=await db.batch(statements);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1)throw new ChatStoreError('history_changed','登岛信保存时历史已变化；未覆盖原记录，也不会自动重新生成。',409);

  return {
    state,
    revision:await historyRevision(nextJson),
    assistant: {
      role: 'assistant',
      content: assistantText,
      id: assistantVariantId,
      ...(assistantModelId ? { model_id: assistantModelId } : {}),
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finish_reason: finishReason } : {}),
      ...(deskSlip ? { desk_slip: deskSlip } : {}),
      generation_source: 'landing',
    },
    landing: landingFromRow({
      model_id: modelId,
      letter_hash: letterHash,
      assistant_turn_id: turnId,
      landing_version: landingVersion,
      sent_at: timestamp,
    }),
  };
}
