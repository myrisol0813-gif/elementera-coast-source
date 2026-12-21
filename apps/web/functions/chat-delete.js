// A resource owner is not a backup: its history is empty. Only explicitly
// saved material moves, with stable media IDs. D1 batch is atomic.
import {ensureChatAttachmentSchema} from './chat-attachments.js';
import {ensureTreasureSchema} from './coast-vault-treasures.js';
import {ensureMediaLabelSchema} from './coast-vault-media-labels.js';
import {ensureStickerLibrarySchema} from './sticker-library.js';
import {ensureVoiceSchema} from './voice-clips.js';
import {ensureMemorySchema} from './memory-store.js';
import {ensureImportTombstones} from './coast-archive-v2-layout.js';
export async function deleteChatRecords(db,row,emptyHistory,now){
 const cid=row.id,owner='saved-materials:'+crypto.randomUUID();
 await ensureChatAttachmentSchema(db);await ensureTreasureSchema(db);await ensureMediaLabelSchema(db);
 await ensureStickerLibrarySchema(db);await ensureVoiceSchema(db);await ensureMemorySchema(db);await ensureImportTombstones(db);
 const tables=new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(r=>r.name));
 const statements=[],add=(sql,...args)=>statements.push(db.prepare(sql).bind(...args));
 const remove=(table,column='conversation_id')=>{if(tables.has(table))add('DELETE FROM '+table+' WHERE '+column+'=?',cid);};
 add("INSERT INTO conversations(id,user_id,title,created_at,updated_at,title_manual,conversation_kind,room_type,source,source_window_id) SELECT ?,'owner','独立珍藏（原聊天已删除）',?,?,1,'chat','main','saved_materials',? WHERE EXISTS(SELECT 1 FROM coast_vault_treasures WHERE conversation_id=?) OR EXISTS(SELECT 1 FROM coast_sticker_library WHERE conversation_id=?) OR EXISTS(SELECT 1 FROM memory_entries WHERE conversation_id=?) OR EXISTS(SELECT 1 FROM memory_pockets WHERE conversation_id=? AND deleted_at IS NOT NULL) OR EXISTS(SELECT 1 FROM coast_voice_clips WHERE conversation_id=? AND source='dream_tide' AND turn_id IS NULL) OR EXISTS(SELECT 1 FROM chat_attachments WHERE conversation_id=? AND id GLOB 'att_dream_*' AND turn_id IS NULL)",owner,now,now,cid,cid,cid,cid,cid,cid,cid);
 add('INSERT INTO conversation_states(conversation_id,state_json,updated_at) SELECT id,?,? FROM conversations WHERE id=?',emptyHistory,now,owner);
 add("UPDATE chat_attachments SET conversation_id=?,turn_id=NULL WHERE conversation_id=? AND (id IN (SELECT source_id FROM coast_vault_treasures WHERE conversation_id=? AND kind IN ('image','file')) OR id IN (SELECT attachment_id FROM coast_sticker_library WHERE conversation_id=?) OR (id GLOB 'att_dream_*' AND turn_id IS NULL))",owner,cid,cid,cid);
 add("UPDATE coast_voice_clips SET conversation_id=?,turn_id=NULL,message_id=NULL WHERE conversation_id=? AND (id IN (SELECT source_id FROM coast_vault_treasures WHERE conversation_id=? AND kind='audio') OR (source='dream_tide' AND turn_id IS NULL))",owner,cid,cid);
 add("UPDATE coast_vault_media_labels SET source_key='image:'||?||':'||substr(source_key,length('image:'||?||':')+1) WHERE source_key IN (SELECT 'image:'||?||':'||id FROM chat_attachments WHERE conversation_id=?)",owner,cid,cid,owner);
 add("DELETE FROM coast_vault_media_labels WHERE substr(source_key,1,length('image:'||?||':'))='image:'||?||':'",cid,cid);
 add("UPDATE coast_sticker_library SET conversation_id=? WHERE conversation_id=?",owner,cid);
 add("UPDATE coast_vault_treasures SET conversation_id=?,source_key=kind||':'||?||':'||source_id,turn_id=NULL,message_id=NULL WHERE conversation_id=?",owner,owner,cid);
 // Never silently promote scoped memory into global recall.
 add("UPDATE memory_entries SET conversation_id=? WHERE conversation_id=?",owner,cid);
 add("UPDATE memory_pockets SET conversation_id=? WHERE conversation_id=? AND deleted_at IS NOT NULL",owner,cid);
 add("DELETE FROM memory_pockets WHERE conversation_id=? AND deleted_at IS NULL",cid);
 for(const table of ['coast_library_notes','coast_calendar_entries_v2','daily_moments','daily_diaries']){
   if(tables.has(table))add('UPDATE '+table+' SET conversation_id=NULL,source_turn_id=NULL WHERE conversation_id=?',cid);
 }
 add('DELETE FROM chat_attachment_chunks WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE conversation_id=?)',cid);
 add('DELETE FROM chat_attachment_integrity WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE conversation_id=?)',cid);
 remove('chat_attachments');
 add('DELETE FROM coast_voice_chunks WHERE clip_id IN (SELECT id FROM coast_voice_clips WHERE conversation_id=?)',cid);remove('coast_voice_clips');
 if(tables.has('rikkahub_import_attachments')){
   if(tables.has('rikkahub_import_attachment_chunks'))add('DELETE FROM rikkahub_import_attachment_chunks WHERE attachment_id IN (SELECT id FROM rikkahub_import_attachments WHERE conversation_id=?)',cid);
   remove('rikkahub_import_attachments');
 }
 if(row.source==='rikkahub'&&row.source_window_id)add('INSERT OR IGNORE INTO chat_import_tombstones(source_window_id) VALUES (?)',row.source_window_id);
 for(const table of ['dream_tide_steps','dream_tide_tool_events'])add('DELETE FROM '+table+' WHERE claim_id IN (SELECT claim_id FROM dream_tide_runs WHERE conversation_id=?)',cid);
 for(const table of ['dream_tide_notes','dream_tide_replies','dream_tide_runs','dream_tide_arms','dream_tide_arrivals','chat_device_receipts','chat_reply_runs','chat_single_runs','conversation_landing_letters','conversation_soil_snapshots','conversation_soils','coast_mystic_dogtalk_snapshots','coast_mystic_dogtalk','coast_tool_runs','message_model_metadata','chat_partition_memberships','chat_project_memberships','conversation_states'])remove(table);
 if(tables.has('turns')){
   for(const table of ['assistant_variants','user_variants'])if(tables.has(table))add('DELETE FROM '+table+' WHERE turn_id IN (SELECT id FROM turns WHERE conversation_id=?)',cid);
   remove('turns');
 }
 add("DELETE FROM conversations WHERE id=? AND user_id='owner'",cid);
 await db.batch(statements);
}

// Only a confirmed revision can remove records. Compute the difference over
// every branch (including inactive alternatives), then apply it in the same
// D1 batch as the compare-and-swap. Never infer ownership from a file name.
function references(state){
 const messages=new Set(),attachments=new Map(),turns=new Set(),voices=new Set();
 for(const t of state.turns){
  turns.add(t.id);
  for(const v of [...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()]){
   messages.add(v.id);
   for(const a of v.attachments||[])attachments.set(a.id,t.id);
   for(const id of v.voice_ids||[])voices.add(id);
  }
 }
 return {messages,attachments,turns,voices};
}
export async function commitMessageDeletion(db,update,cid,before,after,nextJson){
 const old=references(before),live=references(after);
 const removed=(a,b)=>JSON.stringify([...a].filter(k=>!b.has(k)));
 const ids=removed(old.messages,live.messages),turns=removed(old.turns,live.turns);
 const files=JSON.stringify([...old.attachments].filter(([id])=>!live.attachments.has(id)));
 const statements=[update];
 const tables=new Set((await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(r=>r.name));
 const add=(sql,...args)=>statements.push(db.prepare(sql+' AND EXISTS(SELECT 1 FROM conversation_states WHERE conversation_id=? AND state_json=?)').bind(...args,cid,nextJson));
 if(files!=='[]'){
  await ensureChatAttachmentSchema(db);await ensureTreasureSchema(db);await ensureMediaLabelSchema(db);await ensureStickerLibrarySchema(db);
  const candidates=`SELECT a.id FROM chat_attachments a JOIN json_each(?) f ON a.id=json_extract(f.value,'$[0]')
    WHERE a.conversation_id=? AND (a.turn_id=json_extract(f.value,'$[1]') OR (a.turn_id IS NULL AND a.id NOT GLOB 'att_dream_*'))
    AND NOT EXISTS(SELECT 1 FROM coast_vault_treasures v WHERE v.source_id=a.id AND v.kind IN ('image','file'))
    AND NOT EXISTS(SELECT 1 FROM coast_sticker_library s WHERE s.attachment_id=a.id)`;
  add("DELETE FROM coast_vault_media_labels WHERE source_key IN (SELECT 'image:'||?||':'||id FROM ("+candidates+"))",cid,files,cid);
  add("DELETE FROM chat_attachment_chunks WHERE attachment_id IN ("+candidates+")",files,cid);
  add("DELETE FROM chat_attachment_integrity WHERE attachment_id IN ("+candidates+")",files,cid);
  add("DELETE FROM chat_attachments WHERE id IN ("+candidates+")",files,cid);
  // Detach retained originals from the removed turn without changing their stable IDs.
  add("UPDATE chat_attachments SET turn_id=NULL WHERE conversation_id=? AND turn_id IN (SELECT value FROM json_each(?)) AND id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))",cid,turns,files);
 }
 if(ids!=='[]'&&tables.has('message_model_metadata'))
  add('DELETE FROM message_model_metadata WHERE conversation_id=? AND message_id IN (SELECT value FROM json_each(?))',cid,ids);
 if(tables.has('coast_voice_clips')){
  await ensureTreasureSchema(db);
  const clips=`SELECT c.id FROM coast_voice_clips c WHERE c.conversation_id=? AND
   (c.message_id IN (SELECT value FROM json_each(?)) OR c.turn_id IN (SELECT value FROM json_each(?)))
   AND c.id NOT IN (SELECT value FROM json_each(?))
   AND NOT EXISTS(SELECT 1 FROM coast_vault_treasures v WHERE v.kind='audio' AND v.source_id=c.id)`;
  const args=[cid,ids,turns,JSON.stringify([...live.voices])];
  add('DELETE FROM coast_voice_chunks WHERE clip_id IN ('+clips+')',...args);
  add('DELETE FROM coast_voice_clips WHERE id IN ('+clips+')',...args);
  add('UPDATE coast_voice_clips SET turn_id=NULL,message_id=NULL WHERE conversation_id=? AND (turn_id IN (SELECT value FROM json_each(?)) OR message_id IN (SELECT value FROM json_each(?))) AND id IN (SELECT source_id FROM coast_vault_treasures WHERE kind=\'audio\')',cid,turns,ids);
 }
 if(tables.has('coast_vault_treasures'))add('UPDATE coast_vault_treasures SET turn_id=NULL,message_id=NULL WHERE conversation_id=? AND (turn_id IN (SELECT value FROM json_each(?)) OR message_id IN (SELECT value FROM json_each(?)))',cid,turns,ids);
 if(turns!=='[]')add("DELETE FROM chat_reply_runs WHERE conversation_id=? AND status!='running' AND turn_id IN (SELECT value FROM json_each(?))",cid,turns);
 return (await db.batch(statements))[0];
}
