// Commands only travel on the originating response stream. Workers may
// receive the return POST in a different isolate. D1 holds a one-use,
// short-lived ciphertext, never the command, raw key or library.
const enc=new TextEncoder();
const validId=s=>typeof s==='string'&&/^[\w.:-]{1,160}$/.test(s);
const fields={
 read:{action:['status','search','playlists','reviews'],track_id:160,playlist_id:160,query:100},
 control:{action:['play','previous','next','pause','resume','seek'],track_id:160,playlist_id:160,position_ms:0},
 review:{track_id:160,body:4000},
};
const titles={read:'查询本机播放和曲库',control:'控制本机播放',review:'追加曲评'};
const help={read:'查询当前设备状态、搜索歌曲、列歌单或按 ID 查歌单和曲评。限量返回，不读取音频。',control:'在发起本轮对话的设备播放一首歌或一张歌单、上下首、暂停、继续或毫秒定位。play 指定一个实际 ID，seek 传 position_ms。以设备回读为准。',review:'按真实曲目 ID 追加一条曲评。记录当前模型和日期，保留已有曲评。若明确要收藏或取消该模型自己的收藏，可在曲评末尾单独一行写 #收藏 或 #取消收藏。'};
function checked(kind,raw){
 const schema=fields[kind],args={};
 for(const [k,v] of Object.entries(raw)){
  if(v==null)continue;
  const spec=schema[k];
  if(!Object.hasOwn(schema,k)||(Array.isArray(spec)?!spec.includes(v):spec===0?!Number.isSafeInteger(v)||v<0:typeof v!=='string'||v.length>spec||k.endsWith('_id')&&!validId(v)))throw Error('唱片工具参数无效');
  args[k]=v;
 }
 if(kind==='review'?!args.body?.trim()||!args.track_id:!args.action||
   args.action==='reviews'&&!args.track_id||args.action==='play'&&!!args.track_id===!!args.playlist_id||
   args.action==='seek'&&args.position_ms==null)throw Error('缺少操作、曲目或位置');
 return args;
}
export function recordDefinitions(modelTool){
 return Object.entries(fields).map(([kind,schema])=>({
  tool_key:'records.'+kind,display_name:titles[kind],description:help[kind],model_group:'side',model_exposed:true,
  auth_scopes:[kind==='read'?'read:coast':'write:soil'],summary_policy:'content_redacted',
  turn_gate:c=>c.permission==='owner'&&['main_chat','radio'].includes(c.surface)&&!c.autonomous_activity&&typeof c.recordsDevice==='function',
  model_tool:modelTool('records_'+kind,help[kind],{required:kind==='review'?['track_id','body']:['action'],
    properties:Object.fromEntries(Object.entries(schema).map(([k,v])=>[k,Array.isArray(v)?{type:'string',enum:v}:v?{type:'string',maxLength:v}:{type:'integer',minimum:0}]))}),
  handler:async(db,input,c)=>c.recordsDevice(kind,checked(kind,input),c.model_label)
 }));
}
async function ticket(secret){
 const bytes=await crypto.subtle.digest('SHA-256',enc.encode(secret));
 const key=await crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return {key,id:Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('')};
}
const init=db=>db.prepare('CREATE TABLE IF NOT EXISTS chat_device_receipts (id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,turn_id TEXT NOT NULL,expires INTEGER NOT NULL,answer TEXT)').run();
export async function acceptRecordReceipt(db,{ticket:secret,conversation_id:cid,source_turn_id:tid,result}){
 if(!validId(secret)||secret.length!==36||!validId(cid)||!validId(tid)||typeof result?.ok!=='boolean')return false;
 const raw=JSON.stringify(result);
 if(raw.length>10000)return false;
 const {id,key}=await ticket(secret),iv=crypto.getRandomValues(new Uint8Array(12));
 const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,enc.encode(raw));
 const answer=btoa(String.fromCharCode(...iv,...new Uint8Array(encrypted)));
 await init(db);
 const saved=await db.prepare('UPDATE chat_device_receipts SET answer=? WHERE id=? AND conversation_id=? AND turn_id=? AND expires>? AND answer IS NULL').bind(answer,id,cid,tid,Date.now()).run();
 return saved.meta.changes===1;
}
export function recordChannel(db,value,signal,send,owns){
 const cid=value.conversation_id,tid=value.source_turn_id;
 if(value.records_device!==1||!validId(cid)||!validId(tid))return null;
 return async(kind,input,model)=>{
  if(signal.aborted||!await owns())throw Error('本轮已结束，设备指令未发出');
  const secret=crypto.randomUUID(),{id,key}=await ticket(secret);
  await init(db);
  const expires=Date.now()+12000;
  await db.batch([
   db.prepare('DELETE FROM chat_device_receipts WHERE expires<=?').bind(Date.now()),
   db.prepare('INSERT INTO chat_device_receipts (id,conversation_id,turn_id,expires) VALUES (?,?,?,?)').bind(id,cid,tid,expires)
  ]);
  try{
   if(signal.aborted||!await owns())throw Error('原回复已失效，指令未发出');
   send('record_command',{conversation_id:cid,source_turn_id:tid,ticket:secret,kind,input,model});
   for(let i=0;Date.now()<expires&&!signal.aborted;i++){
    await new Promise(resolve=>setTimeout(resolve,Math.min(600,100+i*80)));
    const row=await db.prepare('SELECT answer FROM chat_device_receipts WHERE id=? AND expires>?').bind(id,Date.now()).first();
    if(!row||signal.aborted)break;
    if(!row.answer)continue;
    const bytes=Uint8Array.from(atob(row.answer),c=>c.charCodeAt(0));
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12)},key,bytes.slice(12));
    const result=JSON.parse(new TextDecoder().decode(plain));
    if(!await owns()||signal.aborted)break;
    if(!result.ok)throw Object.assign(Error('设备未确认完成 · '+String(result.reason||'执行失败').slice(0,120)),{type:'records_device_failed'});
    return result;
   }
   throw Object.assign(Error('未收到本轮设备回执，执行结果未知，请先查询状态'),{type:'records_unconfirmed'});
  }finally{await db.prepare('DELETE FROM chat_device_receipts WHERE id=?').bind(id).run();}
 };
}
