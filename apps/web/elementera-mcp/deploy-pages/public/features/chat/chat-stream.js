import { handleRecordCommand } from '../records-tools.js';
import { API, requestJson } from '../../core/api.js';
import { parseSseEventBlock } from '../../core/stream-format.js';

export { parseSseEventBlock as parseSseBlock } from '../../core/stream-format.js';


export function createCoastSseParser(onEvent) {
  let buffer = '';
  function drain() {
    while (true) {
      const match = buffer.match(/\r?\n\r?\n/);
      if (!match || match.index == null) return;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const parsed = parseSseEventBlock(block);
      if (parsed) onEvent(parsed);
    }
  }
  return Object.freeze({
    push(chunk) {
      buffer += String(chunk || '');
      drain();
    },
    finish() {
      drain();
      buffer = '';
    },
  });
}

const supported=()=>typeof Audio==='function'&&!!globalThis.indexedDB;
export async function requestChatResult(payload,signal,endpoint=API.chat){
  if(!supported())return requestJson(endpoint,{method:'POST',signal,body:JSON.stringify(payload)});
  let result;
  await requestChatStream(payload,{signal,endpoint,stream:false,onEvent:({event,data})=>{
    if(event==='error')throw Object.assign(Error(data.message||'请求失败'),data);
    if(event==='chat_result')result=data;
  }});
  if(!result)throw Error('未收到完整回复');
  return result;
}
export async function requestChatStream(payload, { signal, onEvent, endpoint = API.chat, stream=true }) {
  const device=supported()&&!!payload.source_turn_id&&!!payload.conversation_id;
  const response = await fetch(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, stream, ...(device?{records_device:1}:{}) }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const upstream = data?.error;
    const error = new Error(typeof upstream === 'string' ? upstream : upstream?.message || `请求失败（${response.status}）`);
    error.type = upstream?.type || 'request_failed';
    throw error;
  }
  if (!response.body) {
    const error = new Error('浏览器没有收到可读取的流。');
    error.type = 'stream_unavailable';
    throw error;
  }
  let selected = [];
  try {
    const header = JSON.parse(response.headers.get('X-Coast-Memory-Selected') || '[]');
    if (Array.isArray(header)) selected = header.map(String);
  } catch {
    selected = [];
  }
  if(!stream&&response.headers.get('Content-Type')?.includes('application/json')){
    onEvent({event:'chat_result',data:await response.json()});return [];
  }
  const seen=new Set(),session=new AbortController();
  const active=signal?AbortSignal.any([signal,session.signal]):session.signal;
  const parser = createCoastSseParser(item=>{
    if(item.event!=='record_command')return onEvent(item);
    if(!device||seen.has(item.data.ticket))return;
    seen.add(item.data.ticket);
    void handleRecordCommand(payload,item.data,active).catch(()=>{ /* server reports unconfirmed */ });
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.finish();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    session.abort();reader.releaseLock();
  }
  return selected;
}
