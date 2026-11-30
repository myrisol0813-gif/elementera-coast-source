// Immutable original bytes for published segmented windows. Original IDs
// belong to the archived history, not the live attachment namespace.
import {digestBytes,stageVerifiedObject} from './coast-archive-v2-chunks.js';
import {readStagedArchiveChunks} from './coast-archive-v2-stage.js';
const enc=new TextEncoder();
const check=(ok,message,status=409)=>{if(!ok)throw Object.assign(Error(message),{status});};
const bytes=v=>v instanceof ArrayBuffer?new Uint8Array(v):ArrayBuffer.isView(v)?new Uint8Array(v.buffer,v.byteOffset,v.byteLength):Uint8Array.from(v||[]);
export async function archivedAttachmentRecordId(cid,id){
  return 'archive-att-'+await digestBytes(enc.encode(JSON.stringify([cid,id])));
}
export async function hasArchivedAttachmentSchema(db){
  return !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coast_history_archive_attachments'").first();
}
export async function isArchivedWindow(db,cid){
  if(!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coast_history_archive_publications'").first())return false;
  return !!await db.prepare("SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=?").bind(cid).first();
}
export async function ensureArchivedAttachmentSchema(db){
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_history_archive_attachments (conversation_id TEXT NOT NULL,original_id TEXT NOT NULL,record_id TEXT NOT NULL UNIQUE,metadata_json TEXT NOT NULL,descriptor_json TEXT NOT NULL,PRIMARY KEY(conversation_id,original_id),FOREIGN KEY(conversation_id) REFERENCES conversations(id))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS coast_history_archive_attachment_chunks (conversation_id TEXT NOT NULL,original_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(conversation_id,original_id,chunk_index),FOREIGN KEY(conversation_id,original_id) REFERENCES coast_history_archive_attachments(conversation_id,original_id))").run();
  for(const table of ['coast_history_archive_attachments','coast_history_archive_attachment_chunks']){
    for(const event of ['UPDATE','DELETE'])await db.prepare("CREATE TRIGGER IF NOT EXISTS "+table+"_immutable_"+event.toLowerCase()+" BEFORE "+event+" ON "+table+" BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
    // Inserts are allowed only between publication admission and authority
    // selection, in the same atomic batch as the new window.
    await db.prepare("CREATE TRIGGER IF NOT EXISTS "+table+"_insert_gate BEFORE INSERT ON "+table+" WHEN NOT EXISTS(SELECT 1 FROM coast_history_archive_publications WHERE conversation_id=NEW.conversation_id) OR EXISTS(SELECT 1 FROM coast_history_freeze_rehearsal WHERE conversation_id=NEW.conversation_id) BEGIN SELECT RAISE(ABORT,'archive_window_read_only'); END").run();
  }
}
// All chunks are verified before preparing any permanent insert. Recheck
// the exact staged bytes' presence through the same atomic publication batch.
export async function prepareArchivedAttachment(db,sessionId,cid,metadata,descriptor){
  const recordId=await archivedAttachmentRecordId(cid,metadata.id);
  const remapped={...metadata,conversation_id:cid};
  const data=[];
  await stageVerifiedObject(descriptor,readStagedArchiveChunks(db,sessionId,descriptor.object_sha256),async chunk=>{data.push(chunk.slice());},{maxBytes:8*1024*1024});
  return [
    db.prepare("INSERT INTO coast_history_archive_attachments(conversation_id,original_id,record_id,metadata_json,descriptor_json) VALUES (?,?,?,?,?)").bind(cid,metadata.id,recordId,JSON.stringify(remapped),JSON.stringify(descriptor)),
    ...data.map((chunk,i)=>db.prepare("INSERT INTO coast_history_archive_attachment_chunks(conversation_id,original_id,chunk_index,data) VALUES (?,?,?,?)").bind(cid,metadata.id,i,chunk))
  ];
}
export async function readArchivedAttachment(db,cid,id){
  if(!await isArchivedWindow(db,cid))return null;
  check(await hasArchivedAttachmentSchema(db),'archive attachment not found',404);
  const row=await db.prepare("SELECT a.metadata_json,a.descriptor_json,a.record_id FROM coast_history_archive_attachments a JOIN conversations c ON c.id=a.conversation_id JOIN coast_history_archive_publications p ON p.conversation_id=c.id WHERE a.conversation_id=? AND a.original_id=? AND c.user_id='owner' AND c.deleted_at IS NULL").bind(cid,id).first();
  check(row,'archive attachment not found',404);
  const metadata=JSON.parse(row.metadata_json),descriptor=JSON.parse(row.descriptor_json);
  check(metadata.conversation_id===cid&&metadata.id===id&&metadata.size===descriptor.size&&row.record_id===await archivedAttachmentRecordId(cid,id),'archive attachment metadata mismatch');
  const chunks=[];
  async function* source(){
    const n=await db.prepare("SELECT COUNT(*) AS n FROM coast_history_archive_attachment_chunks WHERE conversation_id=? AND original_id=?").bind(cid,id).first();
    check(n.n===descriptor.chunks.length,'archive attachment chunks incomplete');
    for(let i=0;i<descriptor.chunks.length;i++){
      const part=await db.prepare("SELECT data FROM coast_history_archive_attachment_chunks WHERE conversation_id=? AND original_id=? AND chunk_index=?").bind(cid,id,i).first();
      check(part,'archive attachment chunk missing');yield bytes(part.data);
    }
  }
  await stageVerifiedObject(descriptor,source(),async b=>{chunks.push(b);},{maxBytes:8*1024*1024});
  return {metadata,descriptor,chunks};
}
