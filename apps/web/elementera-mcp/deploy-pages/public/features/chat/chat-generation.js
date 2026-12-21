import { capturePlayback } from '../records-player.js';
import { createManualImageSender, prepareAutonomousImageTurn, imageToolSucceeded } from './chat-manual-image.js';
import { readReservedMediaRebase, ownsVariant } from './chat-media-rebase.js';
import { API, requestJson } from '../../core/api.js';
import { activeBranch, onlineHistoryFits, appendAssistantVariant, appendTurn, updateAssistantVariant } from '../chat-state.js';
import { DEFAULT_MODEL, isImageModel } from './chat-profile.js';
import { contextMessages as buildContextMessages } from './chat-context.js';
import { chatRequestContext as buildChatRequestContext } from './chat-request-context.js';
import { requestChatResult } from './chat-stream.js';
import { runChatStreamFlow } from './chat-stream-flow.js';
import { createReplySequenceGenerator } from './chat-reply-sequence-generation.js';
import { localDateKey, localDateTimeKey } from './chat-local-time.js';
import { createChatTitleLanding } from './chat-title-landing.js';

const CONNECTING_TEXT = '正在连接当前模型……';

function soilIsBlank(soil = {}) {
  return !String(soil.current_text || '').trim()
    && !(Array.isArray(soil.hand_seeds) && soil.hand_seeds.length)
    && !String(soil.do_not_repeat || '').trim()
    && !(Array.isArray(soil.pocket_candidates) && soil.pocket_candidates.length);
}

function crossWindowFailureSection(error, deskSlip) {
  const candidates = [deskSlip?.cross_window, error?.details?.cross_window, error?.details?.details?.cross_window];
  return candidates.find((section, index) => section && typeof section === 'object' && (index !== 0 || section.mode !== 'off')) || null;
}

function visibleCrossWindowFailure(error, deskSlip) {
  const section = crossWindowFailureSection(error, deskSlip);
  if (!section || section.status !== '递送失败') return '';
  const requested = Math.max(0, Number(section.requested_turns ?? section.total_requested_turns) || 0);
  const loaded = Math.max(0, Number(section.loaded_turns ?? section.total_loaded_turns) || 0);
  const attempted = Math.max(0, Number(section.attempted_delivered_turns ?? loaded) || 0);
  const chars = Math.max(0, Number(section.attempted_chars ?? section.loaded_chars) || 0);
  const estimated = Math.max(0, Number(section.attempted_estimated_tokens) || 0);
  const type = String(section.provider_error_type || error?.type || 'request_failed');
  const message = String(section.provider_error_message || error?.message || '模型请求失败。');
  const tooLong = ['provider_context_limit', 'provider_body_limit'].includes(String(section.failure_reason || ''));
  const head = tooLong
    ? '这轮跨窗口读取内容太长，provider / 模型未能完成回复。前端没有偷偷裁剪内容，也没有假装递完。'
    : '这轮跨窗口读取没有完成递送。前端没有偷偷裁剪内容，也没有假装递完。';
  return [
    head,
    `requested_turns=${requested}`,
    `loaded_turns=${loaded}`,
    `attempted_delivered_turns=${attempted}`,
    `attempted_chars=${chars}`,
    ...(estimated ? [`estimated_tokens=${estimated}`] : []),
    `provider_error_type=${type}`,
    `provider_error_message=${message}`,
  ].join('\n');
}

export function createChatGeneration({
  runtime,
  ui,
  toast,
  dogtalk,
  currentHistory,
  setHistory,
  composerState,
  renderMessages,
  patchAssistantStreamingText,
  renderConversationList,
  saveHistory,
  voice,
}) {
  const contextMessages = (history, turnId) => buildContextMessages(history, turnId, runtime.runSettings() || {});
  const chatRequestContext = (conversationId) => buildChatRequestContext(runtime.runSettings, runtime.recallHistory, conversationId);
  const { autoTitle, autoTitleFromLanding, sendLandingLetter } = createChatTitleLanding({
    runtime,
    composerState,
    chatRequestContext,
    setHistory,
    renderMessages,
    renderConversationList,
  });

  function patchGeneratedVariant(conversationId, turnId, appended, patch, { render = true } = {}) {
    const source = runtime.histories.get(conversationId);
    if (!ownsVariant(source,turnId,appended)||runtime.deletedIds.has(conversationId))return null;
    let latest = source;
    latest = updateAssistantVariant(latest, turnId, appended.userIndex, appended.assistantIndex, patch);
    setHistory(conversationId, latest);
    if (render) renderMessages(conversationId);
    return latest;
  }
  const generateSequence=createReplySequenceGenerator({runtime,toast,dogtalk,setHistory,composerState,renderMessages,patchAssistantStreamingText,saveHistory,voice,chatRequestContext,patchGeneratedVariant,autoTitle});

  async function generate(conversationId, turnId, { dogtalkSubmission = null, crossWindowSubmission = null, reality = capturePlayback(runtime.histories.get(conversationId)?.context_settings) } = {}) {
    if (runtime.generation || runtime.finalizing || runtime.deletedIds.has(conversationId)) return;
    const targetConversation = runtime.conversations.find((item) => item.id === conversationId);
    if (targetConversation?.room_type === 'lighthouse') return;
    const original = runtime.histories.get(conversationId);
    if(original&&!onlineHistoryFits(original)){toast('在线窗口剩余容量不足以生成回复，请保留历史并换新窗口。');return false;}
    if(original?.context_settings?.reply_sequence_enabled===true&&['main','radio'].includes(targetConversation?.room_type)&&targetConversation?.source!=='rikkahub')
      return generateSequence(conversationId,turnId,original,{dogtalkSubmission,crossWindowSubmission,reality});
    const appended = appendAssistantVariant(original, turnId, { content: CONNECTING_TEXT });
    if (!appended.turn || !appended.variant) return;
    setHistory(conversationId, appended.state);
    const controller = new AbortController();
    runtime.generation = { conversationId, turnId, userIndex: appended.userIndex, assistantIndex: appended.assistantIndex, controller };
    renderMessages(conversationId);
    composerState();
    const requestContext = chatRequestContext(conversationId);
    const streamingEnabled = requestContext.settings.streamingEnabled === true;
    const modelId = runtime.profile.current_chat_model || DEFAULT_MODEL;
    const payload = {
      conversation_id: conversationId,
      source_turn_id: turnId, ...(reality?{reality_context:reality}:{}),
      message_id: appended.variant.id,
      local_date: localDateKey(),
      local_datetime: localDateTimeKey(),
      model: modelId,
      messages: contextMessages(appended.state, turnId),
      attachment_ids: (activeBranch(appended.turn).user?.attachments || []).map((item) => item.id),
      recent_entry_ids: requestContext.recentEntryIds,
      settings: requestContext.settings,
      ...(dogtalkSubmission ? { dogtalk: dogtalkSubmission } : {}),
      ...(crossWindowSubmission ? { cross_window: crossWindowSubmission } : {}),
    };
    let patch, mediaBaseline=null;
    let generated = false;
    let finishReason = '';
    const streamState = {
      done: false,
      finishReason: '',
      partialContent: '',
      streamModelId: '',
      streamUsage: null,
      furnitureRuns: [],
      deskSlip: null,
    };
    try {
      mediaBaseline=prepareAutonomousImageTurn(runtime,original,appended,payload);
      if (streamingEnabled) {
        const streamed = await runChatStreamFlow({
          payload,
          signal: controller.signal,
          runtime,
          conversationId,
          turnId,
          appended,
          modelId,
          patchGeneratedVariant,
          patchAssistantStreamingText,
          state: streamState,
        });
        controller.signal.throwIfAborted();patch = streamed.patch;
        finishReason = streamState.finishReason;
        generated = true;
      } else {
        const data = await requestChatResult(payload,controller.signal,API.chat);
        controller.signal.throwIfAborted();finishReason = String(data?.finish_reason || '');
        if (runtime.currentId === conversationId) runtime.desk?.captureSlip(data.desk_slip);
        patch = {
          content: data?.message?.content || (data?.tool_results?.some(imageToolSucceeded) ? '' : '模型没有返回文本。'),
          errorDetail: '',
          model_id: data?.model || modelId,
          ...(data?.usage ? { usage: data.usage } : {}),
          finish_reason: finishReason,
          generation_source: 'chat',
          ...(Array.isArray(data?.furniture_runs) && data.furniture_runs.length ? { furniture_runs: data.furniture_runs } : {}),
          ...(data?.desk_slip && typeof data.desk_slip === 'object' ? { desk_slip: data.desk_slip } : {}),
        };
        const selected = Array.isArray(data?.memory?.selected_entry_ids) ? data.memory.selected_entry_ids.map(String) : [];
        const history = runtime.recallHistory.get(conversationId) || [];
        runtime.recallHistory.set(conversationId, [...history, selected].slice(-8));
        generated = true;
      }
    } catch (error) {
      const cancelled = error.name === 'AbortError';
      const failedDeskSlip = streamState.deskSlip && typeof streamState.deskSlip === 'object' ? streamState.deskSlip : null;
      const visibleFailure = cancelled ? '' : visibleCrossWindowFailure(error, failedDeskSlip);
      const partialContent = String(streamState.partialContent || '');
      patch = {
        content: streamingEnabled
          ? partialContent || (cancelled ? '已停止生成。' : visibleFailure || '消息生成失败，请稍后重试。')
          : (cancelled ? '已停止生成。' : visibleFailure || '消息生成失败，请稍后重试。'),
        errorDetail: cancelled ? '' : `${error.type || 'request_failed'}: ${error.message}`,
        model_id: streamState.streamModelId || modelId,
        ...(streamState.streamUsage ? { usage: streamState.streamUsage } : {}),
        finish_reason: cancelled ? 'cancelled' : 'error',
        generation_source: 'chat',
        ...(failedDeskSlip ? { desk_slip: failedDeskSlip } : {}),
      };
      finishReason = patch.finish_reason;
    }
    if (runtime.deletedIds.has(conversationId)||runtime.generation?.controller!==controller||!ownsVariant(runtime.histories.get(conversationId),turnId,appended)) {
      if (runtime.generation?.controller === controller) runtime.generation = null;
      composerState();
      return;
    }

    runtime.finalizing = true; runtime.finalizingConversationId = conversationId;
    try {
    const rebased = await readReservedMediaRebase(mediaBaseline, conversationId, {turnId,userId:activeBranch(appended.turn).user.id,messageId:appended.variant.id});
    if (runtime.deletedIds.has(conversationId) || !ownsVariant(runtime.histories.get(conversationId),turnId,appended)) return false;
    if (rebased) setHistory(conversationId, rebased);
    const latest = patchGeneratedVariant(conversationId, turnId, appended, patch, { render: false });
    if (runtime.generation?.controller === controller) runtime.generation = null;
    renderMessages(conversationId);
    composerState();
      if (!latest||!await saveHistory(conversationId, latest).then(() => !runtime.deletedIds.has(conversationId), () => false)) return false;
      renderMessages(conversationId);
    if (runtime.currentId === conversationId) runtime.desk?.onConversationChanged(latest, conversationId);
    if (generated) void voice?.load(conversationId, { force: true });
    if (generated) { dogtalk?.resetCrossWindow?.({ room_scope: 'conversation', conversation_id: conversationId }); autoTitle(conversationId, latest, turnId).catch(() => undefined); }
    if (generated) {
      let soilRefresh = null;
      try {
        soilRefresh = await (runtime.memory?.onReplyCompleted(conversationId, { modelId: patch.model_id || modelId }) || Promise.resolve(null));
      } catch (error) {
        console.warn('[memory:reply]', error);
        soilRefresh = { ok: false, reason: error?.type || 'soil_organize_failed' };
      }
      const soilFailed = soilRefresh?.ok === false;
      const lockedBlank = soilRefresh?.reason === 'manual_locked' && soilIsBlank(soilRefresh.soil);
      if (finishReason === 'length' && soilFailed) toast('回复已保存，整理当前对话的纸条已保底整理；下轮会继续自动整理。', 3200);
      else if (finishReason === 'length') toast('模型或供应商达到自身长度上限；可以点“重新生成”再生成一个版本。', 3200);
      else if (soilFailed) toast('回复已保存，整理当前对话的纸条已保底整理。', 3000);
      else if (lockedBlank) toast('整理当前对话的纸条目前为空且已手动锁定；恢复自动整理后会继续更新。', 3200);
    }
    return true;
    } finally { runtime.finalizing = false; runtime.finalizingConversationId = null; composerState(); }
  }

  async function send(text, attachments = []) {
    const content = String(text || '').trim();
    const attachmentList = (Array.isArray(attachments) ? attachments : []).filter((item) => item?.id).slice(0, 12);
    if ((!content && !attachmentList.length) || !runtime.currentId || runtime.generation || runtime.finalizing || !runtime.composerReady) return false;
    if (isImageModel(runtime.profile.current_chat_model, runtime.profile.model_box.image)) {
      toast('当前是生图模型，不能用于聊天。请切换聊天模型。');
      return false;
    }
    const target = { room_scope: 'conversation', conversation_id: runtime.currentId };
    const turnPapers = { reality:capturePlayback(currentHistory()?.context_settings), dogtalkSubmission: dogtalk?.submission(target, ui.dogtalk), crossWindowSubmission: dogtalk?.crossWindowSubmission?.(target, ui.dogtalk) };
    const appended = appendTurn(currentHistory(), content, {
      dogtalk_snapshot_id: turnPapers.dogtalkSubmission?.snapshot_id,
      message_source: 'owner_web',
      display_author: '屋主',
      attachments: attachmentList,
    });
    if(!onlineHistoryFits(appended.state,runtime.conversations.find(item=>item.id===runtime.currentId)?.room_type!=='lighthouse')){toast('在线窗口剩余容量不足，本条未发送。请保留历史并换新窗口。');return false;}
    setHistory(runtime.currentId, appended.state);
    composerState();
    renderMessages();
    const conversation = runtime.conversations.find((item) => item.id === runtime.currentId);
    const id = target.conversation_id;
    // Persist only the user turn before inference. The composer is accepted
    // independently of the model result, never by an empty assistant slot.
    const accepted=await saveHistory(id,appended.state).then(()=>!runtime.deletedIds.has(id),async()=>{
      // The optimistic UI is not proof of a committed user turn. Only an
      // authoritative readback may resolve an ambiguous write receipt.
      try{
        const fresh=await requestJson(API.history+'?conversation_id='+encodeURIComponent(id));
        if(runtime.deletedIds.has(id)||!fresh.history)return false;
        const original=activeBranch(appended.turn).user;
        const stored=fresh.history.turns?.find(t=>t.id===appended.turn.id);
        const actual=stored&&activeBranch(stored).user;
        setHistory(id,fresh.history);
        if(runtime.currentId===id)renderMessages(id);
        return !!actual&&actual.id===original.id&&actual.content===original.content&&JSON.stringify(actual.attachments||[])===JSON.stringify(original.attachments||[]);
      }catch{return false;}
    });
    if(accepted&&conversation?.room_type!=='lighthouse')await generate(id,appended.turn.id,turnPapers);
    if (runtime.currentId === id) dogtalk?.mountComposer(ui.dogtalk, target);
    return accepted === true;
  }

  const sendImage=createManualImageSender({runtime,toast,currentHistory,setHistory,composerState,renderMessages,saveHistory});
  return Object.freeze({ sendImage, contextMessages, chatRequestContext, patchGeneratedVariant, generate, sendLandingLetter, autoTitle, autoTitleFromLanding, send });
}
