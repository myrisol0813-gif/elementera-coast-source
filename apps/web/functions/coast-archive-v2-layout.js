import {ensureChatPartitions,listChatPartitions} from './chat-partitions.js';
import {ensureChatProjects,listChatProjects,readProjectSettings} from './chat-projects.js';
import {validateArchiveManifest} from './coast-archive-v2-manifest.js';
import {stageVerifiedObject} from './coast-archive-v2-chunks.js';
import {readStagedArchiveChunks} from './coast-archive-v2-stage.js';
export const LAYOUT_ID='owner';
const owner='owner',id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v),stamp=v=>Number.isSafeInteger(v)&&v>=0;
const check=(ok,msg,status=400)=>{if(!ok)throw Object.assign(Error(msg),{status});};
const exact=(v,ks)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const name=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=80&&!/[\r\n\t]/.test(v);
const stmt=(db,s,...args)=>db.prepare(s).bind(...args);
export async function ensureImportTombstones(db){await stmt(db,'CREATE TABLE IF NOT EXISTS chat_import_tombstones (source_window_id TEXT PRIMARY KEY)').run();}
export async function hasImportTombstone(db,source){await ensureImportTombstones(db);return !!await stmt(db,'SELECT source_window_id FROM chat_import_tombstones WHERE source_window_id=?',source).first();}
export async function readChatLayout(db){
  await ensureChatPartitions(db);await ensureChatProjects(db);await ensureImportTombstones(db);
  const [part,proj]=await Promise.all([listChatPartitions(db),listChatProjects(db)]);
  const projects=await Promise.all(proj.projects.map(async p=>{const s=await readProjectSettings(db,p.id);return {...p,instructions:s.instructions,instruction_mode:s.instruction_mode};}));
  const rows=(await stmt(db,"SELECT source_window_id FROM chat_import_tombstones UNION SELECT source_window_id FROM conversations WHERE user_id=? AND source='rikkahub' AND deleted_at IS NOT NULL AND source_window_id IS NOT NULL ORDER BY source_window_id",owner).all()).results||[];
  const layout={id:LAYOUT_ID,partitions:part.partitions,partition_memberships:part.memberships,projects,project_memberships:proj.memberships,rikkahub_tombstones:rows.map(x=>x.source_window_id)};
  validateChatLayout(layout);return layout;
}
export function validateChatLayout(v){
  check(exact(v,['id','partitions','partition_memberships','projects','project_memberships','rikkahub_tombstones'])&&v.id===LAYOUT_ID,'invalid chat layout envelope');
  for(const k of ['partitions','partition_memberships','projects','project_memberships','rikkahub_tombstones'])check(Array.isArray(v[k]),'invalid chat layout list');
  check(new TextEncoder().encode(JSON.stringify(v)).length<=1700000,'chat layout exceeds 1700000 UTF-8 bytes',413);
  const p=new Set(),q=new Set(),c=new Set();
  for(const r of v.partitions){check(exact(r,['id','name','created_at'])&&id(r.id)&&name(r.name)&&stamp(r.created_at)&&!p.has(r.id),'invalid partition record');p.add(r.id);}
  for(const r of v.projects){check(exact(r,['id','name','created_at','updated_at','instructions','instruction_mode'])&&id(r.id)&&name(r.name)&&stamp(r.created_at)&&stamp(r.updated_at)&&typeof r.instructions==='string'&&r.instructions.length<=12000&&['inherit','project_only'].includes(r.instruction_mode)&&(r.instruction_mode!=='project_only'||r.instructions.trim())&&!q.has(r.id),'invalid project record');q.add(r.id);}
  for(const [rows,key,ids] of [[v.partition_memberships,'partition_id',p],[v.project_memberships,'project_id',q]])for(const r of rows){check(exact(r,['conversation_id',key])&&id(r.conversation_id)&&ids.has(r[key])&&!c.has(r.conversation_id),'invalid or conflicting chat membership');c.add(r.conversation_id);}
  check(v.rikkahub_tombstones.every(id)&&new Set(v.rikkahub_tombstones).size===v.rikkahub_tombstones.length,'invalid import tombstones');
}
const same=(a,b,keys)=>keys.every(k=>a[k]===b[k]);
export async function prepareChatLayout(db,value){
  validateChatLayout(value);const prior=await readChatLayout(db);
  const writes=[];let existing=0,ready=0;
  for(const [rows,old,keys,insert] of [
    [value.partitions,prior.partitions,['id','name','created_at'],r=>[stmt(db,'INSERT INTO chat_partitions (id,user_id,name,created_at) VALUES (?,?,?,?)',r.id,owner,r.name,r.created_at)]],
    [value.projects,prior.projects,['id','name','created_at','updated_at','instructions','instruction_mode'],r=>[stmt(db,'INSERT INTO chat_projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',r.id,owner,r.name,r.created_at,r.updated_at),stmt(db,'INSERT INTO chat_project_settings (project_id,instructions,instruction_mode) VALUES (?,?,?)',r.id,r.instructions,r.instruction_mode)]]
  ]){
    for(const r of rows){const found=old.find(x=>x.id===r.id);check(!found||same(found,r,keys),'target layout exists with different content; never overwrite',409);if(found)existing++;else{writes.push(...insert(r));ready++;}}
  }
  for(const [rows,key,other,old,table] of [[value.partition_memberships,'partition_id',prior.project_memberships,prior.partition_memberships,'chat_partition_memberships'],[value.project_memberships,'project_id',prior.partition_memberships,prior.project_memberships,'chat_project_memberships']]){
    for(const r of rows){
      const live=await stmt(db,"SELECT id FROM conversations WHERE id=? AND user_id=? AND room_type='main' AND conversation_kind='chat' AND deleted_at IS NULL",r.conversation_id,owner).first();
      check(live,'restore associated chat windows first',409);
      const found=old.find(x=>x.conversation_id===r.conversation_id);
      check(!other.some(x=>x.conversation_id===r.conversation_id)&&(!found||found[key]===r[key]),'target window membership conflicts; never overwrite',409);
      if(found)existing++;else{writes.push(stmt(db,'INSERT INTO '+table+' (conversation_id,'+key+') VALUES (?,?)',r.conversation_id,r[key]));ready++;}
    }
  }
  for(const source of value.rikkahub_tombstones){
    check(!await stmt(db,"SELECT id FROM conversations WHERE user_id=? AND source='rikkahub' AND source_window_id=? AND deleted_at IS NULL",owner,source).first(),'deleted import source conflicts with a live target window',409);
    if(prior.rikkahub_tombstones.includes(source))existing++;else{writes.push(stmt(db,'INSERT INTO chat_import_tombstones (source_window_id) VALUES (?)',source));ready++;}
  }
  check(writes.length<=100,'layout restore exceeds 100 atomic database statements',413);
  return {writes,ready,existing};
}
export async function restoreChatLayout(db,sessionId,manifest,recordId,confirm){
  await validateArchiveManifest(manifest);
  const r=manifest.records.find(x=>x.module==='chat_layout'&&x.id===recordId);
  check(recordId===LAYOUT_ID&&r&&r.dependencies.length===0&&r.media_objects.length===0,'invalid layout record');
  const d=manifest.objects.find(x=>x.object_sha256===r.record_object);check(d&&d.size<=1800000,'layout record too large',413);
  const bytes=new Uint8Array(d.size);let at=0;
  await stageVerifiedObject(d,readStagedArchiveChunks(db,sessionId,d.object_sha256),async b=>{bytes.set(b,at);at+=b.length;},{maxBytes:1800000});
  const raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  check(exact(raw,['kind','data'])&&raw.kind==='chat_layout','invalid layout record envelope');
  const plan=await prepareChatLayout(db,raw.data);
  if(confirm===true&&plan.writes.length)await db.batch(plan.writes);
  return {scope:'record_only',module:'chat_layout',record_id:recordId,ready:plan.ready,existing:plan.existing,can_commit:true,committed:confirm===true};
}
