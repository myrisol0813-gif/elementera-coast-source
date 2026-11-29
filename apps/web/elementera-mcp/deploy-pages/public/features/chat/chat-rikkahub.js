import { API, requestJson } from '../../core/api.js';

export const RIKKAHUB_PACKAGE_KIND = 'coast-rikkahub-chat-import-v1';

export async function fetchRikkaHubAttachments(conversationId) {
  const data = await requestJson(`${API.rikkahubAttachments}?conversation_id=${encodeURIComponent(conversationId)}`);
  const byMessage = new Map();
  for (const attachment of Array.isArray(data.attachments) ? data.attachments : []) {
    const messageId = String(attachment?.message_id || '').trim();
    if (!messageId) continue;
    const list = byMessage.get(messageId) || [];
    list.push(attachment);
    byMessage.set(messageId, list);
  }
  return byMessage;
}

const IMPORT_URL = '/api/chat/partitions';
const MAX_FILE_BYTES=128*1024*1024;
const MAX_WINDOW_BYTES=14*1024*1024;
export function inspectRikkaHubConversation(c){
  const errors=[];
  if(!c||typeof c!=='object')return ['窗口数据无效'];
  const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
  if(!id(c.source_window_id??c.sourceWindowId))errors.push('来源 ID 缺失或无效');
  if(!Array.isArray(c.messages)||!c.messages.length||c.messages.length>1200)return [...errors,'每窗须有 1–1200 条消息'];
  let turns=0,userPending=false;const seen=new Set(),refs=new Set();
  for(const m of c.messages){
    if(!m||!id(m.id)||seen.has(m.id)||!['user','assistant'].includes(m.role)||typeof m.content!=='string'){errors.push('有无效或重复消息');continue;}
    seen.add(m.id);
    if(m.role==='user'){turns++;userPending=true;}else{if(!userPending)turns++;userPending=false;}
    if(m.content.length>12000)errors.push('有正文超过 12000 字符');
    const when=m.created_at??m.createdAt;
    if(typeof when!=='string'||!(/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(when))||!Number.isFinite(Date.parse(when)))errors.push('有无效或缺失时区的消息时间');
    const attachments=m.attachments??[];
    if(!Array.isArray(attachments)||attachments.length>12||attachments.some(a=>!id(a?.id)))errors.push('消息附件引用无效或超过 12');
    else attachments.forEach(a=>refs.add(a.id));
    if(!m.content.trim()&&!attachments.length)errors.push('有空消息');
  }
  if(turns>=400)errors.push('达到 400 轮窗口容量，无法留出续聊空间');
  const originals=c.attachments??[];
  if(!Array.isArray(originals)||originals.length>40)errors.push('附件原件超过 40 或格式无效');
  else if([...refs].some(id=>!originals.some(a=>a?.id===id)))errors.push('有缺失附件原件');
  if(new TextEncoder().encode(JSON.stringify(c)).length>MAX_WINDOW_BYTES)errors.push('单窗 JSON 超过 14 MiB');
  return [...new Set(errors)];
}
export async function readRikkaHubPackage(file){
  if(!file)throw new Error('没有选择导入文件');
  if(file.size>MAX_FILE_BYTES)throw new Error('导入文件超过 128 MiB');
  let parsed;
  try{parsed=JSON.parse(await file.text());}catch{throw new Error('目前此入口需要可读取的 RikkaHub 兼容 JSON 聊天包。');}
  if(parsed?.kind!==RIKKAHUB_PACKAGE_KIND||!Array.isArray(parsed.conversations))throw new Error('导入包格式不匹配；请选择 RikkaHub 兼容聊天 JSON。');
  if(!parsed.conversations.length||parsed.conversations.length>1000)throw new Error('单批须有 1–1000 个窗口。');
  return parsed.conversations;
}
function el(tag,text,cls){const node=document.createElement(tag);if(text!=null)node.textContent=text;if(cls)node.className=cls;return node;}
export function previewRikkaHubImport(conversations, partitions, existingIds=new Set()){
  return new Promise(resolve=>{
    const dlg=el('dialog',null,'rikka-import-preview');
    dlg.setAttribute('aria-label','RikkaHub 导入预览');
    const heading=el('h3','迁入聊天记录');
    const info=el('p','选择窗口及归属。只导入兼容包内已提供的正文、身份、时间与附件；不补造思维壤或其他缺失资料。重复来源默认跳过，不覆盖历史。');
    const target=el('select');target.setAttribute('aria-label','迁入分区');
    const option=(value,label)=>{const n=el('option',label);n.value=value;target.append(n);};
    option('','主分区');for(const p of partitions)option(p.id,p.name);option('__new__','＋ 新建分区');
    const name=el('input');name.type='text';name.maxLength=80;name.placeholder='新分区名称（1–80 字符）';name.hidden=true;
    const rows=el('div',null,'rikka-preview-rows');
    const checks=[];
    for(const c of conversations){
      const errors=inspectRikkaHubConversation(c);
      const duplicate=existingIds.has(c?.source_window_id??c?.sourceWindowId);
      const label=el('label',null,'rikka-preview-row'),checkbox=el('input');checkbox.type='checkbox';checkbox.disabled=Boolean(errors.length||duplicate);checkbox.checked=!checkbox.disabled;
      const details=el('span'),title=el('strong',typeof c?.title==='string'?c.title:'未命名窗口');
      details.append(title,el('small',`${c?.messages?.length||0} 条消息 · ${c?.attachments?.length||0} 个附件`));
      if(duplicate)details.append(el('small','来源已存在，将跳过。'));
      if(errors.length)details.append(el('small',errors.join('；')+'。未选中。','rikka-preview-error'));
      label.append(checkbox,details);rows.append(label);checks.push({c,checkbox});
    }
    const count=el('p',null,'rikka-preview-count'),actions=el('div',null,'rikka-preview-actions'),cancel=el('button','取消'),submit=el('button','确认迁入');
    cancel.type=submit.type='button';actions.append(cancel,submit);
    const sync=()=>{const n=checks.filter(x=>x.checkbox.checked&&!x.checkbox.disabled).length;name.hidden=target.value!=='__new__';count.textContent=`已选 ${n} / ${conversations.length} 个窗口。每窗独立原子提交，失败窗口不会写入；批次可能部分成功。`;submit.disabled=!n||(!name.hidden&&(!name.value.trim()||/[\r\n\t]/.test(name.value)));};
    const done=value=>{dlg.close();dlg.remove();resolve(value);};
    target.addEventListener('change',sync);name.addEventListener('input',sync);rows.addEventListener('change',sync);
    cancel.addEventListener('click',()=>done(null));dlg.addEventListener('cancel',e=>{e.preventDefault();done(null);});
    submit.addEventListener('click',()=>done({conversations:checks.filter(x=>x.checkbox.checked&&!x.checkbox.disabled).map(x=>x.c),partitionId:target.value==='__new__'?null:target.value||null,newPartitionName:target.value==='__new__'?name.value.trim():null}));
    dlg.append(heading,info,el('label','迁入位置'),target,name,rows,count,actions);document.body.append(dlg);sync();dlg.showModal();
  });
}
export async function importRikkaHubPackage(selection, onProgress=()=>{}){
  const summary={conversations:0,messages:0,attachments:0,skipped:[],failed:[]};
  let partitionId=selection.partitionId??null;
  if(selection.newPartitionName){
    const created=await requestJson(IMPORT_URL,{method:'POST',body:JSON.stringify({name:selection.newPartitionName})});
    partitionId=created.partition?.id;if(!partitionId)throw new Error('新分区创建未确认，未开始导入。');
  }
  summary.partitionId=partitionId;
  for(const [index,c] of selection.conversations.entries()){
    const title=typeof c.title==='string'?c.title:'未命名窗口';
    onProgress(index+1,selection.conversations.length);
    try{
      const data=await requestJson(API.rikkahubImport,{method:'POST',body:JSON.stringify({...c,partition_id:partitionId})});
      const result=data.import||{};
      if(result.status==='skipped'){summary.skipped.push({title,reason:result.reason==='source_deleted'?'来源曾删除':'来源已存在'});continue;}
      if(result.status!=='imported'||!result.conversation_id)throw new Error('服务器未确认写入，请刷新核实。');
      summary.conversations++;summary.messages+=Number(result.message_count||0);summary.attachments+=Number(result.attachment_count||0);
    }catch(e){summary.failed.push({title,reason:e.message||'请求失败'});}
  }
  return summary;
}
export function showRikkaHubImportResult(summary){
  const dlg=el('dialog',null,'rikka-import-preview');dlg.setAttribute('aria-label','迁入结果');
  dlg.append(el('h3','迁入结果'),el('p',`成功 ${summary.conversations} 个窗口 · ${summary.messages} 条消息 · ${summary.attachments} 个附件；跳过 ${summary.skipped.length}，失败 ${summary.failed.length}。`));
  const rows=el('div',null,'rikka-preview-rows');for(const [label,items] of [['跳过',summary.skipped],['失败',summary.failed]])for(const item of items)rows.append(el('p',`${label} · ${item.title}：${item.reason}`));dlg.append(rows);
  const close=el('button','关闭');close.type='button';close.addEventListener('click',()=>dlg.close());dlg.addEventListener('close',()=>dlg.remove(),{once:true});dlg.append(close);document.body.append(dlg);dlg.showModal();
}

export function pickRikkaHubPackage() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.hidden = true;
    input.addEventListener('cancel', () => { input.remove(); resolve(null); }, { once: true });
    input.addEventListener('change', () => {
      const file = input.files?.[0] || null;
      input.remove();
      resolve(file);
    }, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}
