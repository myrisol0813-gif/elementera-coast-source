import { readRikkaHubZip } from './rikkahub-zip.js';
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
const LOCAL_TIME=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/;
const OFFSET=/^(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/;
export function resolveRikkaHubTimes(c,offset=''){
  if(!c||!Array.isArray(c.messages)||!OFFSET.test(offset))return c;
  return {...c,messages:c.messages.map(m=>{
    const when=m?.created_at??m?.createdAt;
    return typeof when==='string'&&LOCAL_TIME.test(when)?{...m,created_at:when+offset}:m;
  })};
}
export function inspectRikkaHubConversation(c){
  const errors=Array.isArray(c?.conversion_errors)?c.conversion_errors.map(String):[];
  if(!c||typeof c!=='object')return ['窗口数据无效'];
  const id=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
  if(!id(c.source_window_id??c.sourceWindowId))errors.push('来源 ID 缺失或无效');
  if(!Array.isArray(c.messages)||!c.messages.length||c.messages.length>1200)return [...errors,'每窗须有 1–1200 条消息'];
  let turns=0,userPending=false;const seen=new Set(),refs=new Set();
  for(const m of c.messages){
    if(!m||!id(m.id)||seen.has(m.id)||!['user','assistant'].includes(m.role)||typeof m.content!=='string'){errors.push('有无效或重复消息');continue;}
    seen.add(m.id);
    if(m.role==='user'){turns++;userPending=true;}else{if(!userPending)turns++;userPending=false;}
    const when=m.created_at??m.createdAt;
    if(typeof when!=='string'||!when.trim())errors.push('有缺失的消息时间');
    else if(LOCAL_TIME.test(when)&&Number.isFinite(Date.parse(when+'Z')))errors.push('部分消息时间缺少时区，请先确认原始时区');
    else if(!(/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(when))||!Number.isFinite(Date.parse(when)))errors.push('有无法解析的消息时间');
    const attachments=m.attachments??[];
    if(!Array.isArray(attachments)||attachments.length>12||attachments.some(a=>!id(a?.id)))errors.push('消息附件引用无效或超过 12');
    else attachments.forEach(a=>refs.add(a.id));
    if(!m.content.trim()&&!attachments.length)errors.push('有空消息');
  }
  if(turns>=400)errors.push('达到 400 轮窗口容量，无法留出续聊空间');
  if(new TextEncoder().encode(JSON.stringify(c.messages.map(m=>({id:m?.id,content:m?.content,created_at:m?.created_at??m?.createdAt,model_id:m?.model_id??m?.modelId})))).length>1500000)errors.push('正文与元数据超过 1500000 UTF-8 字节；完整状态还需服务端校验');
  const originals=c.attachments??[];
  if(!Array.isArray(originals)||originals.length>40)errors.push('附件原件超过 40 或格式无效');
  else {
    if([...refs].some(id=>!originals.some(a=>a?.id===id)))errors.push('有缺失附件原件');
    if(originals.some(a=>{const data=a?.data_base64??a?.dataBase64??'';return typeof data!=='string'||!data.length||Math.floor(data.length*3/4)-(data.endsWith('==')?2:data.endsWith('=')?1:0)>8*1024*1024;}))errors.push('单个附件须非空且不超过 8 MiB');
  }
  if(new TextEncoder().encode(JSON.stringify(c)).length>MAX_WINDOW_BYTES)errors.push('单窗 JSON 超过 14 MiB');
  return [...new Set(errors)];
}
export async function readRikkaHubPackage(file){
  if(!file)throw new Error('没有选择导入文件');
  if(file.size>MAX_FILE_BYTES)throw new Error('导入文件超过 128 MiB');
  const header=new Uint8Array(await file.slice(0,4).arrayBuffer());
  if(header[0]===0x50&&header[1]===0x4b&&header[2]===3&&header[3]===4){
    const windows=await readRikkaHubZip(await file.arrayBuffer());
    if(!windows.length)throw new Error('原始 ZIP 没有可预览的聊天窗口。');
    return windows;
  }
  let parsed;
  try{parsed=JSON.parse(await file.text());}catch{throw new Error('请选择 RikkaHub 原始 ZIP 或兼容 JSON 聊天包。');}
  if(parsed?.kind!==RIKKAHUB_PACKAGE_KIND||!Array.isArray(parsed.conversations))throw new Error('导入包格式不匹配；请选择 RikkaHub 兼容聊天 JSON。');
  if(!parsed.conversations.length||parsed.conversations.length>1000)throw new Error('单批须有 1–1000 个窗口。');
  return parsed.conversations;
}
function el(tag,text,cls){const node=document.createElement(tag);if(text!=null)node.textContent=text;if(cls)node.className=cls;return node;}
export function previewRikkaHubImport(conversations, partitions, existingIds=new Set(),{defaultPartition=null,preferExternal=false,fileName='RikkaHub 备份'}={}){
  return new Promise(resolve=>{
    const dlg=el('dialog',null,'rikka-import-preview rikka-import-fullscreen');
    dlg.setAttribute('aria-label','RikkaHub 导入预览');
    const heading=el('h3','迁入聊天记录');
    const info=el('details',null,'rikka-preview-info');info.append(el('summary','兼容说明与限制'),el('p','仅迁入已提供的正文、身份、时间与附件；不补造思维壤。重复来源跳过，不覆盖历史。单附件 8 MiB、每窗 40 个引用、单窗请求 14 MiB。'));
    const summary=el('div',null,'rikka-preview-summary');summary.append(el('strong',fileName),el('p',conversations.length+' 个窗口 · '+conversations.reduce((n,c)=>n+(c?.messages?.length||0),0)+' 条消息'));
    const target=el('select');target.setAttribute('aria-label','迁入分区');
    const option=(value,label)=>{const n=el('option',label);n.value=value;target.append(n);};
    option('','普通聊天');for(const p of partitions)option(p.id,p.name);option('__new__','＋ 新建分区');target.value=partitions.some(p=>p.id===defaultPartition)?defaultPartition:preferExternal?(partitions[0]?.id||'__new__'):'';
    const name=el('input');name.type='text';name.maxLength=80;name.placeholder='新分区名称（1–80 字符）';name.hidden=true;
    const timezone=el('select');timezone.setAttribute('aria-label','无时区消息的原始时区');
    const tzOption=(value,label)=>{const n=el('option',label);n.value=value;timezone.append(n);};tzOption('','请选择原始记录时区');
    const minutes=-new Date().getTimezoneOffset();const offset=n=>(n<0?'-':'+')+String(Math.floor(Math.abs(n)/60)).padStart(2,'0')+':'+String(Math.abs(n)%60).padStart(2,'0');
    tzOption(offset(minutes),'设备当前时区 UTC'+offset(minutes)+'（请确认历史记录适用）');tzOption('+08:00','UTC+08:00');tzOption('Z','UTC+00:00');
    for(let n=-12*60;n<=14*60;n+=15)if(n!==480&&n!==0&&n!==minutes)tzOption(offset(n),'UTC'+offset(n));
    const needsZone=conversations.some(c=>Array.isArray(c?.messages)&&c.messages.some(m=>LOCAL_TIME.test(m?.created_at??m?.createdAt??'')));
    const zoneLabel=el('label','原始记录时区（仅补全缺少时区的时间，已有时区保持不变）');zoneLabel.hidden=timezone.hidden=!needsZone;
    const rows=el('div',null,'rikka-preview-rows');
    const checks=[];
    for(const c of conversations){
      const errors=inspectRikkaHubConversation(c);
      const duplicate=existingIds.has(c?.source_window_id??c?.sourceWindowId);
      const label=el('div',null,'rikka-preview-row'),checkbox=el('input');checkbox.type='checkbox';checkbox.disabled=Boolean(errors.length||duplicate);checkbox.checked=!checkbox.disabled;
      const details=el('span'),title=el('strong',typeof c?.title==='string'?c.title:'未命名窗口');
      checkbox.setAttribute('aria-label',title.textContent);details.append(title,el('small',`${c?.messages?.length||0} 条消息 · ${c?.attachments?.length||0} 个附件`));
      if(duplicate)details.append(el('small','来源已存在，将跳过。'));
      const warnings=Array.isArray(c?.conversion_warnings)?c.conversion_warnings:[];if(warnings.length){const fold=el('details');fold.append(el('summary','兼容提示（'+warnings.length+'）'));for(const warning of warnings)fold.append(el('small',String(warning)));details.append(fold);}
      const issue=el('small',errors.length?errors.join('；')+'。未选中。':'','rikka-preview-error');issue.hidden=!errors.length;details.append(issue);
      label.append(checkbox,details);rows.append(label);checks.push({c,checkbox,issue,duplicate});
    }
    const count=el('p',null,'rikka-preview-count'),actions=el('div',null,'rikka-preview-actions'),cancel=el('button','取消'),submit=el('button','确认迁入');
    cancel.type=submit.type='button';actions.append(cancel,submit);
    const sync=()=>{const n=checks.filter(x=>x.checkbox.checked&&!x.checkbox.disabled).length;name.hidden=target.value!=='__new__';count.textContent=`已选 ${n} / ${conversations.length} 个窗口。每窗独立原子提交，失败窗口不会写入；批次可能部分成功。`;submit.disabled=!n||(!name.hidden&&(!name.value.trim()||/[\r\n\t]/.test(name.value)));};
    const refreshTimes=()=>{
      for(const item of checks){
        const errors=inspectRikkaHubConversation(resolveRikkaHubTimes(item.c,timezone.value.trim()));
        const disabled=Boolean(errors.length||item.duplicate),wasDisabled=item.checkbox.disabled;
        item.checkbox.disabled=disabled;
        if(disabled)item.checkbox.checked=false;else if(wasDisabled)item.checkbox.checked=true;
        item.issue.hidden=!errors.length;item.issue.textContent=errors.length?errors.join('；')+'。未选中。':'';
      }
      sync();
    };
    const selectAll=el('button','全选');selectAll.type='button';selectAll.addEventListener('click',()=>{const selectable=checks.filter(x=>!x.checkbox.disabled);const all=selectable.every(x=>x.checkbox.checked);for(const item of selectable)item.checkbox.checked=!all;sync();});
    timezone.addEventListener('change',refreshTimes);
    const done=value=>{dlg.close();dlg.remove();resolve(value);};
    target.addEventListener('change',sync);name.addEventListener('input',sync);rows.addEventListener('change',sync);
    cancel.addEventListener('click',()=>done(null));dlg.addEventListener('cancel',e=>{e.preventDefault();done(null);});
    submit.addEventListener('click',()=>done({conversations:checks.filter(x=>x.checkbox.checked&&!x.checkbox.disabled).map(x=>resolveRikkaHubTimes(x.c,timezone.value.trim())),partitionId:target.value==='__new__'?null:target.value||null,newPartitionName:target.value==='__new__'?name.value.trim():null}));
    const content=el('div',null,'rikka-preview-content'),footer=el('div',null,'rikka-preview-footer');content.append(heading,summary,el('label','迁入位置'),target,name,zoneLabel,timezone,el('h4','选择窗口'),selectAll,rows,info);footer.append(count,actions);dlg.append(content,footer);document.body.append(dlg);sync();dlg.showModal();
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
    input.accept = '.zip,.json,application/zip,application/json';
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
