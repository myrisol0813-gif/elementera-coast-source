import {executeSelectedSingleTextRehearsal,readSelectedSingleAttempt,abandonSelectedSingleAttempt} from './chat-history-single.js';
import {getWritableHistoryRehearsal,writeSelectedHistoryTurn} from './chat-history-writable.js';
import {readHistoryTransport} from './chat-history-transport.js';
import { isChatProjectPath, routeChatProjects } from './chat-projects.js';
import { isChatPartitionPath, routeChatPartitions } from './chat-partitions.js';
import {isDreamTidePath,routeDreamTide} from './dream-tide-api.js';
import { attachImageTool } from './chat-image-tool.js';
import { attachStickerTools } from './chat-sticker-tool.js';
import { prepareReplyGroupDogtalk } from './dogtalk-store.js';
import { acquireSingleChatRun, maintainSingleChatRun, recoverSingleChatRuns } from './chat-single-run.js';
import { canonicalReplyContext, executeDurableReplyRun, isReplyRunActive, recoverStaleReplyRuns, reserveReplyMedia } from './chat-reply-run.js';
import {
  apiError,
  json,
  methodNotAllowed,
  readJson,
  requestBodyError,
  sameOrigin,
  unexpectedApiError,
} from './http.js';
import {
  DogtalkStoreError,
} from './dogtalk-store.js';
import {
  ChatAttachmentError,
  applyChatAttachmentsToMessages,
  attachmentDeskReceipt,
  attachmentReceiptOnFailure,
  deleteChatAttachment,
  getChatAttachmentRecord,
  resolveChatAttachmentsForModel,
  runManualImageGeneration,
  uploadChatAttachment,
} from './chat-attachments.js';
import {
  assembleCleanContext,
} from './context-assemble-clean.js';
import { estimateContextTokens as estimateTokens } from './context-comfort-range.js';
import { executeRegisteredTool } from './tool-registry.js';
import { encodeSseEvent } from './stream-format.js';
import { prepareNativeChatGpt, executeNativeChatGptTool, saveNativeChatGptEcho, routeNativeReplySequence, routeNativeSingleChatRun } from './native-chatgpt-chat.js';
import {
  ModelRequestError,
  modelErrorResponse,
  performFormalChat,
  performFormalChatStream,
  performFormalChatWithTools,
} from './models.js';
import {
  deleteModelEchoesForConversation,
  modelMetadataApi,
  saveModelEcho,
} from './model-metadata-api.js';
import { ChatSearchError, searchChatMessages } from './chat-search.js';
import {
  ChatStoreError,
  createConversation,
  deleteConversation,
  getConversation,
  hasChatDatabase,
  isDefaultTitle,
  listConversations,
  normalizeProfile,
  readLandingStatus,
  readConversationState,
  readVersionedHistory,
  readProfile,
  renameConversation,
  sanitizeId,
  sanitizeTitle,
  setGeneratedTitle,
  writeConversationState,
  writeHistoryTurnOperation,
  writeLandingExchange,
  writeProfile,
} from './chat-store.js';

const BODY_LIMIT = 2 * 1024 * 1024;
const CONVERSATIONS_PATH = '/api/chat/conversations';
const FORMAL_CHAT_PATH = '/api/chat';
const REPLY_SEQUENCE_PATH = '/api/chat/reply-sequence';
const PWA_REALITY_FIELDS = Object.freeze(['date', 'time', 'calendar']);
const LANDING_LETTER_PATH = '/api/chat/landing-letter';
const MODEL_METADATA_PATH = '/api/chat/message-metadata';
const ATTACHMENTS_PATH = '/api/chat/attachments';

function conversationSurface(roomType) {
  if (roomType === 'radio') return 'radio';
  if (roomType === 'lighthouse') return 'lighthouse';
  return 'main_chat';
}

async function body(request) {
  try {
    return await readJson(request, BODY_LIMIT);
  } catch (error) {
    const mapped = requestBodyError(error, {
      invalidType: 'invalid_request',
      invalidMessage: '请求体不是有效的 JSON。',
      tooLargeMessage: '请求体过大。',
    });
    throw new ChatStoreError(mapped.type, mapped.message, mapped.status);
  }
}

function requireSameOrigin(request) {
  if (!sameOrigin(request)) throw new ChatStoreError('forbidden', 'Forbidden.', 403);
}

function localDate(value) {
  const clean = String(value || '').trim();
  const parsed = new Date(`${clean}T00:00:00.000Z`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)
    && !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === clean) {
    return clean;
  }
  return new Date().toISOString().slice(0, 10);
}

async function conversations(request, env, pathname) {
  const suffix = decodeURIComponent(pathname.slice(CONVERSATIONS_PATH.length).replace(/^\//, ''));
  if (!suffix) {
    if (request.method === 'GET') return json({ ok: true, conversations: await listConversations(env.COAST_CHAT_DB) });
    if (request.method === 'POST') {
      requireSameOrigin(request);
      const value = await body(request);
      return json({ ok: true, conversation: await createConversation(env.COAST_CHAT_DB, value.title || '新聊天', value.room_type || 'main') }, 201);
    }
    return methodNotAllowed('GET, POST');
  }

  const conversationId = sanitizeId(suffix.split('/')[0], 'conversation');
  if (request.method === 'PATCH') {
    requireSameOrigin(request);
    const value = await body(request);
    return json({ ok: true, conversation: await renameConversation(env.COAST_CHAT_DB, conversationId, value.title || '新聊天') });
  }
  if (request.method === 'DELETE') {
    requireSameOrigin(request);
    const deleted = await deleteConversation(env.COAST_CHAT_DB, conversationId);
    await deleteModelEchoesForConversation(env, conversationId);
    return json({ ok: true, conversation: deleted, deleted: true });
  }
  return methodNotAllowed('PATCH, DELETE');
}

async function attachments(request, env, pathname) {
  const suffix = decodeURIComponent(pathname.slice(ATTACHMENTS_PATH.length).replace(/^\//, ''));
  const url = new URL(request.url);
  const conversationId = sanitizeId(
    request.method === 'POST'
      ? 'pending'
      : (url.searchParams.get('conversation_id') || ''),
    'conversation',
  );

  if (!suffix) {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    requireSameOrigin(request);
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > 10 * 1024 * 1024) {
      throw new ChatAttachmentError('file_too_large', '附件请求体超过当前上传上限。', 413);
    }
    let form;
    try {
      form = await request.formData();
    } catch {
      throw new ChatAttachmentError('attachment_form_invalid', '附件上传请求无法读取。', 400);
    }
    const targetConversationId = sanitizeId(form.get('conversation_id') || '', 'conversation');
    const file = form.get('file');
    const attachment = await uploadChatAttachment(env.COAST_CHAT_DB, targetConversationId, file);
    return json({ ok: true, attachment }, 201);
  }

  const attachmentId = sanitizeId(suffix.split('/')[0], 'attachment');
  const targetConversationId = sanitizeId(url.searchParams.get('conversation_id') || '', 'conversation');
  if (request.method === 'GET') {
    const row = await getChatAttachmentRecord(env.COAST_CHAT_DB, targetConversationId, attachmentId);
    const inline = row.kind === 'image' && (!row.archive_read_only || ['image/png','image/jpeg','image/webp','image/gif','image/avif'].includes(row.mime));
    const safeName = String(row.name || 'attachment').replace(/[\r\n"]/g, '_');
    const asciiName = safeName.replace(/[^\x20-\x7e]/g,'_').replace(/\\/g,'_');
    const disposition = row.archive_read_only ? `${inline?'inline':'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())}` : `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`;
    return new Response(row.data, {
      headers: {
        'Content-Type': row.mime || 'application/octet-stream',
        'Content-Length': String(row.size || 0),
        'Content-Disposition': disposition,
        'Cache-Control': row.archive_read_only?'private, no-store':'private, max-age=31536000, immutable',
        ...(row.archive_read_only?{'Content-Security-Policy':"sandbox; default-src 'none'"}:{}),
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  if (request.method === 'DELETE') {
    requireSameOrigin(request);
    const result = await deleteChatAttachment(env.COAST_CHAT_DB, targetConversationId, attachmentId);
    return json({ ok: true, ...result });
  }
  return methodNotAllowed('GET, DELETE');
}

async function history(request, env) {
  const operationView=new URL(request.url).searchParams.get('operation');
  if(operationView==='single-abandon'){
    if(request.method!=='POST')return methodNotAllowed('POST');
    requireSameOrigin(request);
    if(env.COAST_HISTORY_REHEARSAL_READ!=='1'||env.COAST_HISTORY_REHEARSAL_WRITE!=='1')throw new ChatStoreError('history_authority_unavailable','分段恢复暂不可写。',409);
    const q=new URL(request.url).searchParams,input=await body(request);
    return json({ok:true,source:'d1-segmented-v1',...await abandonSelectedSingleAttempt(env.COAST_CHAT_DB,{conversationId:q.get('conversation_id'),messageId:input.message_id,requestHash:input.request_sha})});
  }
  if(operationView==='single-status'){
    if(request.method!=='GET')return methodNotAllowed('GET');
    if(env.COAST_HISTORY_REHEARSAL_READ!=='1')throw new ChatStoreError('history_authority_unavailable','分段历史暂不可读。',409);
    const q=new URL(request.url).searchParams;
    return json({ok:true,source:'d1-segmented-v1',...await readSelectedSingleAttempt(env.COAST_CHAT_DB,{conversationId:q.get('conversation_id'),messageId:q.get('message_id'),requestHash:q.get('request_sha')})});
  }
  if(operationView!==null){
    if(request.method!=='POST')return methodNotAllowed('POST');
    requireSameOrigin(request);
    if(operationView!=='turn')throw new ChatStoreError('invalid_history_operation','未知历史操作。',400);
    const id=new URL(request.url).searchParams.get('conversation_id');
    const selected=await getWritableHistoryRehearsal(env.COAST_CHAT_DB,id);
    const expectedAuthority=request.headers.get('X-Coast-History-Authority');
    if(expectedAuthority!==null&&(expectedAuthority!=='d1-segmented-v1'||!selected))throw new ChatStoreError('history_authority_unavailable','分段权威已变化；不会退回旧写入接口。',409);
    const input=await body(request);
    if(selected){
      if(env.COAST_HISTORY_REHEARSAL_READ!=='1'||env.COAST_HISTORY_REHEARSAL_WRITE!=='1')throw new ChatStoreError('history_authority_unavailable','分段权威历史暂不可写，不写入旧副本。',409);
      return json({ok:true,source:'d1-segmented-v1',...await writeSelectedHistoryTurn(env.COAST_CHAT_DB,selected,input)});
    }
    return json({ok:true,source:'d1-json-v4',...await writeHistoryTurnOperation(env.COAST_CHAT_DB,id,input)});
  }
  if(new URL(request.url).searchParams.has('view')){
    if(request.method!=='GET')return methodNotAllowed('GET');
    return readHistoryTransport(request,env.COAST_CHAT_DB,{rehearsalRead:env.COAST_HISTORY_REHEARSAL_READ==='1',writeBodyLimit:env.COAST_HISTORY_REHEARSAL_WRITE==='1'?BODY_LIMIT:0,generationEnabled:env.COAST_HISTORY_REHEARSAL_GENERATE==='1'});
  }
  const conversationId = sanitizeId(new URL(request.url).searchParams.get('conversation_id') || '', 'conversation');
  if(await getWritableHistoryRehearsal(env.COAST_CHAT_DB,conversationId))throw new ChatStoreError('history_authority_unavailable','此窗口须使用分段历史接口；旧完整历史不可读写。',409);
  if (request.method === 'GET') {
    const {state,revision}=await readConversationState(env.COAST_CHAT_DB,conversationId,{withRevision:true});
    return json({ok:true,source:'d1-json-v4',history_revision:revision,history:{...state,conversation_id:conversationId,history_revision:revision}});
  }
  if (request.method === 'PUT') {
    requireSameOrigin(request);
    const {state,revision}=await writeConversationState(env.COAST_CHAT_DB,conversationId,await body(request),{deleteRevision:request.headers.get('X-Coast-Delete-Revision'),baseRevision:request.headers.get('X-Coast-Base-Revision'),withRevision:true});
    return json({ok:true,source:'d1-json-v4',history_revision:revision,history:{...state,conversation_id:conversationId,history_revision:revision}});
  }
  return methodNotAllowed('GET, PUT');
}

async function profile(request, env) {
  const db = env.COAST_CHAT_DB;
  if (request.method === 'GET') return json({ ok: true, profile: await readProfile(db) });
  if (request.method === 'PUT') {
    requireSameOrigin(request);
    const value = await body(request);
    const payload = value.profile || value;
    await writeProfile(db, normalizeProfile(payload));
    return json({ ok: true, profile: await readProfile(db) });
  }
  return methodNotAllowed('GET, PUT');
}

export function clipGeneratedTitle(value) {
  return Array.from(sanitizeTitle(value, '新聊天')).slice(0, 12).join('');
}

async function generatedTitle(env, user, assistant) {
  const prompt = `为下面这轮对话生成一个简短中文标题，12字以内，不要引号，不要句号，不要解释。\n用户：${String(user || '').slice(0, 1000)}\n助手：${String(assistant || '').slice(0, 1000)}`;
  const result = await performFormalChat(env, {
    model: 'openai/gpt-4.1-nano',
    messages: [{ role: 'user', content: prompt }],
    settings: { max_tokens: 40, temperature: 0.2 },
  });
  return {
    title: clipGeneratedTitle(result?.message?.content || ''),
    model_id: String(result?.model || 'openai/gpt-4.1-nano').slice(0, 180),
  };
}

async function title(request, env) {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  requireSameOrigin(request);
  const value = await body(request);
  const conversationId = sanitizeId(value.conversation_id || '', 'conversation');
  const conversation = await getConversation(env.COAST_CHAT_DB, conversationId);
  if (conversation.title_manual || conversation.title_generated_at || !isDefaultTitle(conversation.title)) {
    return json({ ok: true, skipped: true });
  }
  let generated;
  try {
    generated = await generatedTitle(env, value.user, value.assistant);
  } catch {
    return json({ ok: true, skipped: true, reason: 'title_generation_failed' });
  }
  return json({
    ok: true,
    conversation: await setGeneratedTitle(env.COAST_CHAT_DB, conversationId, generated.title, generated.model_id),
  });
}

function safeStreamError(error, crossWindow = null) {
  const value = error instanceof ModelRequestError
    ? { type: error.type, message: error.message }
    : { type: String(error?.type || 'stream_error'), message: String(error?.message || '流式生成中断，请稍后重试。') };
  if (!crossWindow) return value;
  return { ...value, details: { cross_window: crossWindow } };
}

function crossWindowFailureReason(type) {
  if (type === 'context_length_exceeded') return 'provider_context_limit';
  if (type === 'request_body_too_large' || type === 'body_too_large') return 'provider_body_limit';
  if (type === 'provider_timeout') return 'provider_timeout';
  if (type === 'stream_incomplete') return 'stream_incomplete';
  if (type === 'empty_model_reply') return 'empty_model_reply';
  return 'provider_error';
}

function estimatedModelTokens(assembled) {
  return (Array.isArray(assembled?.modelMessages) ? assembled.modelMessages : [])
    .reduce((sum, message) => sum + estimateTokens(message?.content || '') + 4, 0);
}

function pendingCrossWindowDeskSlip(assembled) {
  const slip = assembled.deskSlip();
  const section = slip?.cross_window;
  if (!section || section.mode === 'off') return slip;
  const loadedTurns = Math.max(0, Number(section.loaded_turns ?? section.total_loaded_turns ?? section.total_delivered_turns) || 0);
  const loadedChars = Math.max(0, Number(section.loaded_chars ?? section.delivered_to_model_chars) || 0);
  return {
    ...slip,
    comfort: loadedTurns > 0 ? '跨窗口已按请求装载，正在递给模型' : slip.comfort,
    cross_window: {
      ...section,
      status: loadedTurns > 0 ? '正在递送' : section.status,
      delivered: false,
      attempted_delivered_turns: loadedTurns,
      attempted_chars: loadedChars,
      delivered_to_model_turns: 0,
      delivered_to_model_chars: 0,
      total_delivered_turns: 0,
      failure_reason: null,
    },
  };
}

function failedCrossWindowDeskSlip(assembled, error) {
  const slip = assembled.deskSlip();
  const section = slip?.cross_window;
  if (!section || section.mode === 'off') return slip;
  const requestedTurns = Math.max(0, Number(section.requested_turns ?? section.total_requested_turns) || 0);
  const loadedTurns = Math.max(0, Number(section.loaded_turns ?? section.total_loaded_turns ?? section.total_delivered_turns) || 0);
  const loadedChars = Math.max(0, Number(section.loaded_chars ?? section.delivered_to_model_chars) || 0);
  const type = String(error?.type || 'stream_error').slice(0, 120);
  const message = String(error?.message || '模型请求失败。').slice(0, 500);
  const failureReason = crossWindowFailureReason(type);
  const summary = `requested_turns=${requestedTurns}; loaded_turns=${loadedTurns}; attempted_delivered_turns=${loadedTurns}; attempted_chars=${loadedChars}; ${type}: ${message}`;
  return {
    ...slip,
    comfort: '跨窗口没有静默裁剪；完整递送尝试失败',
    cross_window: {
      ...section,
      status: '递送失败',
      delivered: false,
      requested_turns: requestedTurns,
      loaded_turns: loadedTurns,
      attempted_delivered_turns: loadedTurns,
      attempted_chars: loadedChars,
      attempted_estimated_tokens: estimatedModelTokens(assembled),
      delivered_to_model_turns: 0,
      delivered_to_model_chars: 0,
      total_delivered_turns: 0,
      trimmed: false,
      trim_reason: '',
      failure_reason: failureReason,
      provider_error_type: type,
      provider_error_message: message,
      error: summary,
      sources: Array.isArray(section.sources) ? section.sources.map((source) => ({
        ...source,
        delivered_to_model_turns: 0,
        delivered_turns: 0,
      })) : [],
    },
  };
}

function withRuntimeDeskSlip(slip, { attachments = null, serverTools = null } = {}) {
  const webSearch = serverTools?.web_search && typeof serverTools.web_search === 'object'
    ? serverTools.web_search
    : null;
  if (!attachments && !webSearch) return slip;
  return {
    ...(slip || {}),
    ...(attachments ? { attachments } : {}),
    ...(webSearch ? { web_search: webSearch } : {}),
  };
}

function safeFailureMetadata(model, settings, { stream = false, error = null, aborted = false } = {}) {
  const safeSettings = settings && typeof settings === 'object' ? settings : {};
  const number = (value) => {
    if (value == null || value === '') return null;
    return Number.isFinite(Number(value)) ? Number(value) : null;
  };
  return {
    status: 'saved',
    sanitized: true,
    metadata: {
      requested_model: String(model || '').slice(0, 180) || null,
      resolved_model: null,
      provider: 'openrouter',
      provider_route: null,
      reasoning_text: null,
      reasoning_summary: null,
      reasoning_details: null,
      reasoning_encrypted_content_present: false,
      reasoning_encrypted_content_length: null,
      reasoning_encrypted_content_digest: null,
      reasoning_status: 'not_returned',
      usage: null,
      finish_reason: aborted ? 'cancelled' : 'error',
      native_finish_reason: null,
      is_stream: Boolean(stream),
      is_aborted: Boolean(aborted),
      is_timeout: String(error?.type || '') === 'provider_timeout',
      error_summary: aborted ? null : String(error?.message || '模型请求失败。').slice(0, 1200),
      tool_calls: null,
      tool_results: null,
      request: {
        temperature: number(safeSettings.temperature),
        top_p: number(safeSettings.top_p),
        max_tokens: number(safeSettings.max_tokens ?? safeSettings.maxOutputTokens),
        reasoning_effort: typeof safeSettings.reasoning_effort === 'string' ? safeSettings.reasoning_effort.slice(0, 120) : null,
        reasoning_max_tokens: number(safeSettings.reasoning_max_tokens),
        stream: Boolean(stream),
        response_format: null,
      },
    },
    raw_metadata_sanitized: null,
  };
}

function streamFormalChat(lease, env, input, assembled, metadataContext, dogtalkSubmission = null, attachmentReceipt = null, modelMessages = null) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let metadataCaptured = false;
      let serverTools = null;
      try {
      const pendingSlip = withRuntimeDeskSlip(pendingCrossWindowDeskSlip(assembled), { attachments: attachmentReceipt });
      if (pendingSlip?.cross_window?.mode !== 'off' || attachmentReceipt) {
        controller.enqueue(encoder.encode(encodeSseEvent('desk_slip', pendingSlip)));
      }
        for await (const item of performFormalChatStream(env, {
          model: input.model,
          messages: modelMessages || assembled.modelMessages,
          settings: input.settings,
          tools: assembled.tools,
          web_search_query: input.web_search_query,
        }, {
          allowSystem: assembled.modelMessages[0]?.role === 'system',
          signal: lease.signal,
          executeTool: assembled.executeTool,
          takePrivateContinuation: assembled.takePrivateContinuation,
          hasGeneratedImage: assembled.hasGeneratedImage,
          onMetadata: async (snapshot) => {
            metadataCaptured = true;
            await saveModelEcho(env, metadataContext.conversationId, metadataContext.messageId, snapshot);
          },
        })) {
          if (item.event === 'server_tools') serverTools = item.data && typeof item.data === 'object' ? item.data : null;
          const data = item.event === 'meta' && metadataContext.messageId
            ? { ...item.data, message_id: metadataContext.messageId }
            : item.data;
          controller.enqueue(encoder.encode(encodeSseEvent(item.event, data)));
        }
        controller.enqueue(encoder.encode(encodeSseEvent('furniture_runs', assembled.furnitureRuns())));
        controller.enqueue(encoder.encode(encodeSseEvent('desk_slip', withRuntimeDeskSlip(assembled.deskSlip(), {
          attachments: attachmentReceipt,
          serverTools,
        }))));
      } catch (error) {
        if (!metadataCaptured) {
          await saveModelEcho(env, metadataContext.conversationId, metadataContext.messageId, safeFailureMetadata(
            input.model,
            input.settings,
            { stream: true, error, aborted: error?.name === 'AbortError' },
          ));
        }
        if (error?.name !== 'AbortError') {
          const failedSlip = withRuntimeDeskSlip(failedCrossWindowDeskSlip(assembled, error), {
            attachments: attachmentReceiptOnFailure(attachmentReceipt, error),
            serverTools,
          });
          if (failedSlip?.cross_window?.mode !== 'off' || attachmentReceipt) {
            controller.enqueue(encoder.encode(encodeSseEvent('desk_slip', failedSlip)));
          }
          controller.enqueue(encoder.encode(encodeSseEvent('error', safeStreamError(error, failedSlip?.cross_window))));
        }
      } finally {
        await lease.close();
        try{controller.close();}catch{}
      }
    },
    cancel(){lease.abort();},
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Content-Type-Options': 'nosniff',
      'X-Coast-Memory-Selected': JSON.stringify(assembled.selected_memory_ids || []),
      'X-Coast-Dogtalk-Snapshot': dogtalkSubmission?.snapshot?.id || '',
      'X-Coast-Message-Id': metadataContext.messageId || '',
    },
  });
}

// Experimental route remains disabled by deployment default. It never
// accepts model output or a usage receipt from a browser. Media-generation
// reservation support is deliberately not advertised until it is connected.
async function replySequenceChat(request,env){
  if(request.method!=='POST')return methodNotAllowed('POST');
  requireSameOrigin(request);
  if(env.COAST_REPLY_SEQUENCE_EXPERIMENTAL==='false')throw new ChatStoreError('reply_sequence_unavailable','服务端已暂停连续回复，请关闭本窗口连续回复或联系部署者。',409);
  const value=await body(request),db=env.COAST_CHAT_DB;
  // The ChatGPT subscription adapter has no verified hard output cap for
  // this budget contract. Do not send subscription model IDs to OpenRouter.
  if(typeof value.model==='string'&&value.model.startsWith('chatgpt-plan:'))
    throw new ChatStoreError('reply_sequence_plan_unavailable','ChatGPT 套餐通道暂不支持连续回复累计预算；未发起请求，不会切换供应商。',409);
  const identity={conversationId:value.conversation_id,turnId:value.source_turn_id,userVariantId:value.user_variant_id,sequenceId:value.sequence_id};
  const conversation=await getConversation(db,identity.conversationId);
  const initial=await readConversationState(db,identity.conversationId);
  const imageModel=value.image_tool_enabled===true?(await readProfile(db)).current_image_model:'';
  if(value.image_tool_enabled===true&&(!imageModel||imageModel!==value.image_model_id))
    throw new ChatStoreError('image_model_changed','生图模型选择已变化；请刷新后重新发起。',409);
  if(value.dogtalk&&(!value.dogtalk.snapshot_id||typeof value.dogtalk!=='object'||Array.isArray(value.dogtalk)))
    throw new ChatStoreError('dogtalk_group_scope_mismatch','私人草稿缺少明确的一次性提交身份。',409);
  const settings=formalChatRequestSettings(value.settings||{});
  const budget=value.budget||{};
  const controller=new AbortController();
  const abort=()=>controller.abort();
  if(request.signal?.aborted)abort();else request.signal?.addEventListener('abort',abort,{once:true});
  const encoder=new TextEncoder();
  const stream=new ReadableStream({
    async start(output){
      function emit(event,data){
        if(controller.signal.aborted)return;
        try{output.enqueue(encoder.encode(encodeSseEvent(event,data)));}catch{abort();}
      }
      try{
        await recoverStaleReplyRuns(db);
        let deliveredDogtalk=null;
        const result=await executeDurableReplyRun(db,identity,budget,{
          signal:controller.signal,emit,
          async invoke(step,delta){
            const messages=canonicalReplyContext(step.state,identity,settings.recentTurns);
            const lastUser=messages.at(-1);
            const turn=step.state.turns.find(t=>t.id===identity.turnId);
            const activeUser=turn.user.variants[turn.user.active];
            const attachmentIds=(activeUser.attachments||[]).map(a=>a.id);
            const groupDogtalk=step.index===0?await prepareReplyGroupDogtalk(db,{conversationId:identity.conversationId,turnId:identity.turnId,user:activeUser,submission:value.dogtalk}):deliveredDogtalk;
            let assembled=await assembleCleanContext(env,{
              conversationId:identity.conversationId,sourceTurnId:identity.turnId,messages,lastUser,
              settings,localDate:localDate(value.local_date),localDateTime:value.local_datetime,
              realityContext:value.reality_context,realityAllowedFields:PWA_REALITY_FIELDS,
              surface:conversationSurface(conversation.room_type),model:value.model,
              permission:'owner',recentEntryIds:value.recent_entry_ids,preview:step.index>0,crossWindow:value.cross_window,groupDogtalk,
            });
            const sticker=step.state.context_settings.sticker_send_enabled||step.state.context_settings.sticker_add_enabled;
            if(step.toolBudget>0&&(imageModel||sticker)){
              if(imageModel&&(await readProfile(db)).current_image_model!==imageModel)throw new ChatStoreError('image_model_changed','生图模型已变化，未继续请求。',409);
              if(!await reserveReplyMedia(db,identity,step.messageId,value.model,{image:!!imageModel,sticker:!!sticker}))
                throw new ChatStoreError('reply_media_reservation_lost','媒体预约未确认；没有发起模型请求。',409);
              const mediaOptions={conversationId:identity.conversationId,turnId:identity.turnId,messageId:step.messageId,
                roomType:conversation.room_type,chatModel:value.model,enabled:!!imageModel,expectedImageModel:imageModel||null,signal:step.signal,sequenceId:identity.sequenceId};
              assembled=await attachImageTool(env,assembled,mediaOptions);
              assembled=await attachStickerTools(env,assembled,mediaOptions);
            }
            const resolved=attachmentIds.length?await resolveChatAttachmentsForModel(env,db,{
              conversationId:identity.conversationId,turnId:identity.turnId,attachmentIds,modelId:value.model
            }):null;
            const base=resolved?applyChatAttachmentsToMessages(assembled.modelMessages,resolved):assembled.modelMessages;
            // No synthetic human message; these are exact prior committed
            // assistant messages from this sequence, not untrusted client text.
            const modelMessages=[...base],previousMedia=[];
            for(const v of step.previous){
              if(v.content.trim())modelMessages.push({role:'assistant',content:v.content});
              if(!v.attachments?.length)continue;
              const ids=v.attachments.filter(a=>a.image_generation?.message_id===v.id||a.sticker_delivery?.message_id===v.id).map(a=>a.id);
              if(!ids.length)continue;
              const media=await resolveChatAttachmentsForModel(env,db,{conversationId:identity.conversationId,attachmentIds:ids,modelId:value.model});
              const receipt=attachmentDeskReceipt(media);
              previousMedia.push({message_id:v.id,receipt});
              const note='【本组前序媒体 · 系统转交，非人类新发言】原助手消息 '+v.id+'；已保存图像 '+ids.join('、')+'。'+(media.image_parts.length?'附实际像素。':'本次未递入像素，不要声称看见。');
              // Chat Completions accepts image_url only on its user transport
              // role. This is a labelled system transfer, not a new chat turn.
              if(media.image_parts.length)modelMessages.push({role:'user',content:[{type:'text',text:note},...media.image_parts]});
              else modelMessages.push({role:'system',content:note});
            }
            const input={model:value.model,messages:modelMessages,settings,tools:assembled.tools,web_search_query:lastUser.content};
            const options={allowSystem:modelMessages.some(m=>m.role==='system'),signal:step.signal,executeTool:assembled.executeTool,
              takePrivateContinuation:assembled.takePrivateContinuation,hasGeneratedImage:assembled.hasGeneratedImage,
              replySequence:{mayContinue:step.mayContinue,toolBudget:step.toolBudget,tokenBudget:step.tokenBudget}};
            let content='',usage=null,finishReason='',model=value.model,receipt=null,serverTools=null;
            if(step.signal.aborted)throw new DOMException('Aborted','AbortError');
            if(settings.streamingEnabled===true){
              for await(const item of performFormalChatStream(env,input,{...options,onMetadata:snapshot=>saveModelEcho(env,identity.conversationId,step.messageId,snapshot)})){
                if(item.event==='meta')model=item.data.model||model;
                if(item.event==='delta'){content+=item.data.content;delta(item.data.content);}
                if(item.event==='usage')usage=item.data;
                if(item.event==='server_tools')serverTools=item.data;
                if(item.event==='done'){finishReason=item.data.finish_reason;receipt=item.data.reply_sequence_receipt;}
              }
            }else{
              const data=await performFormalChatWithTools(env,input,{...options,captureMetadata:true});
              content=data.message.content;model=data.model;usage=data.usage;finishReason=data.finish_reason;
              receipt=data.reply_sequence_receipt;serverTools=data.server_tools;
              await saveModelEcho(env,identity.conversationId,step.messageId,data.model_metadata);
            }
            if(!receipt||(!content.trim()&&!assembled.hasGeneratedImage?.())||!finishReason)throw new ChatStoreError('reply_sequence_incomplete','模型未返回可保存的完整回复。',502);
            const desk=withRuntimeDeskSlip(assembled.deskSlip(),{attachments:attachmentDeskReceipt(resolved),serverTools});
            if(step.index===0)deliveredDogtalk=desk.dogtalk?.delivered&&desk.dogtalk.context?{context:desk.dogtalk.context,selected:true,reason:'same_group'}:null;
            if(step.previous.length)desk.reply_sequence_previous=step.previous.map(v=>({message_id:v.id,content:v.content,...(previousMedia.find(m=>m.message_id===v.id)?{media_receipt:previousMedia.find(m=>m.message_id===v.id).receipt}:{})}));
            return {variant:{id:step.messageId,content,model_id:model,finish_reason:finishReason,generation_source:'chat',
              ...(usage?{usage}:{}),furniture_runs:assembled.furnitureRuns(),
              desk_slip:desk},receipt};
          }
        });
        emit('reply_group_end',{...result,...(!['completed','limit_reached'].includes(result.status)?{history:await readVersionedHistory(db,identity.conversationId)}:{})});
      }catch(error){emit('reply_group_error',safeStreamError(error));}
      finally{request.signal?.removeEventListener('abort',abort);try{output.close();}catch{}}
    },
    cancel(){abort();}
  });
  return new Response(stream,{headers:{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform','X-Content-Type-Options':'nosniff'}});
}

// Explicit text-only rehearsal contract. Normal clients and production
// configuration remain unchanged. No tools, media, or automatic retry.
async function selectedTextChat(request,env,value,selection,invokeOverride){
  if(env.COAST_HISTORY_REHEARSAL_READ!=='1'||env.COAST_HISTORY_REHEARSAL_WRITE!=='1'||env.COAST_HISTORY_REHEARSAL_GENERATE!=='1'||value.history_text_only!==true||!selection)throw new ChatStoreError('history_authority_unavailable','分段纯文字生成未开放，未调用模型。',409);
  const allowed=new Set(['conversation_id','source_turn_id','user_variant_id','message_id','base_revision','history_text_only','model','settings','local_date','local_datetime','reality_context','recent_entry_ids','cross_window']);
  if(Object.keys(value).some(k=>!allowed.has(k))||typeof value.model!=='string'||!value.model.trim()||value.model.startsWith('chatgpt-plan:')||!['off','manual',undefined].includes(value.cross_window?.mode))throw new ChatStoreError('single_reply_invalid','分段纯文字演练不支持工具、附件、流式或官端套餐；未调用模型。',400);
  const db=env.COAST_CHAT_DB,conversation=await getConversation(db,value.conversation_id);
  if(conversation.source!=='coast'||!['main','radio'].includes(conversation.room_type))throw new ChatStoreError('history_authority_unavailable','该窗口不支持分段生成。',409);
  const identity={conversationId:value.conversation_id,turnId:value.source_turn_id,userVariantId:value.user_variant_id,messageId:value.message_id};
  const settings=formalChatRequestSettings(value.settings||{});
  await recoverSingleChatRuns(db);
  const result=await executeSelectedSingleTextRehearsal(db,identity,{
    signal:request.signal,recentTurns:settings.recentTurns,expectedRevision:value.base_revision,attemptHash:await sha256(JSON.stringify(value)),
    invoke:invokeOverride||(async({messages,state,signal})=>{
      const assembled=await assembleCleanContext(env,{
        conversationId:identity.conversationId,sourceTurnId:identity.turnId,messages,lastUser:messages.at(-1),settings,
        localDate:localDate(value.local_date),localDateTime:value.local_datetime,realityContext:value.reality_context,realityAllowedFields:PWA_REALITY_FIELDS,
        surface:conversationSurface(conversation.room_type),model:value.model,permission:'owner',recentEntryIds:value.recent_entry_ids,
        preview:true,exposeTools:false,exposeOpenRouterSearch:false,crossWindow:value.cross_window
      },{verifiedConversationState:state});
      const response=await performFormalChatWithTools(env,{model:value.model,messages:assembled.modelMessages,settings,session_id:await sha256('coast-chat-cache-v1:'+identity.conversationId),tools:[]},{allowSystem:assembled.modelMessages[0]?.role==='system',signal});
      return {content:response.message?.content,finish_reason:response.finish_reason,model_id:response.model,usage:response.usage,desk_slip:assembled.deskSlip()};
    })
  });
  return json({ok:true,source:'d1-segmented-v1',...result});
}

async function formalChat(request, env, selectedTextInvoke) {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  requireSameOrigin(request);
  const value = await body(request);
  const conversationId = sanitizeId(value.conversation_id || '', 'conversation');
  const rawMessageId = String(value.message_id || '').trim();
  const messageId = rawMessageId ? sanitizeId(rawMessageId, 'assistant_variant') : null;
  const sourceTurnId = value.source_turn_id
    ? sanitizeId(value.source_turn_id, 'turn')
    : null;
  const selection=await getWritableHistoryRehearsal(env.COAST_CHAT_DB,conversationId);
  if(selection||value.history_text_only===true)return selectedTextChat(request,env,value,selection,selectedTextInvoke);
  const conversation = await getConversation(env.COAST_CHAT_DB, conversationId);
  if (conversation.room_type === 'lighthouse') {
    throw new ChatStoreError('lighthouse_generation_disabled', 'MCP 对话区只保存文字，不触发 API 模型伙伴回复。', 409);
  }
  if(await isReplyRunActive(env.COAST_CHAT_DB,conversationId))throw new ChatStoreError('reply_run_active','当前窗口正在连续回复，请先结束原任务。',409);
  const requestSettings = formalChatRequestSettings(value.settings || {});
  const messages = Array.isArray(value.messages) ? value.messages : [];
  const lastUser = [...messages].reverse().find((message) => message?.role === 'user' && typeof message.content === 'string');
  if (!lastUser || messages.at(-1)?.role !== 'user') {
    throw new ChatStoreError('invalid_request', '当前用户消息必须位于请求末尾。', 400);
  }
  await recoverSingleChatRuns(env.COAST_CHAT_DB);
  const claim=await acquireSingleChatRun(env.COAST_CHAT_DB,conversationId);
  if(!claim)throw new ChatStoreError('window_execution_busy','当前窗口已有生成任务，请先结束原任务。',409);
  const lease=maintainSingleChatRun(env.COAST_CHAT_DB,claim,request.signal);
  let transferred=false;
  try {
  let dogtalkSubmission = null;
  if (value.dogtalk && typeof value.dogtalk === 'object' && !Array.isArray(value.dogtalk)) {
    if (!sourceTurnId) {
      throw new ChatStoreError('dogtalk_turn_required', '私人草稿需要跟随当前消息轮次。', 400);
    }
    dogtalkSubmission = await executeRegisteredTool(env.COAST_CHAT_DB, 'dogtalk.save', value.dogtalk, {
      actor: 'owner',
      permission: 'owner',
      surface: conversationSurface(conversation.room_type),
      room_scope: 'conversation',
      conversation_id: conversationId,
      source_turn_id: sourceTurnId,
    });
  }

  let assembled = await assembleCleanContext(env, {
    conversationId,
    sourceTurnId,
    messages,
    lastUser,
    settings: requestSettings,
    localDate: localDate(value.local_date),
    localDateTime: value.local_datetime,
    realityContext: value.reality_context,
    realityAllowedFields: PWA_REALITY_FIELDS,
    surface: conversationSurface(conversation.room_type),
    recentEntryIds: value.recent_entry_ids,
    model: value.model,
    permission: 'owner',
    initialFurniture: dogtalkSubmission ? ['收好一张私人草稿纸条'] : [],
    crossWindow: value.cross_window,
  });
  assembled=await attachImageTool(env,assembled,{conversationId,turnId:sourceTurnId,messageId,roomType:conversation.room_type,chatModel:value.model,enabled:value.image_tool_enabled===true,expectedImageModel:value.image_model_id??null,signal:lease.signal});
  assembled=await attachStickerTools(env,assembled,{conversationId,turnId:sourceTurnId,messageId,roomType:conversation.room_type,signal:lease.signal});
  const attachmentIds = (Array.isArray(value.attachment_ids) ? value.attachment_ids : [])
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .slice(0, 12);
  const resolvedAttachments = attachmentIds.length
    ? await resolveChatAttachmentsForModel(env, env.COAST_CHAT_DB, {
      conversationId,
      turnId: sourceTurnId,
      attachmentIds,
      modelId: value.model,
    })
    : null;
  const attachmentReceipt = attachmentDeskReceipt(resolvedAttachments);
  const modelMessages = resolvedAttachments
    ? applyChatAttachmentsToMessages(assembled.modelMessages, resolvedAttachments)
    : assembled.modelMessages;
  if (value.stream === true) {
    const response=streamFormalChat(lease, env, {
      model: value.model,
      settings: requestSettings,
      web_search_query: lastUser.content,
    }, assembled, { conversationId, messageId }, dogtalkSubmission, attachmentReceipt, modelMessages);
    transferred=true;
    return response;
  }
  let result;
  try {
    result = await performFormalChatWithTools(env, {
      model: value.model,
      messages: modelMessages,
      settings: requestSettings,
      tools: assembled.tools,
      web_search_query: lastUser.content,
    }, {
      allowSystem: assembled.modelMessages[0]?.role === 'system',
      executeTool: assembled.executeTool,
      takePrivateContinuation: assembled.takePrivateContinuation,
      hasGeneratedImage: assembled.hasGeneratedImage,
      captureMetadata: true,
      signal: lease.signal,
    });
  } catch (error) {
    await saveModelEcho(env, conversationId, messageId, safeFailureMetadata(value.model, requestSettings, { error }));
    if (error instanceof ModelRequestError) {
      const failedSlip = withRuntimeDeskSlip(failedCrossWindowDeskSlip(assembled, error), {
        attachments: attachmentReceiptOnFailure(attachmentReceipt, error),
      });
      error.details = {
        ...(error.details && typeof error.details === 'object' ? error.details : {}),
        ...(failedSlip?.cross_window?.mode !== 'off' ? { cross_window: failedSlip.cross_window } : {}),
        ...((failedSlip?.cross_window?.mode !== 'off' || attachmentReceipt) ? { desk_slip: failedSlip } : {}),
      };
    }
    throw error;
  }
  const metadataSave = await saveModelEcho(env, conversationId, messageId, result.model_metadata);
  const { model_metadata: _modelMetadata, ...publicResult } = result;
  return json({
    ...publicResult,
    ...(messageId ? { message_id: messageId } : {}),
    model_metadata_status: metadataSave.status,
    max_tokens: requestSettings.max_tokens ?? null,
    memory: {
      selected_entry_ids: assembled.selected_memory_ids,
      dogtalk_snapshot_id: dogtalkSubmission?.snapshot?.id || null,
      vector_enabled: assembled.vector_enabled,
    },
    furniture_runs: assembled.furnitureRuns(),
    desk_slip: withRuntimeDeskSlip(assembled.deskSlip(), {
      attachments: attachmentReceipt,
      serverTools: result.server_tools,
    }),
  });
  } finally {
    if(!transferred)await lease.close();
  }
}

function normalizeRecentTurns(value) {
  if (value == null || value === '') return 8;
  const number = Number(value);
  if (!Number.isFinite(number)) return 8;
  return Math.max(1, Math.trunc(number));
}

function requestSettingsWithOutputFloor(rawSettings, fallbackLength = '') {
  const settings = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  const normalized = { ...settings, recentTurns: normalizeRecentTurns(settings.recentTurns) };
  const outputLength = ['short', 'auto', 'long'].includes(settings.outputLength)
    ? settings.outputLength
    : fallbackLength;
  if (!outputLength) return normalized;
  if (outputLength !== 'short') return { ...normalized, max_tokens: null };
  return { ...normalized, max_tokens: 700 };
}

export function formalChatRequestSettings(rawSettings = {}) {
  return requestSettingsWithOutputFloor(rawSettings);
}

export function landingRequestSettings(rawSettings = {}) {
  return requestSettingsWithOutputFloor(rawSettings, 'auto');
}

export function estimateContextTokens(value) {
  return estimateTokens(value);
}

function activeStateMessages(state) {
  const messages = [];
  for (const turn of Array.isArray(state?.turns) ? state.turns : []) {
    const users = Array.isArray(turn?.user?.variants) ? turn.user.variants : [];
    const userIndex = Math.min(Math.max(0, Number(turn?.user?.active || 0)), Math.max(0, users.length - 1));
    const user = users[userIndex];
    const assistants = turn?.assistant?.variantsByUserVariant?.[String(userIndex)] || [];
    const assistantIndex = Math.min(
      Math.max(0, Number(turn?.assistant?.activeByUserVariant?.[String(userIndex)] || 0)),
      Math.max(0, assistants.length - 1),
    );
    const assistant = assistants[assistantIndex];
    if (user?.content) messages.push({ role: 'user', content: user.content, turn_id: turn.id });
    if (assistant?.content) messages.push({ role: 'assistant', content: assistant.content, turn_id: turn.id });
  }
  return messages;
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(String(value || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function landingLetter(request, env) {
  const url = new URL(request.url);
  const conversationId = sanitizeId(url.searchParams.get('conversation_id') || '', 'conversation');
  if (request.method === 'GET') {
    return json({
      ok: true,
      landing: await readLandingStatus(env.COAST_CHAT_DB, conversationId, url.searchParams.get('model') || ''),
    });
  }
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');
  requireSameOrigin(request);
  const value = await body(request);
  const targetConversationId = sanitizeId(value.conversation_id || '', 'conversation');
  const modelId = String(value.model || '').trim().slice(0, 180);
  const letterText = String(value.letter_text || '').slice(0, 12000);
  if (!modelId || !letterText.trim()) {
    throw new ChatStoreError('invalid_request', '请先写好登岛信并选择当前聊天模型。', 400);
  }

  const requestSettings = landingRequestSettings(value.settings || {});
  const state = await readConversationState(env.COAST_CHAT_DB, targetConversationId);
  const messages = [...activeStateMessages(state), { role: 'user', content: letterText }];
  const lastUser = messages.at(-1);
  const assembled = await assembleCleanContext(env, {
    conversationId: targetConversationId,
    messages,
    lastUser,
    settings: requestSettings,
    localDate: localDate(value.local_date),
    localDateTime: value.local_datetime,
    surface: 'landing',
    recentEntryIds: value.recent_entry_ids,
    model: modelId,
    permission: 'owner',
  });
  const generated = await performFormalChatWithTools(env, {
    model: modelId,
    messages: assembled.modelMessages,
    settings: requestSettings,
    tools: assembled.tools,
  }, {
    allowSystem: assembled.modelMessages[0]?.role === 'system',
    executeTool: assembled.executeTool,
    captureMetadata: true,
  });
  const assistantText = generated?.message?.content || '';
  if (!assistantText.trim()) throw new ChatStoreError('empty_model_reply', '模型读完了信，但没有返回文字。', 502);

  const saved = await writeLandingExchange(env.COAST_CHAT_DB, targetConversationId, {
    state,
    model_id: modelId,
    assistant_model_id: generated.model || modelId,
    letter_text: letterText,
    letter_hash: await sha256(letterText),
    assistant_text: assistantText,
    usage: generated.usage,
    finish_reason: generated.finish_reason,
    generation_source: 'landing',
    furniture_runs: assembled.furnitureRuns(),
  });
  const landingMessageId = saved?.assistant?.id || '';
  const metadataSave = landingMessageId
    ? await saveModelEcho(env, targetConversationId, landingMessageId, generated.model_metadata)
    : { status: 'not_returned' };
  return json({
    ok: true,
    assistant: saved.assistant,
    conversation: await getConversation(env.COAST_CHAT_DB, targetConversationId),
    history: { ...saved.state, conversation_id: targetConversationId, history_revision:saved.revision },
    history_revision:saved.revision,
    landing: saved.landing,
    model: generated.model || modelId,
    usage: generated.usage || null,
    finish_reason: generated.finish_reason || null,
    model_metadata_status: metadataSave.status,
    furniture_runs: assembled.furnitureRuns(),
    max_tokens: requestSettings.max_tokens,
    memory: {
      selected_entry_ids: assembled.selected_memory_ids,
      vector_enabled: assembled.vector_enabled,
    },
    desk_slip: assembled.deskSlip(),
  });
}

export function isChatApiPath(pathname) {
  return isChatProjectPath(pathname)
    || isChatPartitionPath(pathname)
    || isDreamTidePath(pathname)
    || pathname === FORMAL_CHAT_PATH
    || pathname === REPLY_SEQUENCE_PATH
    || pathname === ATTACHMENTS_PATH
    || pathname.startsWith(`${ATTACHMENTS_PATH}/`)
    || pathname === LANDING_LETTER_PATH
    || pathname === MODEL_METADATA_PATH
    || pathname === '/api/chat/image-generate'
    || pathname === '/api/chat/native-single-run'
    || pathname === '/api/chat/native-reply-sequence'
    || pathname === '/api/chat/native-context'
    || pathname === '/api/chat/native-tool'
    || pathname === '/api/chat/native-echo'
    || pathname === '/api/chat/history'
    || pathname === '/api/chat/search'
    || pathname === '/api/chat/profile'
    || pathname === '/api/chat/title'
    || pathname === CONVERSATIONS_PATH
    || pathname.startsWith(`${CONVERSATIONS_PATH}/`);
}

export async function routeChatApi(request, env, {selectedTextInvoke} = {}) {
  if (!hasChatDatabase(env)) return apiError('chat_db_not_configured', '主聊天 D1 存储未配置。', 503);
  const pathname = new URL(request.url).pathname;
  try {
    if(isChatProjectPath(pathname)) return await routeChatProjects(request, env.COAST_CHAT_DB, pathname);
    if(isChatPartitionPath(pathname)) return await routeChatPartitions(request, env.COAST_CHAT_DB, pathname);
    if(isDreamTidePath(pathname))return await routeDreamTide(request,env);
    if (pathname === FORMAL_CHAT_PATH) return await formalChat(request, env, selectedTextInvoke);
    if (pathname === REPLY_SEQUENCE_PATH) return await replySequenceChat(request, env);
    if (pathname === '/api/chat/image-generate') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      requireSameOrigin(request);
      return json(await runManualImageGeneration(env,await body(request)),201);
    }
    if (pathname === ATTACHMENTS_PATH || pathname.startsWith(`${ATTACHMENTS_PATH}/`)) return await attachments(request, env, pathname);
    if (pathname === LANDING_LETTER_PATH) return await landingLetter(request, env);
    if (pathname === MODEL_METADATA_PATH) return await modelMetadataApi(request, env);
    if (pathname === '/api/chat/native-single-run') return await routeNativeSingleChatRun(request,env);
    if (pathname === '/api/chat/native-reply-sequence') return await routeNativeReplySequence(request, env);
    if (pathname === '/api/chat/native-context') return await prepareNativeChatGpt(request, env);
    if (pathname === '/api/chat/native-tool') return await executeNativeChatGptTool(request, env);
    if (pathname === '/api/chat/native-echo') return await saveNativeChatGptEcho(request, env);
    if (pathname === '/api/chat/history') return await history(request, env);
    if (pathname === '/api/chat/search') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const params = new URL(request.url).searchParams;
      return json({ ok: true, ...(await searchChatMessages(env.COAST_CHAT_DB, {
        q: params.get('q'), cursor: params.get('cursor') || '', limit: params.get('limit'),
      })) });
    }
    if (pathname === '/api/chat/profile') return await profile(request, env);
    if (pathname === '/api/chat/title') return await title(request, env);
    return await conversations(request, env, pathname);
  } catch (error) {
    if (error instanceof ModelRequestError) return modelErrorResponse(error);
    if (error instanceof ChatAttachmentError) return apiError(error.type, error.message, error.status, error.details);
    if (error instanceof DogtalkStoreError) return apiError(error.type, error.message, error.status);
    if (error instanceof ChatStoreError) return apiError(error.type, error.message, error.status);
    if (error instanceof ChatSearchError) return apiError(error.type, error.message, error.status);
    return unexpectedApiError('chat-api', error, 'chat_store_failed', '主聊天存储操作失败');
  }
}