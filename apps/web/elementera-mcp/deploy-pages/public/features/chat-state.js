import { clamp, id, sanitizeId } from '../core/dom.js';
import { selectedReplyGroup, replyAlternatives } from './chat/chat-reply-sequence.js';

const MAX_ERROR_DETAIL = 12000;
const MAX_VARIANTS = 20;
const MAX_DESK_SLIP_JSON = 256000;
const GENERATION_SOURCES = new Set(['chat', 'landing', 'relay', 'radio', 'lighthouse', 'other', 'dream_tide']);
const MESSAGE_SOURCES = new Set(['owner_web', 'official_mcp', 'rikkahub']);
const REALITY_CONTEXT_FIELDS = new Set([
  'date', 'time', 'battery', 'weather', 'location', 'recent_app', 'app_usage', 'calendar', 'steps', 'playback',
]);

const now = () => new Date().toISOString();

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
  return {
    reality_enabled: raw.reality_enabled === true,
    reality_fields: [...new Set((Array.isArray(raw.reality_fields) ? raw.reality_fields : [])
      .map((item) => String(item || '').trim())
      .filter((item) => REALITY_CONTEXT_FIELDS.has(item)))],
    short_reply_mode: raw.short_reply_mode === true,
    ...(raw.segmented_bubbles === true ? { segmented_bubbles: true } : {}),
    ...(Number.isSafeInteger(raw.sticker_display_size) && raw.sticker_display_size >= 64 && raw.sticker_display_size <= 256 ? { sticker_display_size: raw.sticker_display_size } : {}),
    ...(typeof raw.workbench_prompt === 'string' ? { workbench_prompt: raw.workbench_prompt.slice(0, 4000) } : {}),
    ...(raw.dream_readback_enabled === true ? { dream_readback_enabled: true } : {}),
    ...(raw.cross_window_auto === true ? { cross_window_auto: true } : {}),
    ...(raw.local_model_tools_enabled === true ? { local_model_tools_enabled: true } : {}),
    ...(raw.local_model_write_enabled === true ? { local_model_write_enabled: true } : {}),
    ...(raw.sticker_send_enabled === true ? { sticker_send_enabled: true } : {}),
    ...(raw.sticker_add_enabled === true ? { sticker_add_enabled: true } : {}),
    ...(raw.reply_sequence_enabled === true ? { reply_sequence_enabled: true } : {}),
    ...(Number.isSafeInteger(raw.reply_sequence_max_messages) && raw.reply_sequence_max_messages >= 1 && raw.reply_sequence_max_messages <= 20 ? { reply_sequence_max_messages: raw.reply_sequence_max_messages } : {}),
    ...(Number.isSafeInteger(raw.reply_sequence_tool_budget) && raw.reply_sequence_tool_budget >= 0 && raw.reply_sequence_tool_budget <= 128 ? { reply_sequence_tool_budget: raw.reply_sequence_tool_budget } : {}),
    ...(Number.isSafeInteger(raw.reply_sequence_token_budget) && raw.reply_sequence_token_budget >= 1 && raw.reply_sequence_token_budget <= 1000000 ? { reply_sequence_token_budget: raw.reply_sequence_token_budget } : {}),
    weather_city: String(raw.weather_city || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80),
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
    const idValue = sanitizeId(item?.id || '', 'attachment');
    const type = item?.type === 'image' ? 'image' : 'file';
    const name = String(item?.name || '附件').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 180);
    const mime = String(item?.mime || 'application/octet-stream').trim().slice(0, 120);
    const size = Math.max(0, Math.trunc(Number(item?.size) || 0));
    const storageKey = String(item?.storage_key || '').trim().slice(0, 220);
    const createdAt = typeof item?.created_at === 'string' ? item.created_at : now();
    if (!item?.id || !name || !storageKey) return null;
    const imageGeneration=type==='image'?normalizeImageGeneration(item.image_generation,assistantId):null;
    const sd=item.sticker_delivery;
    const stickerDelivery=type==='image'&&assistantId&&sd?.message_id===assistantId&&typeof sd.sticker_id==='string'&&/^sticker_[A-Za-z0-9_.:-]{1,152}$/.test(sd.sticker_id)?{message_id:assistantId,sticker_id:sd.sticker_id}:null;
    return {
      id: idValue,
      type,
      name,
      mime,
      size,
      storage_key: storageKey,
      created_at: createdAt,
      ...(imageGeneration?{image_generation:imageGeneration}:{}),
      ...(stickerDelivery?{sticker_delivery:stickerDelivery}:{}),
    };
  }).filter(Boolean);
}

function normalizeFurnitureRuns(value) {
  return (Array.isArray(value) ? value : []).slice(0, 16).map((run) => {
    const idValue = sanitizeId(run?.id || '', 'tool_run');
    const toolKey = String(run?.tool_key || '').trim().slice(0, 120);
    const label = String(run?.label || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!run?.id || !toolKey || !label) return null;
    const status = run?.status === 'error' ? 'error' : 'success';
    const items = (Array.isArray(run?.items) ? run.items : []).slice(0, 5).map((item) => ({ title: String(item?.title || '').replace(/\s+/g, ' ').trim().slice(0, 100), kind: String(item?.kind || '').replace(/\s+/g, ' ').trim().slice(0, 40) })).filter((item) => item.title);
    return { id: idValue, tool_key: toolKey, label, status, count: Math.max(1, Math.trunc(Number(run?.count) || 1)), items, extra_count: Math.max(0, Math.trunc(Number(run?.extra_count) || 0)), ...(status === 'error' ? { error_type: String(run?.error_type || 'tool_execution_failed').slice(0, 120) } : {}) };
  }).filter(Boolean);
}

export function normalizeVariant(value = {}, prefix = 'variant') {
  if (typeof value.content !== 'string') return null;
  const errorDetail = String(value.errorDetail || '').trim().slice(0, MAX_ERROR_DETAIL);
  const finishReason = String(value.finish_reason || '').trim().slice(0, 80);
  const modelId = String(value.model_id || '').trim().slice(0, 180);
  const modelEcho = prefix.startsWith("user") ? null : normalizePortableEcho(value.model_echo);
  const usage = normalizeUsage(value.usage, !!modelEcho);
  const generationSource = GENERATION_SOURCES.has(value.generation_source) ? value.generation_source : '';
  const dogtalkSnapshotId = value.dogtalk_snapshot_id
    ? sanitizeId(value.dogtalk_snapshot_id, 'dogtalk_snapshot')
    : '';
  const messageSource = MESSAGE_SOURCES.has(value.message_source) ? value.message_source : '';
  const displayAuthor = String(value.display_author || '').trim().slice(0, 180);
  const sourceModelLabel = String(value.source_model_label || '').trim().slice(0, 180);
  const furnitureRuns = normalizeFurnitureRuns(value.furniture_runs);
  const attachments = normalizeAttachments(value.attachments, prefix.startsWith('assistant') ? value.id : null);
  const voiceIds=generationSource==='dream_tide'&&prefix.startsWith('assistant')&&Array.isArray(value.voice_ids)?[...new Set(value.voice_ids.filter(id=>typeof id==='string'&&/^voice_dream_[A-Za-z0-9_.:-]{1,148}$/.test(id)))].slice(0,12):[];
  const deskSlip = normalizeDeskSlip(value.desk_slip);
  const seq=value.reply_sequence;
  const sequence=prefix.startsWith('assistant')&&seq&&typeof seq.id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(seq.id)&&Number.isInteger(seq.index)&&seq.index>=0&&seq.index<20?{id:seq.id,index:seq.index}:null;
  return {
    id: sanitizeId(value.id || id(prefix), prefix),
    content: value.content,
    created_at: typeof value.created_at === 'string' ? value.created_at : now(),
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

export function normalizeTurn(value = {}) {
  const userVariants = (Array.isArray(value?.user?.variants) ? value.user.variants : [])
    .map((variant) => normalizeVariant(variant, 'user'))
    .filter(Boolean);
  const branches = {};
  const active = {};
  for (let index = 0; index < Math.max(1, userVariants.length); index += 1) {
    const key = String(index);
    branches[key] = (Array.isArray(value?.assistant?.variantsByUserVariant?.[key])
      ? value.assistant.variantsByUserVariant[key]
      : [])
      .map((variant) => normalizeVariant(variant, 'assistant'))
      .filter(Boolean);
    active[key] = clamp(value?.assistant?.activeByUserVariant?.[key], branches[key].length || 1);
  }
  const wakeActivityId = typeof value.wake_activity_id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value.wake_activity_id) ? value.wake_activity_id : '';
  const turnType = value.turn_type === 'landing' ? 'landing' : value.turn_type === 'dream_tide' && !userVariants.length && wakeActivityId ? 'dream_tide' : '';
  return {
    id: sanitizeId(value.id || id('turn'), 'turn'),
    ...(turnType ? { turn_type: turnType, model_id: String(value.model_id || '').slice(0, 180) } : {}),
    ...(turnType === 'dream_tide' ? { wake_activity_id: wakeActivityId } : {}),
    user: {
      active: clamp(value?.user?.active, userVariants.length || 1),
      variants: userVariants,
    },
    assistant: {
      activeByUserVariant: active,
      variantsByUserVariant: branches,
    },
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
  return turns;
}

export function normalizeState(value = {}) {
  const raw = value?.history || value || {};
  const turns = (Array.isArray(raw.turns) ? raw.turns : [])
    .map(normalizeTurn)
    .filter((turn) => turn.user.variants.length || Object.values(turn.assistant.variantsByUserVariant).some((list) => list.length));
  keepCurrentDeskSlip(turns);
  return {
    version: 4,
    ...(typeof raw.history_revision==='string'&&/^[a-f0-9]{64}$/.test(raw.history_revision)?{history_revision:raw.history_revision}:{}),
    ...(Number.isSafeInteger(raw.history_capacity?.used_bytes)&&Number.isSafeInteger(raw.history_capacity?.limit_bytes)&&Number.isSafeInteger(raw.history_capacity?.remaining_bytes)?{history_capacity:{...raw.history_capacity}}:{}),
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : now(),
    context_settings: normalizeContextSettings(raw.context_settings),
    turns,
  };
}

export function createState() {
  return normalizeState();
}

export function activeBranch(turn) {
  const userIndex = clamp(turn?.user?.active, turn?.user?.variants?.length || 1);
  const key = String(userIndex);
  const assistants = turn?.assistant?.variantsByUserVariant?.[key] || [];
  const assistantIndex = clamp(turn?.assistant?.activeByUserVariant?.[key], assistants.length || 1);
  return {
    userIndex,
    key,
    user: turn?.user?.variants?.[userIndex] || null,
    assistants,
    assistantIndex,
    assistant: assistants[assistantIndex] || null,
  };
}

// Resolve only messages in the currently selected alternative.
export function selectedAssistantMessage(turn, messageId) {
  const branch=activeBranch(turn);
  if (!messageId) return branch.assistant;
  return selectedReplyGroup(branch.assistants,branch.assistantIndex).find(v=>v.id===messageId) || null;
}

export function activeMessages(value) {
  const result = [];
  for (const turn of normalizeState(value).turns) {
    const branch = activeBranch(turn);
    if (branch.user?.content) result.push({ role: 'user', ...branch.user });
    for (const assistant of selectedReplyGroup(branch.assistants, branch.assistantIndex)) {
      if (assistant.content) result.push({ role: 'assistant', ...assistant });
    }
  }
  return result;
}

export function appendTurn(value, content, metadata = {}) {
  const state = normalizeState(value);
  const turn = normalizeTurn({
    user: {
      active: 0,
      variants: [{
        content: String(content || '').trim(),
        dogtalk_snapshot_id: metadata.dogtalk_snapshot_id,
        message_source: metadata.message_source,
        display_author: metadata.display_author,
        source_model_label: metadata.source_model_label,
        attachments: metadata.attachments,
      }],
    },
    assistant: { activeByUserVariant: { 0: 0 }, variantsByUserVariant: { 0: [] } },
  });
  state.turns.push(turn);
  state.updated_at = now();
  return { state, turn };
}

export function editUserVariant(value, turnId, content) {
  const state = normalizeState(value);
  const turn = state.turns.find((item) => item.id === turnId);
  if (!turn) return { state, turn: null };
  const current = activeBranch(turn).user;
  const variant = normalizeVariant({
    content: String(content ?? ''),
    attachments: current?.attachments || [],
    message_source: current?.message_source,
    display_author: current?.display_author,
    dogtalk_snapshot_id: current?.dogtalk_snapshot_id,
  }, 'user');
  turn.user.variants.push(variant);
  const userIndex = turn.user.variants.length - 1;
  turn.user.active = userIndex;
  turn.assistant.variantsByUserVariant[String(userIndex)] = [];
  turn.assistant.activeByUserVariant[String(userIndex)] = 0;
  state.updated_at = now();
  return { state, turn };
}

export function deleteActiveUserVariant(value, turnId) {
  const state = normalizeState(value);
  const turnIndex = state.turns.findIndex((item) => item.id === turnId);
  const turn = state.turns[turnIndex];
  if (!turn) return state;
  const removedIndex = clamp(turn.user.active, turn.user.variants.length || 1);
  turn.user.variants.splice(removedIndex, 1);
  if (!turn.user.variants.length) {
    state.turns.splice(turnIndex, 1);
    state.updated_at = now();
    return state;
  }

  const branches = {};
  const active = {};
  for (let index = 0; index < turn.user.variants.length; index += 1) {
    const oldIndex = index >= removedIndex ? index + 1 : index;
    const list = turn.assistant.variantsByUserVariant[String(oldIndex)] || [];
    branches[String(index)] = list;
    active[String(index)] = clamp(turn.assistant.activeByUserVariant[String(oldIndex)], list.length || 1);
  }
  turn.user.active = Math.min(removedIndex, turn.user.variants.length - 1);
  turn.assistant.variantsByUserVariant = branches;
  turn.assistant.activeByUserVariant = active;
  state.updated_at = now();
  return state;
}

export function appendAssistantVariant(value, turnId, variantValue) {
  const state = normalizeState(value);
  const turn = state.turns.find((item) => item.id === turnId);
  if (!turn) return { state, turn: null, variant: null, assistantIndex: -1, userIndex: -1 };
  const branch = activeBranch(turn);
  const variant = normalizeVariant(variantValue, 'assistant');
  const list = turn.assistant.variantsByUserVariant[branch.key] || [];
  // A grouped history cannot be truncated through its first message.
  // Ordinary alternatives are retained; grouped reservation capacity is handled separately.
  if (list.length >= MAX_VARIANTS && (variant.reply_sequence || list.some(v=>v.reply_sequence))) {
    return { state, turn: null, variant: null, assistantIndex: -1, userIndex: -1 };
  }
  list.push(variant);
  turn.assistant.variantsByUserVariant[branch.key] = list;
  const assistantIndex = turn.assistant.variantsByUserVariant[branch.key].length - 1;
  turn.assistant.activeByUserVariant[branch.key] = assistantIndex;
  state.updated_at = now();
  return { state, turn, variant, assistantIndex, userIndex: branch.userIndex };
}

export function updateAssistantVariant(value, turnId, userIndex, assistantIndex, patch) {
  const state = normalizeState(value);
  const turn = state.turns.find((item) => item.id === turnId);
  const variant = turn?.assistant?.variantsByUserVariant?.[String(userIndex)]?.[assistantIndex];
  if (!variant) return state;
  if (typeof patch.content === 'string') variant.content = patch.content;
  if ('errorDetail' in patch) {
    const errorDetail = String(patch.errorDetail || '').trim().slice(0, MAX_ERROR_DETAIL);
    if (errorDetail) variant.errorDetail = errorDetail;
    else delete variant.errorDetail;
  }
  if ('liked' in patch) variant.liked = Boolean(patch.liked);
  if ('favorite' in patch) variant.favorite = Boolean(patch.favorite);
  if ('model_id' in patch) {
    const modelId = String(patch.model_id || '').trim().slice(0, 180);
    if (modelId) variant.model_id = modelId;
    else delete variant.model_id;
  }
  if ('usage' in patch) {
    const usage = normalizeUsage(patch.usage);
    if (usage) variant.usage = usage;
    else delete variant.usage;
  }
  if ('finish_reason' in patch) {
    const finishReason = String(patch.finish_reason || '').trim().slice(0, 80);
    if (finishReason) variant.finish_reason = finishReason;
    else delete variant.finish_reason;
  }
  if ('generation_source' in patch) {
    if (GENERATION_SOURCES.has(patch.generation_source)) variant.generation_source = patch.generation_source;
    else delete variant.generation_source;
  }
  if ('furniture_runs' in patch) {
    const furnitureRuns = normalizeFurnitureRuns(patch.furniture_runs);
    if (furnitureRuns.length) variant.furniture_runs = furnitureRuns;
    else delete variant.furniture_runs;
  }
  if ('desk_slip' in patch) {
    const deskSlip = normalizeDeskSlip(patch.desk_slip);
    if (deskSlip) variant.desk_slip = deskSlip;
    else delete variant.desk_slip;
  }
  keepCurrentDeskSlip(state.turns);
  state.updated_at = now();
  return state;
}

export function deleteActiveAssistantVariant(value, turnId) {
  const state = normalizeState(value);
  const turn = state.turns.find((item) => item.id === turnId);
  if (!turn) return state;
  const branch = activeBranch(turn);
  if (!branch.assistants.length) return state;
  const alternatives = replyAlternatives(branch.assistants);
  const selected = alternatives.findIndex(a => a.messages.includes(branch.assistant));
  const removed = new Set(alternatives[selected].messages.map(v=>v.id));
  const remaining = branch.assistants.filter(v=>!removed.has(v.id));
  const choices = replyAlternatives(remaining);
  turn.assistant.variantsByUserVariant[branch.key] = remaining;
  turn.assistant.activeByUserVariant[branch.key] = choices[Math.min(selected, choices.length-1)]?.activeIndex ?? 0;
  state.updated_at = now();
  return state;
}

export function switchVariant(value, turnId, kind, direction) {
  const state = normalizeState(value);
  const turn = state.turns.find((item) => item.id === turnId);
  if (!turn) return state;
  const delta = direction === 'next' ? 1 : -1;
  if (kind === 'user' && turn.user.variants.length > 1) {
    turn.user.active = (turn.user.active + delta + turn.user.variants.length) % turn.user.variants.length;
  }
  if (kind === 'assistant') {
    const branch = activeBranch(turn);
    const alternatives = replyAlternatives(branch.assistants);
    if (alternatives.length > 1) {
      const current = alternatives.findIndex(a=>a.messages.includes(branch.assistant));
      const next = (current + delta + alternatives.length) % alternatives.length;
      turn.assistant.activeByUserVariant[branch.key] = alternatives[next].activeIndex;
    }
  }
  state.updated_at = now();
  return state;
}

export function toggleAssistantReaction(value, turnId, reaction, messageId) {
  const state = normalizeState(value);
  const turn = state.turns.find((item) => item.id === turnId);
  if (!turn || !['liked', 'favorite'].includes(reaction)) return state;
  const assistant=selectedAssistantMessage(turn,messageId);
  if (!assistant) return state;
  assistant[reaction] = !assistant[reaction];
  state.updated_at = now();
  return state;
}

export function flatMessagesToState(messages = []) {
  let state = createState();
  let turn = null;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') continue;
    if (message.role === 'user') {
      const appended = appendTurn(state, message.content);
      state = appended.state;
      turn = appended.turn;
    } else if (turn) {
      state = appendAssistantVariant(state, turn.id, message).state;
    }
  }
  return normalizeState(state);
}

// Estimate the online snapshot before sending; the server checks its actual serialized bytes.
export function onlineHistoryFits(state,reply=true){
  const {history_revision,history_capacity,...snapshot}=state;
  return new TextEncoder().encode(JSON.stringify(snapshot)).length+(reply?32000:0)<=1800000;
}
