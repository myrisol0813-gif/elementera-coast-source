import { isHistoryCapacityError } from './chat-history-capacity.js';
export const MAX_API_BODY_BYTES = 128 * 1024;

export function securityHeaders(extra = {}) {
  return {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  };
}

export function text(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: securityHeaders({ 'Content-Type': 'text/plain; charset=UTF-8', ...headers }),
  });
}

export function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: securityHeaders({ 'Content-Type': 'application/json; charset=UTF-8', ...headers }),
  });
}

export function apiError(type, message, status = 400, details = {}) {
  return json({ ok: false, error: { type, message, ...details } }, status);
}

export function methodNotAllowed(allow) {
  return apiError('method_not_allowed', 'Method not allowed.', 405, { allow });
}

export function isRequestBodyError(error) {
  return error?.message === 'invalid_json' || error?.message === 'body_too_large' || error?.message === 'invalid_content_length';
}

export function requestBodyError(error, {
  invalidType = 'invalid_json',
  invalidMessage = '请求内容不是有效 JSON。',
  tooLargeType = 'body_too_large',
  tooLargeMessage = '请求内容过长。',
} = {}) {
  const tooLarge = error?.message === 'body_too_large';
  return {
    type: tooLarge ? tooLargeType : invalidType,
    message: tooLarge ? tooLargeMessage : invalidMessage,
    status: tooLarge ? 413 : 400,
  };
}

// Diagnostic logs are not a content channel. Only literal, reviewed codes
// may leave this boundary; the shape of a string cannot establish provenance.
const LOG_NAMES=new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError','TimeoutError','NetworkError','QuotaExceededError']);
const LOG_CODES=new Set([
  'invalid_json','body_too_large','invalid_request','method_not_allowed',
  'mailbox_failed','owner_mailbox_failed','chat_store_failed','memory_store_failed',
  'daily_store_failed','voice_failed','calendar_failed','transfer_failed',
  'vault_failure','cross_window_failed','dogtalk_failed','rikkahub_import_failed',
  'library_failed','workbench_failed','archive_failed','history_changed',
  'image_pending','image_history_changed','wake_history_changed','reply_group_history_changed',
  'metadata_save_failed','metadata_delete_failed','network_unreachable',
  'request_failed','stream_incomplete','timeout','unauthorized','forbidden'
]);
const LOG_SCOPES=new Set([
  'mailbox-api','owner-mailbox-api','chat-api','memory-api','daily-api',
  'daily-model-partner-comment','daily-model-partner-comment-stream','voice-api','calendar-api',
  'transfer','coast-vault-api','cross-window-api','dogtalk-api','rikkahub-api',
  'tidal-library','workbench-api','archive_v2','model-metadata:save',
  'model-metadata:save-fallback','model-metadata:delete-conversation'
]);
const LOG_OPERATIONS=new Set(['instant','contextual']);
function approved(value,allowed){return typeof value==='string'&&allowed.has(value)?value:'';}

export function safeErrorSummary(error, operation = '') {
  const summary={name:approved(error?.name,LOG_NAMES)||(error instanceof Error?'Error':'NonError')};
  for(const [source,target] of [['type','type'],['code','code'],['failureCode','failure_code']]){
    const value=approved(error?.[source],LOG_CODES);
    if(value)summary[target]=value;
  }
  const status=error?.status;
  if(typeof status==='number'&&Number.isInteger(status)&&status>=100&&status<=599)summary.status=status;
  const safeOperation=approved(operation,LOG_OPERATIONS);
  if(safeOperation)summary.operation=safeOperation;
  return summary;
}

export function safeLogError(scope,error,{reference='',operation='',level='error'}={}){
  const safeScope=approved(scope,LOG_SCOPES)||'coast-error';
  // A reference is an eight-character diagnostic correlation ID, not an
  // arbitrary caller supplied string, visitor ID or message ID.
  const safeReference=typeof reference==='string'&&/^[a-f0-9]{8}$/.test(reference)?reference:'';
  const tag='['+safeScope+(safeReference?':'+safeReference:'')+']';
  const log=level==='warn'?console.warn:console.error;
  log(tag,JSON.stringify(safeErrorSummary(error,operation)));
}

export function unexpectedApiError(scope, error, type, message) {
  if(isHistoryCapacityError(error))return apiError('history_capacity',error.type==='history_capacity'?error.message:'在线窗口容量已满；原记录未覆盖，请换新窗口。',413);
  const reference = crypto.randomUUID().slice(0, 8);
  safeLogError(scope, error, { reference });
  return apiError(type, `${message}（${reference}）。`, 500);
}

export function redirect(location, headers = {}) {
  return new Response(null, {
    status: 302,
    headers: securityHeaders({ Location: location, ...headers }),
  });
}

export function sameOrigin(request, { allowMissingReferer = false } = {}) {
  const requestOrigin = new URL(request.url).origin;
  const origin = request.headers.get('Origin');
  if (origin) return origin === requestOrigin;
  const referer = request.headers.get('Referer');
  if (!referer) return allowMissingReferer;
  try {
    return new URL(referer).origin === requestOrigin;
  } catch {
    return false;
  }
}

export async function readBoundedBytes(request,limit=MAX_API_BODY_BYTES){
  const declared=request.headers.get('content-length');
  if(declared!==null&&(!/^\d+$/.test(declared)||!Number.isSafeInteger(Number(declared))))throw Object.assign(new Error('invalid_content_length'),{status:400});
  const tooLarge=()=>Object.assign(new Error('body_too_large'),{status:413});
  if(declared!==null&&Number(declared)>limit){
    try{await request.body?.cancel();}catch{}
    throw tooLarge();
  }
  const reader=request.body?.getReader();
  if(!reader)return new Uint8Array();
  const parts=[];let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>limit){try{await reader.cancel();}catch{}throw tooLarge();}
      parts.push(value);
    }
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;
  for(const part of parts){bytes.set(part,offset);offset+=part.byteLength;}
  return bytes;
}
export async function readText(request,limit=MAX_API_BODY_BYTES){
  return new TextDecoder().decode(await readBoundedBytes(request,limit));
}

export async function readJson(request, limit = MAX_API_BODY_BYTES) {
  const value = await readText(request, limit);
  if (!value.trim()) return {};
  try {
    return JSON.parse(value);
  } catch {
    const error = new Error('invalid_json');
    error.status = 400;
    throw error;
  }
}

export function protectedResponse(response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Vary', 'Cookie');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
