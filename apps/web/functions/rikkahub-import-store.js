import {ensureChatAttachmentSchema,MAX_ATTACHMENT_BYTES,attachmentIntegrityInsert} from './chat-attachments.js';
import {hasImportTombstone} from './coast-archive-v2-layout.js';
import {
  ChatStoreError,
  normalizeState,
  ensureChatSchema,
  sanitizeId,
  sanitizeTitle,
} from './chat-store.js';
import { ensureChatPartitions } from './chat-partitions.js';

const USER_ID = 'owner';
const IMPORT_SOURCE = 'rikkahub';
const MAX_MESSAGES = 1200;
const MAX_ATTACHMENTS = 40;
const MAX_ATTACHMENT_BASE64 = 16 * 1024 * 1024;
const CHUNK_CHARS = 512 * 1024;
const schemaPromises = new WeakMap();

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

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function normalizeAttachment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !value.id) return null;
  const dataBase64 = String(value.data_base64 || value.dataBase64 || '').replace(/\s+/g, '');
  if (!dataBase64 || dataBase64.length > MAX_ATTACHMENT_BASE64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) {
    throw new ChatStoreError('invalid_rikkahub_attachment', 'RikkaHub 附件数据无效或过大。', 400);
  }
  return {
    id: sanitizeId(value.id, 'rikka_attachment'),
    name: clip(value.name || value.filename || '附件', 180),
    mime_type: clip(value.mime_type || value.mimeType || 'application/octet-stream', 120),
    byte_length: Math.max(0, Math.trunc(Number(value.byte_length || value.byteLength) || Math.floor(dataBase64.length * 3 / 4))),
    sha256: clip(value.sha256 || '', 80),
    data_base64: dataBase64,
  };
}

async function createSchema(db) {
  await ensureChatSchema(db);
  await run(db, `CREATE TABLE IF NOT EXISTS rikkahub_import_attachments (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_length INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    created_at INTEGER NOT NULL
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS rikkahub_import_attachment_chunks (
    attachment_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    data_base64 TEXT NOT NULL,
    PRIMARY KEY (attachment_id, chunk_index)
  )`);
  const columns = await all(db, 'PRAGMA table_info(rikkahub_import_attachments)');
  if (!columns.some((column) => column.name === 'message_id')) {
    await run(db, "ALTER TABLE rikkahub_import_attachments ADD COLUMN message_id TEXT NOT NULL DEFAULT ''");
  }
  await run(db, 'CREATE INDEX IF NOT EXISTS idx_rikkahub_attachments_conversation ON rikkahub_import_attachments(conversation_id)');
  await run(db, 'CREATE INDEX IF NOT EXISTS idx_rikkahub_attachments_message ON rikkahub_import_attachments(conversation_id, message_id)');
}

export async function ensureRikkaHubImportSchema(db) {
  let ready = schemaPromises.get(db);
  if (!ready) {
    ready = createSchema(db);
    schemaPromises.set(db, ready);
  }
  try {
    await ready;
  } catch (error) {
    schemaPromises.delete(db);
    throw error;
  }
}

function importedVariant(message) {
  return {
    id: message.id,
    content: message.content,
    created_at: message.created_at,
    message_source: IMPORT_SOURCE,
    display_author: message.role === 'user' ? '屋主' : 'RikkaHub',
    ...(message.model_id ? { model_id: message.model_id } : {}),
  };
}

function messagesToCanonicalState(messages) {
  const turns = [];
  let current = null;
  for (const message of messages) {
    if (message.role === 'user') {
      current = {
        id: crypto.randomUUID(),
        user: { active: 0, variants: [importedVariant(message)] },
        assistant: { activeByUserVariant: { 0: 0 }, variantsByUserVariant: { 0: [] } },
      };
      turns.push(current);
      continue;
    }
    if (!current || current.assistant.variantsByUserVariant['0'].length) {
      current = {
        id: crypto.randomUUID(),
        user: { active: 0, variants: [] },
        assistant: { activeByUserVariant: { 0: 0 }, variantsByUserVariant: { 0: [] } },
      };
      turns.push(current);
    }
    current.assistant.variantsByUserVariant['0'].push(importedVariant(message));
    current.assistant.activeByUserVariant['0'] = current.assistant.variantsByUserVariant['0'].length - 1;
  }
  const updatedAt = messages.length ? messages[messages.length - 1].created_at : new Date().toISOString();
  return { version: 4, updated_at: updatedAt, turns };
}

async function importedConversation(db, sourceWindowId) {
  return first(db, `SELECT id, deleted_at FROM conversations
    WHERE user_id = ? AND source = ? AND source_window_id = ?
    LIMIT 1`, [USER_ID, IMPORT_SOURCE, sourceWindowId]);
}

async function clearAttachments(db, conversationId) {
  await run(db, `DELETE FROM rikkahub_import_attachment_chunks
    WHERE attachment_id IN (
      SELECT id FROM rikkahub_import_attachments WHERE conversation_id = ?
    )`, [conversationId]);
  await run(db, 'DELETE FROM rikkahub_import_attachments WHERE conversation_id = ?', [conversationId]);
}

export async function listRikkaHubAttachments(db, conversationId) {
  await ensureRikkaHubImportSchema(db);
  const id = sanitizeId(conversationId, 'conversation');
  const rows = await all(db, `SELECT a.id, a.message_id, a.filename, a.mime_type, a.byte_length
    FROM rikkahub_import_attachments a
    JOIN conversations c ON c.id = a.conversation_id
    WHERE a.conversation_id = ? AND c.user_id = ? AND c.deleted_at IS NULL AND c.source = ?
    ORDER BY a.created_at ASC, a.id ASC`, [id, USER_ID, IMPORT_SOURCE]);
  return rows.map((row) => ({
    id: row.id,
    message_id: row.message_id,
    name: row.filename || '附件',
    mime_type: row.mime_type || 'application/octet-stream',
    byte_length: Math.max(0, Number(row.byte_length || 0)),
    url: `/api/rikkahub/attachments/${encodeURIComponent(row.id)}`,
  }));
}

// Fresh imports only. Never overwrite a live or deleted source identity.
export async function importRikkaHubConversation(db, value = {}) {
  await ensureRikkaHubImportSchema(db);
  await ensureChatPartitions(db);
  await ensureChatAttachmentSchema(db);
  const fail=(type,message,status=400)=>{throw new ChatStoreError(type,message,status);};
  const strictId=(v)=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
  const sourceWindowId=value.source_window_id??value.sourceWindowId;
  if(!strictId(sourceWindowId))fail('invalid_rikkahub_import','来源 ID 缺失或无效。');
  const existing=await importedConversation(db,sourceWindowId);
  if(existing)return {status:'skipped',reason:existing.deleted_at?'source_deleted':'source_exists',source_window_id:sourceWindowId,message_count:0,attachment_count:0};
  if(await hasImportTombstone(db,sourceWindowId))return {status:'skipped',reason:'source_deleted',source_window_id:sourceWindowId,message_count:0,attachment_count:0};
  if(!Array.isArray(value.messages)||!value.messages.length||value.messages.length>MAX_MESSAGES)fail('rikkahub_import_limit','窗口须包含 1–1200 条消息。',413);
  const seen=new Set(), referenced=new Map();
  const messages=value.messages.map((m,i)=>{
    if(!m||!strictId(m.id)||seen.has(m.id)||!['user','assistant'].includes(m.role)||typeof m.content!=='string')fail('invalid_rikkahub_message','第 '+(i+1)+' 条消息 ID、角色或正文无效。');
    seen.add(m.id);
    const when=m.created_at??m.createdAt;
    if(typeof when!=='string'||!(/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(when))||!Number.isFinite(Date.parse(when)))fail('invalid_rikkahub_timestamp','第 '+(i+1)+' 条时间缺失或无时区，请先校正。');
    const refs=m.attachments??[];
    if(!Array.isArray(refs)||refs.length>12||refs.some(a=>!strictId(a?.id)))fail('invalid_rikkahub_attachment','每条消息最多 12 个有效附件引用。');
    if(!m.content.trim()&&!refs.length)fail('empty_rikkahub_message','存在空消息，请先校正。');
    for(const a of refs){const list=referenced.get(a.id)||[];if(list.includes(m.id))fail('duplicate_rikkahub_ref','同条消息重复引用附件。');list.push(m.id);referenced.set(a.id,list);}
    const model=m.model_id??m.modelId??'';
    if(typeof model!=='string'||model.length>180)fail('invalid_rikkahub_model','模型标识无效或超过 180 字符。');
    return {...m,created_at:when,model_id:model};
  });
  const originals=value.attachments??[];
  if(!Array.isArray(originals)||originals.length>MAX_ATTACHMENTS)fail('rikkahub_attachment_limit','窗口最多 40 个附件原件。',413);
  const available=new Map();
  for(const a of originals){
    if(!a||!strictId(a.id)||available.has(a.id)||!referenced.has(a.id))fail('invalid_rikkahub_attachment','附件 ID 重复、无效或无消息归属。');
    const data=a.data_base64??a.dataBase64;
    if(typeof data!=='string'||!data.length||data.length%4||data.length>MAX_ATTACHMENT_BASE64||!/^[A-Za-z0-9+/]*={0,2}$/.test(data))fail('invalid_rikkahub_attachment','附件 Base64 无效或过大。');
    let bytes;try{bytes=decodeBase64(data);}catch{fail('invalid_rikkahub_attachment','附件 Base64 无效。');}
    if(!bytes.length||bytes.length>MAX_ATTACHMENT_BYTES)fail('rikkahub_attachment_limit','单个附件须非空且不超过 8 MiB。',413);
    const length=a.byte_length??a.byteLength;
    if(length!=null&&length!==bytes.length)fail('rikkahub_attachment_length','附件长度校验失败。');
    const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
    if(a.sha256&&String(a.sha256).toLowerCase()!==hash)fail('rikkahub_attachment_hash','附件 SHA-256 校验失败。');
    const name=a.name??a.filename??'附件',mime=a.mime_type??a.mimeType??'application/octet-stream';
    if(typeof name!=='string'||!name.trim()||name.trim()!==name||name.length>180||/[\r\n\t\x00]/.test(name)||typeof mime!=='string'||mime.length>120||!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime))fail('invalid_rikkahub_attachment','附件名称或类型无效。');
    available.set(a.id,{name,mime,bytes,hash,data});
  }
  if([...referenced.keys()].some(id=>!available.has(id)))fail('rikkahub_attachment_missing','存在缺失附件，未导入。');
  const count=[...referenced.values()].reduce((n,x)=>n+x.length,0);
  if(count>MAX_ATTACHMENTS)fail('rikkahub_attachment_limit','附件引用总数超过 40。',413);
  const raw=messagesToCanonicalState(messages);
  const originalsToWrite=[];
  for(const turn of raw.turns)for(const variant of [...turn.user.variants,...Object.values(turn.assistant.variantsByUserVariant).flat()]){
    const message=messages.find(m=>m.id===variant.id);
    for(const ref of message.attachments??[]){
      const a=available.get(ref.id),aid='att_'+crypto.randomUUID(),stamp=Date.parse(message.created_at),kind=a.mime.startsWith('image/')?'image':'file';
      const attachment={id:aid,type:kind,name:a.name,mime:a.mime,size:a.bytes.length,storage_key:'chat-attachment:'+aid,created_at:message.created_at};
      (variant.attachments??=[]).push(attachment);
      originalsToWrite.push({id:aid,turn:turn.id,kind,a,stamp});
    }
  }
  if(raw.turns.length>=400)fail('rikkahub_turn_limit','当前窗口上限 400 轮；导入必须少于 400 轮，为续聊保留空间。',413);
  const state=normalizeState(raw), encoded=JSON.stringify(state);
  const saved=state.turns.flatMap(t=>[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()]);
  if(saved.length!==messages.length||saved.some((v,i)=>v.id!==messages[i].id||v.content!==messages[i].content||v.created_at!==messages[i].created_at||(v.model_id||'')!==(messages[i].model_id||'')))fail('rikkahub_state_loss','当前聊天结构无法无损保存该窗口，未导入。',413);
  if(saved.reduce((n,v)=>n+(v.attachments?.length||0),0)!==count)fail('rikkahub_attachment_loss','附件引用无法无损保存，未导入。',413);
  if(new TextEncoder().encode(encoded).length>1500000)fail('rikkahub_state_limit','窗口状态超过 1500000 UTF-8 字节，未导入。',413);
  const title=value.title??'未命名窗口';
  if(typeof title!=='string'||title.length>200||/[\r\n\x00]/.test(title))fail('invalid_rikkahub_title','窗口标题无效或超过 200 字符。');
  const target=value.partition_id??null;
  if(target!==null&&(!strictId(target)||!await first(db,'SELECT id FROM chat_partitions WHERE id=? AND user_id=?',[target,USER_ID])))fail('partition_not_found','目标分区不存在。',409);
  const cid=crypto.randomUUID(), created=Number.isSafeInteger(value.source_created_at_ms)&&value.source_created_at_ms>0?value.source_created_at_ms:Date.parse(messages[0].created_at), updated=Number.isSafeInteger(value.source_updated_at_ms)&&value.source_updated_at_ms>0?value.source_updated_at_ms:Date.parse(messages.at(-1).created_at);
  const stmt=(sql,...args)=>db.prepare(sql).bind(...args);
  const writes=[
    stmt("INSERT INTO conversations (id,user_id,title,room_type,source,source_window_id,created_at,updated_at,conversation_kind,title_manual) VALUES (?,?,?,'main',?,?,?,?,'chat',1)",cid,USER_ID,title||'未命名窗口',IMPORT_SOURCE,sourceWindowId,created,updated),
    stmt('INSERT INTO conversation_states (conversation_id,state_json,updated_at) VALUES (?,?,?)',cid,encoded,updated)
  ];
  // A disappeared target makes the NOT NULL membership insert fail atomically.
  if(target!==null)writes.push(stmt('INSERT INTO chat_partition_memberships (conversation_id,partition_id) VALUES (?,(SELECT id FROM chat_partitions WHERE id=? AND user_id=?))',cid,target,USER_ID));
  for(const {id,turn,kind,a,stamp} of originalsToWrite){
    writes.push(stmt('INSERT INTO chat_attachments (id,conversation_id,turn_id,kind,name,mime,size,data,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',id,cid,turn,kind,a.name,a.mime,a.bytes.length,new Uint8Array(),stamp,stamp));
    for(let offset=0,index=0;offset<a.bytes.length;offset+=1048576,index++)writes.push(stmt('INSERT INTO chat_attachment_chunks (attachment_id,chunk_index,data) VALUES (?,?,?)',id,index,a.bytes.slice(offset,offset+1048576)));
    writes.push(await attachmentIntegrityInsert(db,id,a.bytes));
  }
  if(writes.length>100||[...referenced].reduce((n,[id,refs])=>n+available.get(id).data.length*refs.length,0)>14*1024*1024)fail('rikkahub_import_limit','整窗附件写入超过安全批次上限，未导入。',413);
  try{await db.batch(writes);}catch(error){const raced=await importedConversation(db,sourceWindowId);if(raced)return {status:'skipped',reason:raced.deleted_at?'source_deleted':'source_exists',source_window_id:sourceWindowId,message_count:0,attachment_count:0};throw error;}
  return {status:'imported',conversation_id:cid,source:IMPORT_SOURCE,source_window_id:sourceWindowId,message_count:messages.length,turn_count:state.turns.length,attachment_count:count,partition_id:target};
}

function decodeBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function readRikkaHubAttachment(db, attachmentId) {
  await ensureRikkaHubImportSchema(db);
  const id = sanitizeId(attachmentId, 'rikka_attachment');
  const attachment = await first(db, `SELECT a.id, a.filename, a.mime_type, a.byte_length
    FROM rikkahub_import_attachments a
    JOIN conversations c ON c.id = a.conversation_id
    WHERE a.id = ? AND c.user_id = ? AND c.deleted_at IS NULL AND c.source = ?`, [id, USER_ID, IMPORT_SOURCE]);
  if (!attachment) throw new ChatStoreError('rikkahub_attachment_not_found', 'RikkaHub 附件不存在。', 404);
  const chunks = await all(db, `SELECT data_base64 FROM rikkahub_import_attachment_chunks
    WHERE attachment_id = ? ORDER BY chunk_index ASC`, [id]);
  if (!chunks.length) throw new ChatStoreError('rikkahub_attachment_missing', 'RikkaHub 附件内容缺失。', 404);
  return {
    filename: attachment.filename,
    mime_type: attachment.mime_type || 'application/octet-stream',
    byte_length: Number(attachment.byte_length || 0),
    bytes: decodeBase64(chunks.map((row) => row.data_base64 || '').join('')),
  };
}

// One-time per-window conversion of old separate originals. Never fabricate a
// message link or discard a damaged file. State, original bytes and old rows
// change in one guarded D1 transaction; a concurrent edit aborts the migration.
export async function migrateLegacyRikkaAttachments(db,cid){
  await ensureRikkaHubImportSchema(db);
  const old=await all(db,"SELECT a.* FROM rikkahub_import_attachments a JOIN conversations c ON c.id=a.conversation_id WHERE a.conversation_id=? AND c.user_id='owner' AND c.deleted_at IS NULL AND c.source='rikkahub' ORDER BY a.id",[cid]);
  if(!old.length)return;
  const fail=(message,status=409)=>{throw new ChatStoreError('rikka_legacy_attachment_migration',message,status);};
  await ensureChatAttachmentSchema(db);
  const row=await first(db,"SELECT state_json,updated_at FROM conversation_states WHERE conversation_id=?",[cid]);
  if(!row?.state_json)fail('旧附件所属聊天记录缺失，原件未更改。');
  const state=JSON.parse(row.state_json),prepared=[];
  for(const a of old){
    const hits=state.turns.flatMap(t=>[...t.user.variants,...Object.values(t.assistant.variantsByUserVariant).flat()].filter(v=>v.id===a.message_id).map(v=>({t,v})));
    if(hits.length!==1)fail('旧附件无法确认唯一消息归属，原件未更改。');
    const {t,v}=hits[0],chunks=await all(db,'SELECT chunk_index,data_base64 FROM rikkahub_import_attachment_chunks WHERE attachment_id=? ORDER BY chunk_index',[a.id]);
    if(!chunks.length||chunks.some((c,i)=>c.chunk_index!==i))fail('旧附件分块不完整，原件未更改。');
    let bytes;try{bytes=decodeBase64(chunks.map(c=>c.data_base64).join(''));}catch{fail('旧附件编码无效，原件未更改。');}
    const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
    if(!bytes.length||bytes.length!==a.byte_length||bytes.length>MAX_ATTACHMENT_BYTES||a.sha256&&a.sha256.toLowerCase()!==digest)fail('旧附件原件校验失败或超过 8 MiB，原件未更改。');
    if(!a.filename||a.filename.trim()!==a.filename||a.filename.length>180||/[\r\n\t\x00]/.test(a.filename)||!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(a.mime_type))fail('旧附件名称或类型无法原样迁入，原件未更改。');
    if((v.attachments?.length||0)>=12||v.attachments?.some(x=>x.id===a.id))fail('旧附件引用容量或 ID 冲突，原件未更改。');
    const kind=a.mime_type.startsWith('image/')?'image':'file';
    (v.attachments??=[]).push({id:a.id,type:kind,name:a.filename,mime:a.mime_type,size:bytes.length,storage_key:'chat-attachment:'+a.id,created_at:new Date(a.created_at).toISOString()});
    prepared.push({a,t,bytes,kind});
  }
  const encoded=JSON.stringify(state);
  if(new TextEncoder().encode(encoded).length>1500000)fail('旧附件转换后超过聊天容量，原件未更改。');
  const stmt=(sql,...args)=>db.prepare(sql).bind(...args);
  const guard='EXISTS (SELECT 1 FROM conversation_states s JOIN conversations c ON c.id=s.conversation_id WHERE s.conversation_id=? AND s.state_json=? AND c.deleted_at IS NULL)';
  const writes=[stmt("UPDATE conversation_states SET state_json=? WHERE conversation_id=? AND state_json=? AND EXISTS (SELECT 1 FROM conversations WHERE id=? AND deleted_at IS NULL) AND NOT EXISTS (SELECT 1 FROM chat_reply_runs WHERE conversation_id=? AND status='running')",encoded,cid,row.state_json,cid,cid)];
  for(const {a,t,bytes,kind} of prepared){
    writes.push(stmt('INSERT INTO chat_attachments (id,conversation_id,turn_id,kind,name,mime,size,data,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE '+guard,a.id,cid,t.id,kind,a.filename,a.mime_type,bytes.length,new Uint8Array(),a.created_at,a.created_at,cid,encoded));
    for(let offset=0,index=0;offset<bytes.length;offset+=1048576,index++)writes.push(stmt('INSERT INTO chat_attachment_chunks (attachment_id,chunk_index,data) SELECT ?,?,? WHERE '+guard,a.id,index,bytes.slice(offset,offset+1048576),cid,encoded));
    writes.push(await attachmentIntegrityInsert(db,a.id,bytes,{guard,args:[cid,encoded]}));
    writes.push(stmt('DELETE FROM rikkahub_import_attachment_chunks WHERE attachment_id=? AND '+guard,a.id,cid,encoded),stmt('DELETE FROM rikkahub_import_attachments WHERE id=? AND '+guard,a.id,cid,encoded));
  }
  if(writes.length>100||prepared.reduce((n,x)=>n+x.bytes.length,0)>14*1024*1024)fail('旧附件转换超过单窗安全批次，原件未更改。',413);
  const result=await db.batch(writes);
  if(result[0]?.meta?.changes!==1)fail('窗口正在改变或生成，请刷新后重试；旧附件未更改。');
}
