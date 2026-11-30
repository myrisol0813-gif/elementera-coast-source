// Immutable original bytes for published segmented windows. Archived IDs
// belong to history; globally addressable record IDs belong to publication.
import {digestBytes,stageVerifiedObject} from './coast-archive-v2-chunks.js';
import {readStagedArchiveChunks} from './coast-archive-v2-stage.js';
const enc=new TextEncoder();
const check=(ok,message,status=409)=>{if(!ok)throw Object.assign(Error(message),{status});};
const bytes=v=>v instanceof ArrayBuffer?new Uint8Array(v):ArrayBuffer.isView(v)?new Uint8Array(v.buffer,v.byteOffset,v.byteLength):Uint8Array.from(v||[]);
const stores=Object.freeze({
  attachment:{table:'coast_history_archive_attachments',chunks:'coast_history_archive_attachment_chunks',prefix:'archive-att-',size:'size',limit:8*1024*1024},
  voice:{table:'coast_history_archive_voices',chunks:'coast_history_archive_voice_chunks',prefix:'archive-voice-',size:'audio_bytes',limit:4*1024*1024}
});
async function recordId(spec,cid,id){return spec.prefix+await digestBytes(enc.encode(JSON.stringify([cid,id])));}
export const archivedAttachmentRecordId=(cid,id)=>recordId(stores.attachment,cid,id);
export const archivedVoiceRecordId=(cid,id)=>recordId(stores.voice,cid,id);
async function hasSchema(db,spec){return !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").bind(spec.table).first();}
export const hasArchivedAttachmentSchema=db=>hasSchema(db,stores.attachment);
export const hasArchivedVoiceSchema=db=>hasSchema(db,stores.voice);
export async function isArchivedWindow(db,cid){
  if(!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coast_history_archive_publications'").first())return false;
  return !!await db.prepare("SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=?").bind(cid).first();
}
async function ensureSchema(db,spec){
  const {table,chunks}=spec;
  await db.prepare("CREATE TABLE IF NOT EXISTS "+table+" (conversation_id TEXT NOT NULL,original_id TEXT NOT NULL,record_id TEXT NOT NULL UNIQUE,metadata_json TEXT NOT NULL,descriptor_json TEXT NOT NULL,PRIMARY KEY(conversation_id,original_id),FOREIGN KEY(conversation_id) REFERENCES conversations(id))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS "+chunks+" (conversation_id TEXT NOT NULL,original_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(conversation_id,original_id,chunk_index),FOREIGN KEY(conversation_id,original_id) REFERENCES "+table+"(conversation_id,original_id))").run();
  for(const name of [table,chunks]){
    for(const event of ['UPDATE','DELETE'])await db.prepare("CREATE TRIGGER IF NOT EXISTS "+name+"_immutable_"+event.toLowerCase()+" BEFORE "+event+" ON "+name+" BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
    await db.prepare("CREATE TRIGGER IF NOT EXISTS "+name+"_insert_gate BEFORE INSERT ON "+name+" WHEN NOT EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=NEW.conversation_id) OR EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=NEW.conversation_id) BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
  }
}
export const ensureArchivedAttachmentSchema=db=>ensureSchema(db,stores.attachment);
export const ensureArchivedVoiceSchema=db=>ensureSchema(db,stores.voice);
// Prepare inserts from verified immutable bytes, never from another live window.
async function prepare(db,spec,sessionId,cid,metadata,descriptor){
  const rid=await recordId(spec,cid,metadata.id),remapped={...metadata,conversation_id:cid};
  const data=[];
  await stageVerifiedObject(descriptor,readStagedArchiveChunks(db,sessionId,descriptor.object_sha256),async chunk=>{data.push(chunk.slice());},{maxBytes:spec.limit});
  return [
    db.prepare("INSERT INTO "+spec.table+"(conversation_id,original_id,record_id,metadata_json,descriptor_json) VALUES (?,?,?,?,?)").bind(cid,metadata.id,rid,JSON.stringify(remapped),JSON.stringify(descriptor)),
    ...data.map((chunk,i)=>db.prepare("INSERT INTO "+spec.chunks+"(conversation_id,original_id,chunk_index,data) VALUES (?,?,?,?)").bind(cid,metadata.id,i,chunk))
  ];
}
export const prepareArchivedAttachment=(db,...args)=>prepare(db,stores.attachment,...args);
export const prepareArchivedVoice=(db,...args)=>prepare(db,stores.voice,...args);
async function read(db,spec,row){
  const metadata=JSON.parse(row.metadata_json),descriptor=JSON.parse(row.descriptor_json),cid=row.conversation_id,id=row.original_id;
  check(metadata.conversation_id===cid&&metadata.id===id&&metadata[spec.size]===descriptor.size&&row.record_id===await recordId(spec,cid,id),'archive original metadata mismatch');
  const chunks=[];
  async function* source(){
    const n=await db.prepare("SELECT COUNT(*) AS n FROM "+spec.chunks+" WHERE conversation_id=? AND original_id=?").bind(cid,id).first();
    check(n.n===descriptor.chunks.length,'archive original chunks incomplete');
    for(let i=0;i<descriptor.chunks.length;i++){
      const part=await db.prepare("SELECT data FROM "+spec.chunks+" WHERE conversation_id=? AND original_id=? AND chunk_index=?").bind(cid,id,i).first();
      check(part,'archive original chunk missing');yield bytes(part.data);
    }
  }
  await stageVerifiedObject(descriptor,source(),async b=>{chunks.push(b);},{maxBytes:spec.limit});
  return {metadata,descriptor,chunks};
}
const owned=spec=>"SELECT a.* FROM "+spec.table+" a JOIN conversations c ON c.id=a.conversation_id JOIN coast_history_archive_publications p ON p.conversation_id=c.id WHERE c.user_id='owner' AND c.deleted_at IS NULL";
export async function readArchivedAttachment(db,cid,id){
  if(!await isArchivedWindow(db,cid))return null;
  check(await hasArchivedAttachmentSchema(db),'archive attachment not found',404);
  const row=await db.prepare(owned(stores.attachment)+" AND a.conversation_id=? AND a.original_id=?").bind(cid,id).first();
  check(row,'archive attachment not found',404);
  return read(db,stores.attachment,row);
}
export async function readArchivedVoice(db,rid){
  if(typeof rid!=='string'||!/^archive-voice-[a-f0-9]{64}$/.test(rid)||!await hasArchivedVoiceSchema(db))return null;
  const row=await db.prepare(owned(stores.voice)+" AND a.record_id=?").bind(rid).first();
  if(!row)return null;
  check(!await db.prepare("SELECT 1 FROM coast_voice_clips WHERE id=?").bind(rid).first(),'archive voice identity collision');
  return read(db,stores.voice,row);
}
export async function listArchivedVoiceMetadata(db,cid){
  if(!await hasArchivedVoiceSchema(db))return [];
  const rows=(await db.prepare(owned(stores.voice)+" AND a.conversation_id=? ORDER BY json_extract(a.metadata_json,'$.created_at'),a.record_id").bind(cid).all()).results||[];
  return rows.map(row=>({...JSON.parse(row.metadata_json),id:row.record_id,original_id:row.original_id}));
}
export async function archivedOriginalDirectory(db,cid,kind){
  const spec=stores[kind];check(spec,'invalid archive original kind');
  if(!await hasSchema(db,spec))return [];
  return (await db.prepare("SELECT record_id FROM "+spec.table+" WHERE conversation_id=? ORDER BY record_id").bind(cid).all()).results.map(r=>r.record_id);
}
