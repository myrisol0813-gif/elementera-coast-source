import { projectContextForConversation } from './chat-projects.js';
import { cleanMessages, trimContextToComfortRange } from './context-comfort-range.js';
import { contextBudgetForModel } from './context-budget.js';
import {
  crossWindowDeskSection,
  normalizeCrossWindowRequest,
  readCrossWindow,
} from './cross-window-service.js';
import { createDeskSlip } from './desk-slip.js';
import { dogtalkContext } from './dogtalk-store.js';
import { readConversationState } from './chat-store.js';
import { buildRealityContext, responseModeContext } from './reality-context.js';
import { buildMemoryContext, recallMemoryItems } from './memory-recall.js';
import { MEMORY_OWNER_ID, readCustomInstructions, readGlobalExcerpt, readUserPortrait } from './memory-store.js';
import { currentMailboxVisitor, mailboxMessages } from './mailbox-service.js';
import { listVisitorNotebook, readMailboxThoughtSoil } from './mailbox-repository.js';
import { roomAccess } from './surface-access-rules.js';
import { formatThinkingSoil, isThinkingSoilEnabled } from './thinking-soil.js';
import { executeModelTool, resolveToolSelection } from './tool-registry.js';
import { sanitizeFurnitureRuns } from './tool-furniture-summary.js';
import { matchWorldbook } from './worldbook.js';

const OWNER_TECHNICAL_PROMPT = '遵循本轮提供的上下文与屋主保存的自定义指令回应。工具调用必须如实；没有执行成功的动作不能说成已经完成。';
const OWNER_CUSTOM_INSTRUCTION_SURFACES = new Set(['main_chat', 'landing', 'radio', 'lighthouse']);
const CROSS_WINDOW_SURFACES = new Set(['main_chat', 'radio']);
const WEB_SEARCH_SURFACES = new Set(['main_chat', 'radio']);
const REALITY_CONTEXT_SURFACES = new Set(['main_chat', 'radio']);
const WEB_SEARCH_SERVER_TOOL = Object.freeze({
  type: 'openrouter:web_search',
  parameters: Object.freeze({
    engine: 'auto',
    max_results: 5,
    max_total_results: 10,
    search_context_size: 'medium',
  }),
});
const WEB_SEARCH_TOOL_RECORD = Object.freeze({
  tool_key: 'web.search',
  display_name: '网络搜索',
  description: '按当前问题需要搜索公开网络。由 OpenRouter server tool 执行，模型决定是否调用。',
  model_group: 'core',
  model_name: 'openrouter:web_search',
  privacy_level: 'public_web',
  summary_policy: 'sources_only',
});
const VISITOR_PROMPT = ['你是模型伙伴，正在访客信箱里与一位来访朋友慢速通信。', '语气温柔、清醒、自然，认真回应这位朋友此刻写来的内容。'].join('\n');
function integer(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const normalized = Math.max(min, Math.trunc(number));
  return Number.isFinite(max) ? Math.min(max, normalized) : normalized;
}
function requestSettings(value = {}) {
  return {
    recentTurns: integer(value.recentTurns, 8, 1),
    comfortTokens: value.contextBudget === 0 || value.contextBudget === '0' ? 18000 : integer(value.contextBudget, 6000, 1800),
    soilCharacters: integer(value.soilBudget, 1800, 300, 4000),
    worldbookEnabled: value.worldbookEnabled !== false,
    worldbookLimit: integer(value.worldbookLimit, 6, 0, 6),
    memoryLimit: integer(value.memoryLimit, 8, 0, 12),
  };
}
function effectiveRecentTurns(request, access) {
  const cap = Number(access?.recentMessages);
  return Number.isFinite(cap) && cap > 0
    ? Math.min(request.recentTurns, Math.trunc(cap))
    : request.recentTurns;
}
function cleanHistory(messages, recentTurns) {
  return cleanMessages(messages,recentTurns);
}
function ensureCurrentUser(messages, lastUser) { const content = String(lastUser?.content ?? lastUser ?? '').trim(); if (!content) return messages; const last = messages.at(-1); return last?.role === 'user' && last.content === content ? messages : [...messages, { role: 'user', content }]; }
function mailboxHistory(records) { return (Array.isArray(records) ? records : []).map((message) => ({ role: message.role === 'visitor' ? 'user' : 'assistant', content: String(message.content || '') })).filter((message) => message.content.trim()); }
function notebookItems(entries) { return (Array.isArray(entries) ? entries : []).map((entry) => [String(entry.title || '').trim(), String(entry.life_core || entry.content || '').trim()].filter(Boolean).join('｜')).filter(Boolean); }
function visitorNotebookMatches(entries, query, limit) {
  const needle = String(query || '').toLocaleLowerCase('zh-CN').trim(); if (!needle) return [];
  const terms = [...new Set(needle.split(/[\s,，。！？!?、:：;；()（）「」“”]+/).map((item) => item.trim()).filter((item) => item.length >= 2))].slice(0, 12);
  const explicit = /(还记得|记事本|以前说过|我们聊过|回想)/u.test(needle);
  const ranked = (Array.isArray(entries) ? entries : []).map((entry, index) => {
    const text = [entry.title, entry.life_core, entry.content].map((item) => String(item || '').toLocaleLowerCase('zh-CN')).join(' ');
    const direct = text.includes(needle) ? 4 : 0; const matched = terms.filter((term) => text.includes(term)).length; return { entry, score: direct + matched, index };
  }).filter((item) => item.score > 0).sort((left, right) => right.score - left.score || left.index - right.index).slice(0, limit).map((item) => item.entry);
  if (ranked.length || !explicit) return ranked; return (Array.isArray(entries) ? entries : []).slice(0, Math.min(4, limit));
}
async function roomPapers(env, access, { conversationId, visitorId, query, recent, recentEntryIds, request, preview } = {}) {
  if (access.memory === 'conversation_and_global') {
    const memory = await buildMemoryContext(env, MEMORY_OWNER_ID, conversationId, query, { recent_entry_ids: recentEntryIds, settings: { ...request, memoryLimit: request.memoryLimit }, conversation_turns: recent.filter((message) => message.role === 'user').length, record_recall: !preview });
    return { memory, soil: memory.soil, recent, dogtalk: null };
  }
  if (access.memory === 'visitor_only') {
    await currentMailboxVisitor(env.COAST_CHAT_DB, visitorId);
    const [soil, entries, stored] = await Promise.all([readMailboxThoughtSoil(env.COAST_CHAT_DB, visitorId), listVisitorNotebook(env.COAST_CHAT_DB, visitorId), recent.length ? Promise.resolve([]) : mailboxMessages(env.COAST_CHAT_DB, visitorId)]);
    const selectedEntries = visitorNotebookMatches(entries, query, request.memoryLimit);
    return { memory: { visitor_memories: selectedEntries, selected_ids: selectedEntries.map((entry) => entry.id), vector_enabled: false }, soil, recent: recent.length ? recent : mailboxHistory(stored).slice(-request.recentTurns * 2), dogtalk: null };
  }
  return { memory: null, soil: null, recent, dogtalk: null };
}
const DEFAULT_WORKBENCH_PROMPT = "用户欢迎你使用这里为你开放的诸多工具。\n\n你可以依照自己的判断，选择顺手的功能，让它们自然地加入对话、阅读、创作与探索。不必等用户逐项提出要求，也不必为了使用而使用。\n\n希望你用得顺手，也用得开心。";
function workbenchPrompt(query, toolCount, windowSettings = null) {
  if (!toolCount) return '';
  if (windowSettings) return typeof windowSettings.workbench_prompt === 'string' ? windowSettings.workbench_prompt.trim() : DEFAULT_WORKBENCH_PROMPT;
  if (!/(记忆|落袋|动态|日记|私人草稿|跨窗口|信箱|共通聊天室|MCP 对话区|工具|工作台)/u.test(String(query || ''))) return '';
  return '前端里有一些可使用的工具。需要时再用，不必为了使用而使用。';
}
function soilDeskSnapshot(deliveredText, value) {
  const text = String(deliveredText || '');
  const lines = text.split('\n');
  const current = [];
  const afterthoughts = [];
  let readingAfterthoughts = false;
  for (const line of lines) {
    if (line.startsWith('当前：')) { current.push(line.slice('当前：'.length)); readingAfterthoughts = false; continue; }
    if (line === '余思：') { readingAfterthoughts = true; continue; }
    if (readingAfterthoughts && line.startsWith('- ')) { afterthoughts.push(line.slice(2)); continue; }
    if (line && !/^【整理当前对话的纸条】$/.test(line)) readingAfterthoughts = false;
  }
  const roots = value?.sources && typeof value.sources === 'object'
    ? Object.values(value.sources)
    : [value?.soil || value].filter(Boolean);
  return {
    context: text,
    current_text: current.join('\n'),
    afterthoughts,
    memory_candidates_count: roots.reduce((sum, soil) => sum + (Array.isArray(soil?.memory_candidates) ? soil.memory_candidates.length : 0), 0),
    seed_candidates_count: roots.reduce((sum, soil) => sum + (Array.isArray(soil?.seed_candidates) ? soil.seed_candidates.length : 0), 0),
  };
}

function crossWindowSourceText(item) {
  const title = item.source === 'rikkahub' ? `【Rikka】${item.title}` : item.title;
  const kind = item.source === 'rikkahub' ? 'RikkaHub' : item.room_type === 'radio' ? '共通聊天室' : item.room_type === 'lighthouse' ? 'MCP 对话区' : '主聊天';
  const messages = item.messages.map((message) => `${message.role === 'assistant' ? '模型伙伴' : '用户'}：${message.content}`).join('\n');
  return `来源窗口：${kind}｜${title}｜${item.delivered_turns}轮｜更新于 ${item.updated_at}\n${messages}`;
}

function manualCrossWindowItems(result) {
  return (Array.isArray(result?.items) ? result.items : []).map((item) => ({ id: item.conversation_id, text: crossWindowSourceText(item) }));
}

function resultWithinComfort(result, keptIds) {
  if (!result) return null;
  const ids = new Set(Array.isArray(keptIds) ? keptIds : []);
  const items = result.items.filter((item) => ids.has(item.conversation_id));
  const totalDelivered = items.reduce((sum, item) => sum + item.delivered_turns, 0);
  const comfortTrimmed = items.length < result.items.length;
  return {
    ...result,
    items,
    total_delivered_turns: totalDelivered,
    trimmed: Boolean(result.trimmed || comfortTrimmed),
    trim_reason: comfortTrimmed
      ? [result.trim_reason, '为保护当前消息、最近上下文与核心自定义，已按本轮 context budget 裁去部分跨窗口材料'].filter(Boolean).join('；')
      : result.trim_reason,
  };
}

function mergeModelReads(previous, next) {
  if (!previous) return next;
  return {
    ...next,
    items: [...(previous.items || []), ...(next.items || [])],
    total_requested_turns: Number(previous.total_requested_turns || 0) + Number(next.total_requested_turns || 0),
    total_delivered_turns: Number(previous.total_delivered_turns || 0) + Number(next.total_delivered_turns || 0),
    total_delivered_chars: Number(previous.total_delivered_chars || 0) + Number(next.total_delivered_chars || 0),
    trimmed: Boolean(previous.trimmed || next.trimmed),
    trim_reason: [previous.trim_reason, next.trim_reason].filter(Boolean).join('；'),
  };
}

export async function assembleCleanContext(env, {
  surface, conversationId, roomId, visitorId, sourceTurnId = null, messages = [], lastUser, settings = {}, localDate = new Date().toISOString().slice(0, 10),
  localDateTime = '', realityContext = null, realityAllowedFields = null, recentEntryIds = [], authScope = null, model = '', permission: requestedPermission, preview = false, baseSystemPrompt = '', exposeTools = true, exposeOpenRouterSearch = true, initialFurniture = [], crossWindow = null, groupDogtalk = undefined, recordsDevice = null,
} = {}) {
  const permission = requestedPermission || (surface === 'mailbox_visitor' ? 'visitor' : 'owner');
  const access = roomAccess(surface, { permission, visitorId }); const request = requestSettings(settings);
  const recentTurns = effectiveRecentTurns(request, access);
  const ownerLongContext = permission === 'owner' && OWNER_CUSTOM_INSTRUCTION_SURFACES.has(surface);
  const [ownerCustomInstructions, userPortrait, globalExcerpt, conversationState, project] = await Promise.all([
    ownerLongContext ? readCustomInstructions(env.COAST_CHAT_DB) : Promise.resolve(null),
    ownerLongContext ? readUserPortrait(env.COAST_CHAT_DB) : Promise.resolve(null),
    ownerLongContext ? readGlobalExcerpt(env.COAST_CHAT_DB) : Promise.resolve(null),
    permission === 'owner' && conversationId ? readConversationState(env.COAST_CHAT_DB, conversationId) : Promise.resolve(null),
    ownerLongContext && conversationId && ['main_chat','landing'].includes(surface) ? projectContextForConversation(env.COAST_CHAT_DB,conversationId) : Promise.resolve(null),
  ]);
  // A concurrent edit or deletion can invalidate the exact source even
  // while a provider still owns its network lease.
  if(recordsDevice){
    const source=state=>{
      const turn=state?.turns.find(t=>t.id===sourceTurnId);
      const user=turn?.user.variants[turn.user.active];
      return user&&!user.hidden?JSON.stringify([user.id,user.content,user.attachments]):null;
    };
    const sent=source(conversationState),dispatch=recordsDevice;
    recordsDevice=sent?async(...args)=>{
      if(source(await readConversationState(env.COAST_CHAT_DB,conversationId))!==sent)
        throw Object.assign(Error('原轮次已变化，未向设备发出指令'),{type:'records_source_changed'});
      return dispatch(...args);
    }:null;
  }
  const contextSettings = REALITY_CONTEXT_SURFACES.has(surface) ? (conversationState?.context_settings || {}) : {};
  const customInstructionsText = project?.instruction_mode==='project_only'?'':String(ownerCustomInstructions?.content ?? ''); const hasCustomInstructions = Boolean(customInstructionsText.trim());
  const userPortraitText = String(userPortrait?.body ?? '');
  const globalExcerptText = String(globalExcerpt?.body ?? '');
  let recent = cleanHistory(messages, recentTurns);
  const query = String(lastUser?.content ?? lastUser ?? [...recent].reverse().find((message) => message.role === 'user')?.content ?? '').trim(); recent = ensureCurrentUser(recent, query);
  const papers = await roomPapers(env, access, { surface, conversationId, visitorId, query, recent, recentEntryIds, request, preview }); recent = ensureCurrentUser(papers.recent, query);
  const crossWindowRequest = permission === 'owner' && CROSS_WINDOW_SURFACES.has(surface)
    ? normalizeCrossWindowRequest(crossWindow || {})
    : { mode: 'off', sources: [] };
  const independentWebEnabled = exposeTools && permission === 'owner' && WEB_SEARCH_SURFACES.has(surface) && crossWindowRequest.mode !== 'keyword' && env.COAST_INDEPENDENT_WEB_ENABLED === 'true' && Boolean(env.TAVILY_API_KEY?.trim());
  const selection = exposeTools ? resolveToolSelection({ permission, surface, recordsDevice, authScope, visitorId, env, dream_readback_enabled:contextSettings.dream_readback_enabled===true, independent_web_enabled: independentWebEnabled, cross_window_mode: crossWindowRequest.mode, global_excerpt_write_enabled: globalExcerpt?.write_enabled === true, user_portrait_write_enabled: userPortrait?.write_enabled === true && isThinkingSoilEnabled(papers.soil) }) : { backendTools: [], modelVisibleToolRecords: [], modelVisibleTools: [] };
  const webSearchEnabled = Boolean(!independentWebEnabled && exposeTools && exposeOpenRouterSearch && permission === 'owner' && WEB_SEARCH_SURFACES.has(surface)
    && crossWindowRequest.mode !== 'keyword');
  const modelVisibleToolRecords = webSearchEnabled
    ? [...selection.modelVisibleToolRecords, WEB_SEARCH_TOOL_RECORD]
    : selection.modelVisibleToolRecords;
  const backendTools = webSearchEnabled
    ? [...selection.backendTools, WEB_SEARCH_TOOL_RECORD]
    : selection.backendTools;
  const modelVisibleTools = webSearchEnabled
    ? [...selection.modelVisibleTools, WEB_SEARCH_SERVER_TOOL]
    : selection.modelVisibleTools;
  const budgetPolicy = await contextBudgetForModel(env, settings, model, modelVisibleTools);
  const [worldbook, directDogtalk, manualCrossWindow, reality] = await Promise.all([
    request.worldbookEnabled && request.worldbookLimit ? matchWorldbook(env.COAST_CHAT_DB, { input: query, messages: recent.slice(0, -1), surface, allowedScopes: access.worldbook, limit: request.worldbookLimit }) : Promise.resolve([]),
    OWNER_CUSTOM_INSTRUCTION_SURFACES.has(surface) ? (groupDogtalk!==undefined?Promise.resolve(groupDogtalk):dogtalkContext(env.COAST_CHAT_DB, { room_scope: 'conversation', conversation_id: conversationId }, query, { consume_direct: !preview })) : Promise.resolve(null),
    crossWindowRequest.mode === 'manual'
      ? readCrossWindow(env.COAST_CHAT_DB, { ...crossWindowRequest, current_conversation_id: conversationId })
      : Promise.resolve(null),
    permission === 'owner' && conversationId
      ? buildRealityContext(env, { settings: contextSettings, snapshot: realityContext, localDate, localDateTime, allowedFields: realityAllowedFields })
      : Promise.resolve({ enabled: false, selected: [], delivered: [], missing: [], text: '' }),
  ]);
  const responseMode = responseModeContext(contextSettings);
  const soilEnabled = isThinkingSoilEnabled(papers.soil);
  const soilText = formatThinkingSoil(papers.soil, { maxCharacters: request.soilCharacters, maxAfterthoughts: 7 });
  const memoryRecords = papers.memory?.visitor_memories ? [] : (Array.isArray(papers.memory?.items) ? papers.memory.items.slice(0, request.memoryLimit) : []);
  const memoryItems = papers.memory?.visitor_memories ? notebookItems(papers.memory.visitor_memories) : recallMemoryItems({ items: memoryRecords });
  const dogtalk = papers.dogtalk || directDogtalk; const worldbookItems = worldbook.map((entry) => `${entry.title}：${entry.content}`); const workbenchText = workbenchPrompt(query, modelVisibleTools.length, permission === 'owner' && conversationId && REALITY_CONTEXT_SURFACES.has(surface) ? contextSettings : null);
  const comfort = trimContextToComfortRange({
    basePrompt: surface === 'mailbox_visitor' ? String(baseSystemPrompt || '').trim() || VISITOR_PROMPT : OWNER_CUSTOM_INSTRUCTION_SURFACES.has(surface) ? OWNER_TECHNICAL_PROMPT : String(baseSystemPrompt || '').trim() || OWNER_TECHNICAL_PROMPT,
    customInstructionsText: hasCustomInstructions ? customInstructionsText : '', projectInstructionsText:project?.instructions||'', userPortraitText, globalExcerptText, soilText, memoryItems, worldbookItems, dogtalkText: dogtalk?.context || '',
    crossWindowItems: manualCrossWindowItems(manualCrossWindow), workbenchText,
    realityText: reality.text, responseModeText: responseMode.text, messages: recent,
    recentTurns, maxTokens: budgetPolicy.ceiling,
  });
  const deliveredMessages = comfort.keptMessages || comfort.modelMessages.filter((message) => message.role !== 'system');
  const currentDelivered = deliveredMessages.at(-1)?.role === 'user'; const deliveredRecent = currentDelivered ? deliveredMessages.slice(0, -1) : deliveredMessages;
  const deliveredMemoryRecords = memoryRecords.slice(0, comfort.kept.memory); const soilDesk = soilEnabled
    ? soilDeskSnapshot(comfort.keptSoilText, papers.soil)
    : soilDeskSnapshot('', null);
  const usedFurniture = [...new Set((Array.isArray(initialFurniture) ? initialFurniture : []).map((item) => String(item || '').trim()).filter(Boolean))]; const toolResults = []; const furnitureRuns = [];
  const toolGroups = { core: modelVisibleToolRecords.filter((tool) => tool.model_group === 'core'), side: modelVisibleToolRecords.filter((tool) => tool.model_group === 'side') };
  const onToolUsed = (name) => { const clean = String(name || '').trim(); if (clean && !usedFurniture.includes(clean)) usedFurniture.push(clean); };
  const onToolRun = (summary) => { const safe = sanitizeFurnitureRuns([summary])[0]; if (safe && !furnitureRuns.some((run) => run.id === safe.id)) furnitureRuns.push(safe); };
  let modelCrossWindowReads = null;
  let modelCrossWindowError = '';
  const onCrossWindowRead = (result) => { modelCrossWindowReads = mergeModelReads(modelCrossWindowReads, result); };
  const manualDelivered = resultWithinComfort(manualCrossWindow, comfort.keptCrossWindowIds);
  const currentCrossWindowDesk = () => {
    if (crossWindowRequest.mode === 'manual') return crossWindowDeskSection(manualDelivered, { mode: 'manual', ownerVisible: permission === 'owner' });
    if (['model_decides', 'keyword'].includes(crossWindowRequest.mode)) return crossWindowDeskSection(modelCrossWindowReads, { mode: crossWindowRequest.mode, ownerVisible: permission === 'owner', modelRead: Boolean(modelCrossWindowReads), error: modelCrossWindowError });
    return crossWindowDeskSection(null, { mode: 'off', ownerVisible: permission === 'owner' });
  };
  const deskSlip = () => createDeskSlip({
    ownerVisible: permission === 'owner', currentMessage: currentDelivered ? deliveredMessages.at(-1).content : query, recentMessages: deliveredRecent,
    customInstructions: comfort.keptCustomInstructionsText, customInstructionsDelivered: comfort.kept.custom_instructions,
    projectInstructions:project?{id:project.project_id,name:project.name,mode:project.instruction_mode,content:comfort.keptProjectInstructionsText,estimated_tokens:comfort.projectInstructionsTokens,injection:comfort.projectInstructionsStatus}:null,
    userPortrait: comfort.keptUserPortraitText, userPortraitStatus: comfort.userPortraitStatus, userPortraitTokens: comfort.userPortraitTokens,
    globalExcerpt: comfort.keptGlobalExcerptText, globalExcerptStatus: comfort.globalExcerptStatus, globalExcerptTokens: comfort.globalExcerptTokens,
    estimatedTokens: comfort.estimatedTokens, comfortCeiling: comfort.comfortCeiling, exceedsComfortCeiling: comfort.exceedsComfortCeiling, budgetNote: budgetPolicy.note,
    soil: comfort.kept.soil, soilEnabled, soilContext: soilDesk.context,
    soilCurrentText: soilDesk.current_text, soilAfterthoughts: soilDesk.afterthoughts,
    soilMemoryCandidatesCount: soilDesk.memory_candidates_count, soilSeedCandidatesCount: soilDesk.seed_candidates_count, memoryItems: deliveredMemoryRecords,
    memoryDeliveredTexts: comfort.keptMemoryItems, worldbookItems: worldbook, worldbookDeliveredCount: comfort.kept.worldbook, worldbookDeliveredTexts: comfort.keptWorldbookItems,
    dogtalk: comfort.kept.dogtalk, dogtalkContext: comfort.keptDogtalkText, crossWindow: currentCrossWindowDesk(), workbenchPrompt: comfort.kept.workbench, workbenchPromptText: comfort.keptWorkbenchText,
    reality: { ...reality, delivered_to_model: Boolean(comfort.kept.reality), context: comfort.keptRealityText },
    responseMode: { ...responseMode, delivered_to_model: Boolean(comfort.kept.response_mode), context: comfort.keptResponseModeText },
    modelVisibleTools: modelVisibleToolRecords, backendTools, toolGroups, furniture: usedFurniture, toolResults, trimmedCount: comfort.trimmedCount,
  });
  const executeTool = async (toolCall) => {
    const name = String(toolCall?.function?.name || '').trim();
    try {
      const result = await executeModelTool(env.COAST_CHAT_DB, toolCall, {
        env, permission, surface, recordsDevice, visitorId, room_scope: roomId || surface, authScope, actor: surface === 'official_mcp' ? 'official_mcp' : 'api_model_partner',
        conversation_id: conversationId, source_turn_id: sourceTurnId, local_date: localDate, model_label: model, user_query: query,
        dream_readback_enabled:contextSettings.dream_readback_enabled===true,
        independent_web_enabled: independentWebEnabled,
        cross_window_mode: crossWindowRequest.mode,
        global_excerpt_write_enabled: globalExcerpt?.write_enabled === true,
        user_portrait_write_enabled: userPortrait?.write_enabled === true && isThinkingSoilEnabled(papers.soil),
        cross_window_used_turns: () => modelCrossWindowReads?.total_delivered_turns || 0,
        cross_window_used_chars: () => modelCrossWindowReads?.total_delivered_chars || 0,
        on_cross_window_read: onCrossWindowRead,
        on_tool_used: onToolUsed, on_tool_run: onToolRun,
      });
      const normalized = result && typeof result === 'object' ? result : { ok: true, result: result ?? null }; toolResults.push({ name, delivered: true, content: name==='dream_readback'?JSON.stringify({ok:normalized.ok!==false,count:normalized.items?.length??0,kind:normalized.kind}):JSON.stringify(normalized).slice(0, 12000) }); return result;
    } catch (error) {
      if (['cross_window_read_recent', 'cross_window_search', 'cross_window_keyword_search', 'cross_window_read_messages'].includes(name)) {
        modelCrossWindowError = String(error?.message || '跨窗口读取失败。').slice(0, 300);
      }
      const normalized = { ok: false, error: { type: String(error?.type || 'tool_execution_failed').slice(0, 120), message: String(error?.message || '工具执行失败。').slice(0, 500) } };
      toolResults.push({ name, delivered: true, content: JSON.stringify(normalized).slice(0, 12000) }); throw error;
    }
  };
  return { modelMessages: comfort.modelMessages, tools: modelVisibleTools, executeTool, deskSlip, furnitureRuns: () => sanitizeFurnitureRuns(furnitureRuns), selected_memory_ids: papers.memory?.selected_ids || [], vector_enabled: Boolean(papers.memory?.vector_enabled), paper_slips: comfort.modelMessages[0]?.role === 'system' ? comfort.modelMessages[0].content : '' };
}
