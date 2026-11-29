import { ChatStoreError, ensureChatSchema, normalizeState, getConversation } from './chat-store.js';
import { ensureChatPartitions } from './chat-partitions.js';
import { json, methodNotAllowed, readJson, sameOrigin } from './http.js';
const OWNER='owner',ROOT='/api/chat/projects',ready=new WeakMap();
const stmt=(db,sql,...args)=>db.prepare(sql).bind(...args);
const fail=(type,message,status=400)=>{throw new ChatStoreError(type,message,status);};
function id(v){if(typeof v!=='string'||!/^[A-Za-z0-9_.:-]{1,160}$/.test(v))fail('invalid_project_id','项目或窗口 ID 无效。');return v;}
function name(v){if(typeof v!=='string'||!v.trim()||v.trim().length>80||/[\r\n\t]/.test(v))fail('invalid_project_name','项目名称须为 1–80 个字符，不含换行或制表符。');return v.trim();}
async function init(db){
  await ensureChatSchema(db);
  await stmt(db,'CREATE TABLE IF NOT EXISTS chat_projects (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,name TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)').run();
  await stmt(db,'CREATE TABLE IF NOT EXISTS chat_project_memberships (conversation_id TEXT PRIMARY KEY,project_id TEXT NOT NULL)').run();
  await stmt(db,'CREATE INDEX IF NOT EXISTS idx_chat_project_members ON chat_project_memberships(project_id)').run();
  await stmt(db,"CREATE TABLE IF NOT EXISTS chat_project_settings (project_id TEXT PRIMARY KEY, instructions TEXT NOT NULL DEFAULT '', instruction_mode TEXT NOT NULL DEFAULT 'inherit')").run();
}
export async function ensureChatProjects(db){
  if(!ready.has(db))ready.set(db,init(db));
  try{await ready.get(db);}catch(e){ready.delete(db);throw e;}
}
export async function listChatProjects(db){
  await ensureChatProjects(db);
  const projects=(await stmt(db,'SELECT id,name,created_at,updated_at FROM chat_projects WHERE user_id=? ORDER BY created_at,id',OWNER).all()).results||[];
  const memberships=(await stmt(db,"SELECT m.conversation_id,m.project_id FROM chat_project_memberships m JOIN chat_projects p ON p.id=m.project_id JOIN conversations c ON c.id=m.conversation_id WHERE p.user_id=? AND c.user_id=? AND c.deleted_at IS NULL AND c.room_type='main' AND c.conversation_kind='chat'",OWNER,OWNER).all()).results||[];
  return {projects,memberships};
}
export async function createChatProject(db,value){
  await ensureChatProjects(db);const now=Date.now(),project={id:crypto.randomUUID(),name:name(value),created_at:now,updated_at:now};
  await stmt(db,'INSERT INTO chat_projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',project.id,OWNER,project.name,now,now).run();return project;
}
export async function renameChatProject(db,pid,value){
  await ensureChatProjects(db);const key=id(pid),label=name(value),now=Date.now();
  const r=await stmt(db,'UPDATE chat_projects SET name=?,updated_at=? WHERE id=? AND user_id=?',label,now,key,OWNER).run();
  if(!r.meta?.changes)fail('project_not_found','项目不存在。',404);return {id:key,name:label,updated_at:now};
}
export async function deleteChatProject(db,pid){
  await ensureChatProjects(db);const key=id(pid);
  const r=await db.batch([
    stmt(db,'DELETE FROM chat_project_memberships WHERE project_id=? AND EXISTS (SELECT 1 FROM chat_projects WHERE id=? AND user_id=?)',key,key,OWNER),
    stmt(db,'DELETE FROM chat_project_settings WHERE project_id=? AND EXISTS (SELECT 1 FROM chat_projects WHERE id=? AND user_id=?)',key,key,OWNER),
    stmt(db,'DELETE FROM chat_projects WHERE id=? AND user_id=?',key,OWNER)
  ]);
  if(!r[2].meta?.changes)fail('project_not_found','项目不存在。',404);
  return {id:key,moved_to_main:Number(r[0].meta?.changes||0)};
}
export async function moveChatProject(db,cid,pid){
  await ensureChatProjects(db);await ensureChatPartitions(db);
  const key=id(cid),c=await getConversation(db,key);
  if(c.room_type!=='main')fail('project_room_type','副聊天室不能移入项目。');
  if(pid===null){await stmt(db,'DELETE FROM chat_project_memberships WHERE conversation_id=?',key).run();return {conversation_id:key,project_id:null};}
  const target=id(pid);
  const r=await db.batch([
    stmt(db,"INSERT INTO chat_project_memberships (conversation_id,project_id) SELECT c.id,p.id FROM conversations c JOIN chat_projects p ON p.id=? WHERE c.id=? AND c.user_id=? AND p.user_id=? AND c.deleted_at IS NULL AND c.room_type='main' AND c.conversation_kind='chat' ON CONFLICT(conversation_id) DO UPDATE SET project_id=excluded.project_id",target,key,OWNER,OWNER),
    stmt(db,'DELETE FROM chat_partition_memberships WHERE conversation_id=? AND EXISTS (SELECT 1 FROM chat_project_memberships WHERE conversation_id=? AND project_id=?)',key,key,target)
  ]);
  if(!r[0].meta?.changes)fail('project_move_conflict','窗口或项目不存在，请刷新。',409);
  return {conversation_id:key,project_id:target};
}
export async function createProjectConversation(db,pid){
  await ensureChatProjects(db);const target=id(pid),cid=crypto.randomUUID(),now=Date.now();
  if(!await stmt(db,'SELECT id FROM chat_projects WHERE id=? AND user_id=?',target,OWNER).first())fail('project_not_found','项目不存在。',404);
  await db.batch([
    stmt(db,"INSERT INTO conversations (id,user_id,title,created_at,updated_at,deleted_at,title_manual,title_generated_at,title_model_id,conversation_kind,room_type,source,source_window_id) VALUES (?,?,?,?,?,NULL,0,NULL,NULL,'chat','main','coast',NULL)",cid,OWNER,'新聊天',now,now),
    stmt(db,'INSERT INTO conversation_states (conversation_id,state_json,updated_at) VALUES (?,?,?)',cid,JSON.stringify(normalizeState()),now),
    stmt(db,'INSERT INTO chat_project_memberships (conversation_id,project_id) VALUES (?,(SELECT id FROM chat_projects WHERE id=? AND user_id=?))',cid,target,OWNER)
  ]);return await getConversation(db,cid);
}
function projectSettings(row){return {project_id:row.id,name:row.name,instructions:row.instructions||'',instruction_mode:row.instruction_mode==='project_only'?'project_only':'inherit'};}
export async function readProjectSettings(db,pid){
  await ensureChatProjects(db);
  const row=await stmt(db,'SELECT p.id,p.name,s.instructions,s.instruction_mode FROM chat_projects p LEFT JOIN chat_project_settings s ON s.project_id=p.id WHERE p.id=? AND p.user_id=?',id(pid),OWNER).first();
  if(!row)fail('project_not_found','项目不存在。',404);return projectSettings(row);
}
export async function writeProjectSettings(db,pid,value){
  await ensureChatProjects(db);const key=id(pid),instructions=value.instructions,mode=value.instruction_mode;
  if(typeof instructions!=='string'||instructions.length>12000)fail('invalid_project_instructions','项目自定义最多 12000 字符。',413);
  if(!['inherit','project_only'].includes(mode))fail('invalid_project_instruction_mode','项目自定义模式无效。');
  if(mode==='project_only'&&!instructions.trim())fail('empty_project_instructions','仅项目模式需要非空指令，避免意外关闭全局自定义。');
  const r=await stmt(db,'INSERT INTO chat_project_settings (project_id,instructions,instruction_mode) SELECT id,?,? FROM chat_projects WHERE id=? AND user_id=? ON CONFLICT(project_id) DO UPDATE SET instructions=excluded.instructions,instruction_mode=excluded.instruction_mode',instructions,mode,key,OWNER).run();
  if(!r.meta?.changes)fail('project_not_found','项目不存在。',404);
  return readProjectSettings(db,key);
}
export async function projectContextForConversation(db,cid){
  if(!cid)return null;await ensureChatProjects(db);
  const row=await stmt(db,"SELECT p.id,p.name,s.instructions,s.instruction_mode FROM chat_project_memberships m JOIN chat_projects p ON p.id=m.project_id JOIN conversations c ON c.id=m.conversation_id LEFT JOIN chat_project_settings s ON s.project_id=p.id WHERE c.id=? AND c.user_id=? AND p.user_id=? AND c.deleted_at IS NULL AND c.room_type='main' AND c.conversation_kind='chat'",id(cid),OWNER,OWNER).first();
  return row?projectSettings(row):null;
}
export function isChatProjectPath(path){return path===ROOT||path.startsWith(ROOT+'/');}
async function payload(request,max=16*1024){let v;try{v=await readJson(request,max);}catch{fail('invalid_project_request','项目请求无效或超过大小限制。');}if(!v||typeof v!=='object'||Array.isArray(v))fail('invalid_project_request','项目请求须为对象。');return v;}
export async function routeChatProjects(request,db,path){
  const suffix=path.slice(ROOT.length);
  if(request.method!=='GET'&&!sameOrigin(request))fail('forbidden','Forbidden.',403);
  if(!suffix){
    if(request.method==='GET')return json({ok:true,...await listChatProjects(db)});
    if(request.method==='POST')return json({ok:true,project:await createChatProject(db,(await payload(request)).name)},201);
    return methodNotAllowed('GET, POST');
  }
  if(suffix==='/membership'){
    if(request.method!=='PUT')return methodNotAllowed('PUT');const v=await payload(request);
    return json({ok:true,membership:await moveChatProject(db,v.conversation_id,v.project_id)});
  }
  if(suffix==='/conversation'){
    if(request.method!=='POST')return methodNotAllowed('POST');
    return json({ok:true,conversation:await createProjectConversation(db,(await payload(request)).project_id)},201);
  }
  if(suffix.endsWith('/settings')){
    const key=id(decodeURIComponent(suffix.slice(1,-9)));
    if(request.method==='GET')return json({ok:true,settings:await readProjectSettings(db,key)});
    if(request.method==='PUT')return json({ok:true,settings:await writeProjectSettings(db,key,await payload(request,80*1024))});
    return methodNotAllowed('GET, PUT');
  }
  const key=id(decodeURIComponent(suffix.slice(1)));
  if(request.method==='PATCH')return json({ok:true,project:await renameChatProject(db,key,(await payload(request)).name)});
  if(request.method==='DELETE')return json({ok:true,...await deleteChatProject(db,key)});
  return methodNotAllowed('PATCH, DELETE');
}
