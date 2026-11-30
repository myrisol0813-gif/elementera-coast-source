import {getWritableHistoryRehearsal,readSelectedProducerState,selectedHeadGate,isPublishedArchiveSelection} from './chat-history-writable.js';
import {readDreamArchive,validateDreamMediaOrigin,validateDreamCandidateOrigin} from './dream-tide-archive.js';
import { safeToolPage } from './coast-archive-v2-tool-audit.js';
import { ensureChatSchema } from './chat-store.js';
import {readChatLayout} from './coast-archive-v2-layout.js';
import {recoverStaleReplyRuns} from './chat-reply-run.js';
import { ensureMemorySchema } from './memory-store/memory-schema.js';
import { MEMORY_OWNER_ID } from './memory-store/memory-normalize.js';
import { ensureCalendarSchema } from './calendar-store.js';
import { ensureVoiceSchema, voiceClipAudio, VOICE_LIMITS } from './voice-clips.js';
import {hasArchivedVoiceSchema,readArchivedVoice} from './chat-history-archive-attachments.js';
import { ARCHIVE_CHUNK_BYTES, digestBytes, describeObject } from './coast-archive-v2-chunks.js';
const id=/^[A-Za-z0-9_.:-]{1,160}$/;
const check=(ok,msg)=>{if(!ok)throw Object.assign(Error(msg),{status:400});};
const active="SELECT id FROM conversations WHERE user_id='owner' AND deleted_at IS NULL AND conversation_kind='chat'";
export const memColumns='id,entry_type,scope,conversation_id,title,life_core,content,usage_hint,avoid_hint,source_type,source_ref_json,promoted_from_id,memory_level,status,user_confirmed,recall_count,last_recalled_at,memory_tags_json,supersedes_entry_id,last_confirmed_at,revision_action,source_model,source_window,source_time,tag,migration_status,created_at,updated_at,deleted_at';
export const pocketColumns='id,conversation_id,source_type,source_ref_json,source_text,suggested_title,suggested_life_core,suggested_usage_hint,suggested_avoid_hint,candidate_id,title,life_core,content,usage_hint,avoid_hint,source_refs_json,source_excerpt,fingerprint,status,resolved_entry_id,recall_count,last_recalled_at,memory_tags_json,source_model,source_window,source_time,tag,migration_status,supersedes_entry_id,last_confirmed_at,revision_action,created_at,updated_at,deleted_at';
// Fixed module registry, no user-provided table or column names.
const modules={
  chat:{ensure:ensureChatSchema,sql:"SELECT id, title, room_type, created_at,updated_at,deleted_at,title_manual,title_generated_at,title_model_id,source,source_window_id FROM conversations WHERE user_id='owner' AND deleted_at IS NULL AND conversation_kind='chat'"},
  memory_entries:{ensure:ensureMemorySchema,sql:"SELECT "+memColumns+" FROM memory_entries WHERE user_id=? AND deleted_at IS NULL AND ((scope='global' AND conversation_id IS NULL) OR (scope='conversation' AND conversation_id IN ("+active+")))",params:[MEMORY_OWNER_ID]},
  memory_pockets:{ensure:ensureMemorySchema,sql:"SELECT "+pocketColumns+" FROM memory_pockets WHERE user_id=? AND deleted_at IS NULL AND conversation_id IN ("+active+")",params:[MEMORY_OWNER_ID]},
  calendar:{ensure:ensureCalendarSchema,sql:"SELECT id,day,kind,title,body,recurrence,author,source,conversation_id,source_turn_id,tool_call_id,model_label,created_at,updated_at,anniversary_start_day,anniversary_mode,anniversary_target_days,anniversary_pinned FROM coast_calendar_entries_v2 WHERE (conversation_id IS NULL OR conversation_id IN ("+active+"))"},
  model_profile:{ensure:ensureChatSchema,sql:"SELECT user_id AS id,assistant_avatar_dataurl,current_chat_model,current_image_model,model_box_json,updated_at FROM chat_profiles WHERE user_id='owner'",key:"user_id"},
  voice:{ensure:ensureVoiceSchema,sql:"SELECT v.id,v.conversation_id,v.turn_id,v.message_id,v.source,v.model_label,v.voice_id,v.text,v.audio_bytes,v.created_at FROM coast_voice_clips v WHERE v.conversation_id IN ("+active+")"}
};
export const RECORD_MODULES=Object.freeze([...Object.keys(modules),'tools','chat_layout']);
export async function archiveRecordPage(db,module,{cursor='',limit=20}={}){
  if(module==='tools')return safeToolPage(db,{cursor,limit});
  if(module==='chat_layout'){check(cursor===''||cursor==='owner','invalid layout cursor');return {items:cursor?[]:[await readChatLayout(db)],next_cursor:null};}
  check(Object.hasOwn(modules,module),'unsupported record module');
  check(cursor===''||id.test(cursor),'invalid archive cursor');
  check(Number.isInteger(limit)&&limit>=1&&limit<=100,'invalid archive page size');
  const m=modules[module];await m.ensure(db);
  // Chat list is metadata only: history is fetched individually, never truncated to a UI preview.
  let rows;
  if(module==='voice'&&await hasArchivedVoiceSchema(db)){
    const live=m.sql;
    const archived="SELECT a.record_id AS id,a.conversation_id,json_extract(a.metadata_json,'$.turn_id') AS turn_id,json_extract(a.metadata_json,'$.message_id') AS message_id,json_extract(a.metadata_json,'$.source') AS source,json_extract(a.metadata_json,'$.model_label') AS model_label,json_extract(a.metadata_json,'$.voice_id') AS voice_id,json_extract(a.metadata_json,'$.text') AS text,json_extract(a.metadata_json,'$.audio_bytes') AS audio_bytes,json_extract(a.metadata_json,'$.created_at') AS created_at FROM coast_history_archive_voices a WHERE a.conversation_id IN ("+active+")";
    rows=(await db.prepare("SELECT * FROM ("+live+" UNION ALL "+archived+") WHERE id>? ORDER BY id LIMIT ?").bind(cursor,limit+1).all()).results||[];
  }else rows=(await db.prepare(m.sql+' AND '+(m.key||'id')+'>? ORDER BY '+(m.key||'id')+' LIMIT ?').bind(...(m.params||[]),cursor,limit+1).all()).results||[];
  const items=rows.slice(0,limit);
  if(module==='memory_pockets'){
    const histories=new Map();
    for(const row of items)if(row.source_type==='dream_tide'||row.id.startsWith('pocket_dream_')){
      if(!histories.has(row.conversation_id))histories.set(row.conversation_id,await readDreamArchive(db,row.conversation_id));
      validateDreamCandidateOrigin(histories.get(row.conversation_id),row);
    }
  }
  return {items,next_cursor:rows.length>limit?items.at(-1).id:null};
}
export async function readArchiveChat(db,conversationId){
  check(id.test(conversationId),'invalid conversation id');await ensureChatSchema(db);
  const conversation=await db.prepare(modules.chat.sql+' AND id=?').bind(conversationId).first();
  if(!conversation)throw Object.assign(Error('conversation not found'),{status:404});
  const selected=await getWritableHistoryRehearsal(db,conversationId);
  if(selected){
    if(isPublishedArchiveSelection(selected))throw Object.assign(Error('只读恢复窗口暂不支持完整再归档，请保留原始ZIP。'),{status:409,type:'archive_history_unavailable'});
    // Compatibility export remains bounded by the existing restore capacity.
    // Never use the frozen original as if it represented the current head.
    const limit=1500000,gate=selectedHeadGate(selected);
    const idle=async()=>Boolean(await db.prepare("SELECT 1 WHERE "+gate.sql+" AND NOT EXISTS(SELECT 1 FROM chat_single_runs WHERE conversation_id=?) AND NOT EXISTS(SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running') AND NOT EXISTS(SELECT 1 FROM dream_tide_runs WHERE conversation_id=? AND status='running')").bind(...gate.args,conversationId,conversationId,conversationId).first());
    if(!await idle())throw Object.assign(Error('分段历史正在变化或生成中，请结束任务后重新导出。'),{status:409,type:'archive_history_changed'});
    const dream_tide=await readDreamArchive(db,conversationId);
    const state=await readSelectedProducerState(db,selected,{maxBytes:limit,maxTurns:400});
    const raw=JSON.stringify(state);
    if(new TextEncoder().encode(raw).length>limit)throw Object.assign(Error('分段历史超过旧版完整归档容量1500000字节，未裁剪。'),{status:413,type:'archive_history_capacity'});
    const lastDream=await readDreamArchive(db,conversationId);
    if(JSON.stringify(lastDream)!==JSON.stringify(dream_tide)||!await idle())throw Object.assign(Error('归档期间历史或自主活动已变化，请重新导出。'),{status:409,type:'archive_history_changed'});
    const result={conversation:{...conversation,updated_at:selected.history_updated_at},history_json:raw,history_updated_at:selected.history_updated_at,...(dream_tide?{dream_tide}:{})};
    // The restore reader limits the *encoded record envelope*, not just its
    // nested history string (JSON escaping and wake receipts add bytes).
    if(new TextEncoder().encode(JSON.stringify({kind:'chat',data:result})).length>1800000)throw Object.assign(Error('完整归档记录超过恢复容量1800000字节，未裁剪。'),{status:413,type:'archive_history_capacity'});
    return result;
  }
  await recoverStaleReplyRuns(db,Date.now(),conversationId);
  if(conversation.source==='rikkahub')await (await import('./rikkahub-import-store.js')).migrateLegacyRikkaAttachments(db,conversationId);
  // Check the ledger in the same SQL snapshot as the history. Never archive
  // a claimed/pending media slot without the execution state that owns it.
  const row=await db.prepare("SELECT s.state_json,s.updated_at,EXISTS(SELECT 1 FROM chat_reply_runs r WHERE r.conversation_id=s.conversation_id AND r.status='running') AS reply_active FROM conversation_states s WHERE s.conversation_id=?").bind(conversationId).first();
  if(!row)throw Object.assign(Error('conversation history missing'),{status:409});
  if(row.reply_active)throw Object.assign(Error('该窗口正在连续回复，请结束本组后重新导出。'),{status:409,type:'archive_reply_run_active'});
  // Preserve the persisted JSON text, including historical receipt numeric tokens.
  const dream_tide=await readDreamArchive(db,conversationId);
  if(await getWritableHistoryRehearsal(db,conversationId))throw Object.assign(Error('归档期间历史权威已变化，请重新导出。'),{status:409,type:'archive_history_changed'});
  return {conversation,history_json:row.state_json,history_updated_at:row.updated_at,...(dream_tide?{dream_tide}:{})};
}
export async function readArchiveVoice(db,clipId){
  check(id.test(clipId),'invalid voice clip id');await ensureVoiceSchema(db);
  const archived=await readArchivedVoice(db,clipId);if(archived)return archived;
  const metadata=await db.prepare(modules.voice.sql+' AND id=?').bind(clipId).first();
  if(!metadata)throw Object.assign(Error('voice clip not found'),{status:404});
  if(metadata.source==='dream_tide'||clipId.startsWith('voice_dream_'))validateDreamMediaOrigin(await readDreamArchive(db,metadata.conversation_id),metadata,'voice');
  const bytes=await voiceClipAudio(db,clipId);
  check(bytes.length===metadata.audio_bytes&&bytes.length>0&&bytes.length<=VOICE_LIMITS.audio_bytes,'voice original incomplete');
  const chunks=[];for(let i=0;i<bytes.length;i+=ARCHIVE_CHUNK_BYTES)chunks.push(bytes.subarray(i,i+ARCHIVE_CHUNK_BYTES));
  const descriptor=await describeObject(bytes.length,await Promise.all(chunks.map(digestBytes)),{maxBytes:VOICE_LIMITS.audio_bytes});
  return {metadata,descriptor,chunks};
}
