// Archive-only adapter for historical RikkaHub originals. No live history or
// media is rewritten: the V2 copy carries canonical references and originals.
import {ensureRikkaHubImportSchema} from './rikkahub-import-store.js';
import {ensureChatAttachmentSchema,MAX_ATTACHMENT_BYTES} from './chat-attachments.js';
import {assertHistoryCapacity} from './chat-history-capacity.js';
import {digestBytes} from './coast-archive-v2-chunks.js';
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const fail=()=>{throw Object.assign(Error('旧附件归属、元数据或原件不完整；未生成备份，原记录未改动。'),{type:'archive_legacy_attachment_invalid',status:409});};
const check=v=>{if(!v)fail();};
export async function ensureLegacyArchiveSchema(db){
  await ensureRikkaHubImportSchema(db);await ensureChatAttachmentSchema(db);
}
// Read original metadata in the same statement as the persisted history.
export const legacyArchiveColumn=`(SELECT json_group_array(json_object(
  'id',a.id,'message_id',a.message_id,'filename',a.filename,'mime_type',a.mime_type,
  'byte_length',a.byte_length,'sha256',a.sha256,'created_at',a.created_at,
  'collision',EXISTS(SELECT 1 FROM chat_attachments x WHERE x.id=a.id)))
  FROM (SELECT * FROM rikkahub_import_attachments WHERE conversation_id=s.conversation_id ORDER BY id) a) AS legacy_rows`;
export async function readLegacyArchiveSnapshot(db,cid){
  await ensureLegacyArchiveSchema(db);
  const row=await db.prepare(`SELECT s.state_json,${legacyArchiveColumn}
    FROM conversation_states s JOIN conversations c ON c.id=s.conversation_id
    WHERE c.id=? AND c.user_id='owner' AND c.deleted_at IS NULL AND c.conversation_kind='chat' AND c.source='rikkahub'`).bind(cid).first();
  check(row);return row;
}
function plan(raw,encoded,cid){
  const rows=JSON.parse(encoded||'[]');
  check(Array.isArray(rows)&&rows.length<=40);
  if(!rows.length)return {metadata:[],edits:[]};
  const state=JSON.parse(raw),hits=new Map(),existing=new Set();
  check(Array.isArray(state.turns));
  const add=(v,t,path)=>{
    check(v&&id(v.id)&&id(t.id));
    const list=hits.get(v.id)||[];list.push({v,t,path});hits.set(v.id,list);
    check(v.attachments===undefined||Array.isArray(v.attachments));
    for(const a of v.attachments||[])existing.add(a.id);
  };
  state.turns.forEach((t,i)=>{
    t.user.variants.forEach((v,j)=>add(v,t,`$.turns[${i}].user.variants[${j}].attachments`));
    for(const [k,vs] of Object.entries(t.assistant.variantsByUserVariant)){
      check(/^\d+$/.test(k));vs.forEach((v,j)=>add(v,t,`$.turns[${i}].assistant.variantsByUserVariant."${k}"[${j}].attachments`));
    }
  });
  const metadata=[],groups=new Map();
  for(const a of rows){
    const matches=hits.get(a.message_id)||[];
    check(id(a.id)&&!a.collision&&!existing.has(a.id)&&matches.length===1);
    check(typeof a.filename==='string'&&a.filename&&a.filename.trim()===a.filename&&a.filename.length<=180&&!/[\r\n\t\x00]/.test(a.filename));
    check(typeof a.mime_type==='string'&&/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(a.mime_type));
    check(Number.isSafeInteger(a.byte_length)&&a.byte_length>0&&a.byte_length<=MAX_ATTACHMENT_BYTES);
    check(!a.sha256||typeof a.sha256==='string'&&/^[a-f0-9]{64}$/i.test(a.sha256));
    check(Number.isSafeInteger(a.created_at)&&a.created_at>=0&&a.created_at<=8640000000000000);
    const {v,t,path}=matches[0],kind=a.mime_type.startsWith('image/')?'image':'file';
    const group=groups.get(path)||{present:Array.isArray(v.attachments),count:v.attachments?.length||0,refs:[]};
    check(group.count+group.refs.length<12);
    group.refs.push({id:a.id,type:kind,name:a.filename,mime:a.mime_type,size:a.byte_length,storage_key:'chat-attachment:'+a.id,created_at:new Date(a.created_at).toISOString()});
    groups.set(path,group);existing.add(a.id);
    metadata.push({id:a.id,conversation_id:cid,turn_id:t.id,kind,name:a.filename,mime:a.mime_type,size:a.byte_length,created_at:a.created_at,updated_at:a.created_at,sha256:a.sha256||null});
  }
  const edits=[];
  for(const [path,g] of groups){
    if(g.present)for(const ref of g.refs)edits.push(path+'[#]',JSON.stringify(ref));
    else edits.push(path,JSON.stringify(g.refs));
  }
  return {metadata,edits};
}
export async function projectLegacyArchiveHistory(db,row,cid){
  const {edits}=plan(row.state_json,row.legacy_rows,cid);
  if(!edits.length)return row.state_json;
  // SQLite JSON editing preserves unrelated numeric tokens; never stringify
  // the parsed entire history (historical receipt precision matters).
  const result=await db.prepare('SELECT json_insert(?, '+Array.from({length:edits.length/2},()=> '?, json(?)').join(',')+') AS raw').bind(row.state_json,...edits).first();
  check(typeof result?.raw==='string');
  return assertHistoryCapacity(result.raw);
}
export async function legacyArchiveMetadata(db,cid,attachmentId){
  const row=await readLegacyArchiveSnapshot(db,cid);
  const record=plan(row.state_json,row.legacy_rows,cid).metadata.find(x=>x.id===attachmentId);
  check(record);return record;
}
function decode(text){
  if(typeof Uint8Array.fromBase64==='function')return Uint8Array.fromBase64(text);
  const binary=atob(text),out=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i++)out[i]=binary.charCodeAt(i);
  return out;
}
export async function readLegacyArchiveOriginal(db,cid,attachmentId){
  const {sha256,...metadata}=await legacyArchiveMetadata(db,cid,attachmentId);
  const {results:chunks=[]}=await db.prepare(`SELECT k.chunk_index,k.data_base64 FROM rikkahub_import_attachment_chunks k
    JOIN rikkahub_import_attachments a ON a.id=k.attachment_id
    WHERE a.id=? AND a.conversation_id=? ORDER BY k.chunk_index`).bind(attachmentId,cid).all();
  check(chunks.length&&chunks.every((c,i)=>c.chunk_index===i&&typeof c.data_base64==='string'&&c.data_base64.length>0));
  const encodedLength=chunks.reduce((n,c)=>n+c.data_base64.length,0);
  check(encodedLength===4*Math.ceil(metadata.size/3));
  let bytes;try{bytes=decode(chunks.map(c=>c.data_base64).join(''));}catch{fail();}
  check(bytes.length===metadata.size&&(!sha256||await digestBytes(bytes)===sha256.toLowerCase()));
  return {metadata,bytes};
}
