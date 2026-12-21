import { API, requestJson } from '../core/api.js';
import { q, qa, sanitizeId, escapeHtml, escapeAttribute } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { confirmDanger } from '../core/danger.js';
import { activeMessages, createState, flatMessagesToState, normalizeState } from './chat-state.js';
import { createChatActions } from './chat/chat-actions.js';
import { createChatAttachments } from './chat/chat-attachments.js';
import { createChatVoice } from './chat/chat-voice.js';
import { createChatTreasures } from './chat/chat-treasures.js';
import { createChatWindowSettings } from './chat/chat-window-settings.js';
import { createChatConversations } from './chat/chat-conversations.js';
import { createHistoryRecovery } from './chat/history-recovery.js';
import { createChatGeneration } from './chat/chat-generation.js';
import {
  DEFAULT_MODEL,
  cleanProfile,
  emptyProfile,
  mergeMigrationProfile,
  shortModelName,
} from './chat/chat-profile.js';
import { createChatRender, generationDetail, conversationRow } from './chat/chat-render.js';
import { importRikkaHubPackage, pickRikkaHubPackage, readRikkaHubPackage, previewRikkaHubImport, showRikkaHubImportResult } from './chat/chat-rikkahub.js';
import { createCoastSseParser } from './chat/chat-stream.js';

export { createCoastSseParser, shortModelName };

const ROOM_TYPE_LABELS = Object.freeze({ main: '主聊天', radio: '共通聊天室', lighthouse: 'MCP 对话区' });
const HANDLER_NAMES = Object.freeze({
  click: 'handleAction',
  submit: 'handleSubmit',
  input: 'handleInput',
  change: 'handleChange',
});

export function createChat({ storage, toast, dogtalk, router }) {
  const layoutKey='coast.sidebar.partition-layout.v1';
  let layout={};
  try { layout=JSON.parse(localStorage.getItem(layoutKey)||'{}')||{}; } catch { /* display preferences only */ }
  const savedOrder=Array.isArray(layout.order)?layout.order.filter(x=>typeof x==='string'):[];
  const savedFolds=Array.isArray(layout.folds)?layout.folds.filter(x=>Array.isArray(x)&&typeof x[0]==='string'&&typeof x[1]==='boolean'):[];
  const runtime = {
    conversations: [],
    histories: new Map(),
    treasureIndicators: new Map(),
    searchPreview: new Map(),
    rikkahubAttachments: new Map(),
    rikkahubExpanded: false,
    projectCatalog: null,
    projectError: false,
    projectExpanded: new Map(),
    projectPendingDelete: null,
    partitionCatalog: null,
    partitionError: false,
    partitionExpanded: new Map(savedFolds),
    partitionOrder: savedOrder,
    partitionPendingDelete: null,
    partitionMenuId: null,
    externalExpanded: layout.externalExpanded===true,
    projectMenuId: null,
    currentId: '',
    composerReady: false,
    openMenuId: '',
    deletedIds: new Set(),
    saveChains: new Map(),
    historyConflicts: new Map(),
    recallHistory: new Map(),
    profileChain: Promise.resolve(),
    profile: emptyProfile(),
    generation: null,
    memory: null,
    desk: null,
    letters: null,
    profileListeners: new Set(),
    runSettings: () => storage.read().runControl,
  };

  const ui = {};
  const recoveryStorage=()=>globalThis.localStorage||globalThis.window?.localStorage;
  runtime.historyRecovery=createHistoryRecovery({
    get length(){return recoveryStorage().length;},
    key:i=>recoveryStorage().key(i),
    getItem:k=>recoveryStorage().getItem(k),
    setItem:(k,v)=>recoveryStorage().setItem(k,v),
    removeItem:k=>recoveryStorage().removeItem(k),
  });
  // Device-only composer text, isolated by the real conversation ID.
  const drafts = new Map();
  const draftKey = (id) => 'coast.composer.draft.v1.' + encodeURIComponent(id);
  runtime.composerDrafts = {
    read(id) {
      if (!id) return '';
      if (drafts.has(id)) return drafts.get(id).text;
      try { return localStorage.getItem(draftKey(id)) || ''; }
      catch { toast('本机输入草稿无法读取。'); return ''; }
    },
    write(id, text) {
      if (!id) return null;
      const revision = { text };
      drafts.set(id, revision);
      try {
        if (text) localStorage.setItem(draftKey(id), text);
        else localStorage.removeItem(draftKey(id));
      } catch { toast('输入草稿未能保存，请暂勿刷新或关闭页面。'); }
      return revision;
    },
    accepted(id, revision) {
      if (!revision || drafts.get(id) !== revision) return;
      this.write(id, '');
      if (runtime.currentId === id && ui.input?.value === revision.text) ui.input.value = '';
    },
    remove(id) { this.write(id, ''); drafts.delete(id); },
  };

  function bindUi() {
    ui.root = q('#chatWindow');
    ui.list = q('#chatConversationList');
    ui.projects = q('#chatProjectList');
    ui.messages = q('#messages');
    ui.scroller = q('#messageScroller');
    ui.form = q('#composer');
    ui.input = q('#promptInput');
    ui.primary = q('#composerActionButton');
    ui.mic = q('#micButton');
    ui.attachmentButton = q('#attachmentButton');
    ui.attachmentMenu = q('#attachmentMenu');
    ui.attachmentTray = q('#composerAttachmentTray');
    ui.attachmentImageInput = q('#attachmentImageInput');
    ui.attachmentFileInput = q('#attachmentFileInput');
    ui.status = q('#chatStatus');
    ui.modelName = q('#modelName');
    ui.dogtalk = q('#mainDogtalkComposer');
  }

  function setStatus(message = '', kind = 'error') {
    if (!ui.status) return;
    const conflict=runtime.historyConflicts.get(runtime.currentId);
    const capacity=runtime.histories.get(runtime.currentId)?.history_capacity;
    const warning=capacity?.warning?`在线窗口已使用 ${capacity.used_bytes.toLocaleString()} / ${capacity.limit_bytes.toLocaleString()} 字节，剩余 ${capacity.remaining_bytes.toLocaleString()} 字节，请准备新窗口；可利用剩余容量告别。`:'';
    message=message||warning;
    ui.status.textContent=conflict?(runtime.composerReady?'有未确认保存的记录。可以继续聊天，也可下载记录或恢复未发送文字。':(message||'聊天记录尚未载入，请刷新。')):message;
    ui.status.dataset.kind=conflict?'error':kind;
    ui.status.hidden=!message&&!conflict;
    if(conflict){
      if(conflict.capacityMessage)ui.status.append(' '+conflict.capacityMessage);
      for(const [action,label] of [['recovery-export','下载聊天备份'],['recovery-resume','返回已保存的聊天']]){
        const button=document.createElement('button');
        button.type='button';button.dataset.action='chat:'+action;button.textContent=label;
        ui.status.append(' ',button);
      }
    }
  }

  function notifyProfile() {
    refreshModelLabel();
    runtime.profileListeners.forEach((listener) => listener(runtime.profile));
  }

  function refreshModelLabel() {
    const model = runtime.profile.current_chat_model || DEFAULT_MODEL;
    if (ui.modelName) {
      ui.modelName.textContent = `${model} ›`;
      ui.modelName.title = model;
    }
  }

  function closeMenu() {
    runtime.openMenuId = '';
    [...qa('[data-conversation-menu]', ui.list),...(q('#chatProjectList')?qa('[data-conversation-menu]',q('#chatProjectList')):[])].forEach((menu) => { menu.hidden = true; });
    [...qa('[data-action="chat:menu"]', ui.list),...(q('#chatProjectList')?qa('[data-action="chat:menu"]',q('#chatProjectList')):[])].forEach((button) => button.setAttribute('aria-expanded', 'false'));
  }

  function toggleMenu(conversationId) {
    const id = sanitizeId(conversationId, 'conversation');
    const row = [...qa('[data-conversation-id]', ui.list),...(q('#chatProjectList')?qa('[data-conversation-id]',q('#chatProjectList')):[])].find((item) => item.dataset.conversationId === id);
    if (!row) return;
    const menu = q('[data-conversation-menu]', row);
    const button = q('[data-action="chat:menu"]', row);
    const open = runtime.openMenuId !== id || menu.hidden;
    closeMenu();
    if (!open) return;
    runtime.openMenuId = id;
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => menu.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }));
  }

  function currentHistory() {
    return runtime.histories.get(runtime.currentId) || createState();
  }

  function setHistory(conversationId, value) {
    const state = normalizeState(value);
    runtime.histories.set(conversationId, state);
    runtime.searchPreview.delete(conversationId);
    return state;
  }

  function setComposerReady(ready, placeholder = '') {
    runtime.composerReady = ready === true;
    if (ui.form) {
      ui.form.setAttribute('aria-busy', runtime.composerReady ? 'false' : 'true');
      ui.form.dataset.ready = runtime.composerReady ? 'true' : 'false';
    }
    if (ui.input) {
      ui.input.disabled = !runtime.composerReady;
      ui.input.placeholder = runtime.composerReady ? '询问任何问题' : (placeholder || '正在连接…');
    }
    composerState();
  }

  function composerState() {
    if (!ui.input || !ui.primary) return;
    ui.input.style.height = '22px';
    ui.input.style.height = `${Math.min(Math.max(ui.input.scrollHeight, 22), 112)}px`;
    ui.input.style.overflowY = ui.input.scrollHeight > 112 ? 'auto' : 'hidden';
    const generating = runtime.generation?.conversationId === runtime.currentId;
    const background = Boolean(runtime.generation && !generating);
    const finalizing = Boolean(background || runtime.finalizing || (runtime.pendingComposerSend && !generating));
    const hasText = Boolean(ui.input.value.trim());
    const hasAttachments = Boolean(
      Array.isArray(runtime.pendingAttachments)
      && runtime.pendingAttachments.length
      && (!runtime.pendingAttachmentConversationId || runtime.pendingAttachmentConversationId === runtime.currentId),
    );
    const uploading = runtime.attachmentUploading === true;
    const canSend = hasText || hasAttachments;
    const name = generating ? 'stop' : canSend ? 'send' : 'call';
    ui.primary.innerHTML = icon(name);
    ui.primary.disabled = finalizing || (!generating && (!runtime.composerReady || uploading));
    ui.primary.setAttribute('aria-label', background ? '另一个窗口正在生成；可以先写草稿' : !runtime.composerReady && !generating
      ? '聊天正在载入'
      : uploading ? '附件正在上传'
        : generating ? '停止生成' : canSend ? '发送' : '通话');
    if (ui.mic) {
      ui.mic.hidden = generating || finalizing || canSend || uploading;
      ui.mic.disabled = !runtime.composerReady || finalizing || uploading;
    }
    if (ui.attachmentButton) ui.attachmentButton.disabled = !runtime.composerReady || generating || finalizing || uploading;
  }

  const chatAttachments = createChatAttachments({ runtime, ui, toast, composerState });

  const { renderConversationList, renderMessages, patchAssistantStreamingText } = createChatRender({
    runtime,
    ui,
    closeMenu,
    roomTypeLabels: ROOM_TYPE_LABELS,
  });

  const voice = createChatVoice({ runtime, toast, renderMessages });
  const treasures = createChatTreasures({ runtime, currentHistory, toast, renderMessages });

  async function persistProfile(profile) {
    const data = await requestJson(API.profile, {
      method: 'PUT',
      body: JSON.stringify({ profile }),
    });
    runtime.profile = cleanProfile(data.profile || profile);
    notifyProfile();
    renderMessages();
    return runtime.profile;
  }

  function updateProfile(patch) {
    runtime.profileChain = runtime.profileChain.catch(() => undefined).then(() => {
      const next = cleanProfile({
        ...runtime.profile,
        ...patch,
        model_box: patch.model_box || runtime.profile.model_box,
      });
      return persistProfile(next);
    }).catch((error) => {
      setStatus(`个人设置写入失败：${error.message}`, 'error');
      throw error;
    });
    return runtime.profileChain;
  }

  const {
    fetchConversations,
    migrateLocalConversations,
    createConversation,
    loadConversation,
    saveHistory,
    openRoomType,
    newConversation,
    renameConversation,
    deleteConversation,
  } = createChatConversations({
    runtime,
    storage,
    dogtalk,
    toast,
    ui,
    roomTypeLabels: ROOM_TYPE_LABELS,
    setComposerReady,
    setStatus,
    setHistory,
    renderConversationList,
    renderMessages,
    closeMenu,
    voice,
    refreshTreasureIndex: treasures.refreshIndex,
  });

  async function recoverHistory(action){
    const id=runtime.currentId;
    if(!runtime.historyConflicts.has(id))return;
    if(runtime.saveChains.has(id)||runtime.generation||runtime.finalizing||runtime.pendingComposerSend)return toast('请等待当前保存结束。');
    if(action==='recovery-export'){
      let entries=[];let readFailed=false;
      try{entries=runtime.historyRecovery.list(id).map(v=>v.entry);}catch{readFailed=true;}
      const current=runtime.historyConflicts.get(id)?.snapshot||runtime.histories.get(id);
      const blob=new Blob([JSON.stringify({format:'coast-pending-history-v1',conversation_id:id,recovery_read_failed:readFailed,entries,current},null,2)],{type:'application/json'});
      const url=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=url;link.download='coast-pending-history-'+id+'.json';link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
      toast('已开始下载聊天备份，请检查文件是否下载成功。');
      return;
    }
    if(action==='recovery-resume'){
      let entries;
      try{entries=runtime.historyRecovery.list(id);}catch{return toast('暂存记录无法读取，没有删除任何记录。');}
      if(!await confirmDanger({title:'返回已保存的聊天？',message:'重新读取已保存的聊天，并将未发送文字放回输入框，保留已有草稿。不会自动发送。旧暂存附件仍可下载；未保存的助手回复可先选择下载。',confirmText:'返回已保存的聊天',cancelText:'暂不返回'}))return;
      if(runtime.currentId!==id||runtime.saveChains.has(id)||runtime.generation||runtime.finalizing||runtime.pendingComposerSend)return;
      try{
        const fresh=await requestJson(API.history+'?conversation_id='+encodeURIComponent(id));
        if(runtime.currentId!==id||runtime.saveChains.has(id)||runtime.generation||runtime.finalizing||runtime.pendingComposerSend)return;
        const saved=normalizeState(fresh.history),ids=new Set(saved.turns.flatMap(t=>t.user.variants.map(v=>v.id)));
        const snapshots=[...entries.map(v=>v.entry.history),runtime.historyConflicts.get(id)?.snapshot].filter(Boolean);
        const unsent=[...new Map(snapshots.flatMap(h=>h.turns.flatMap(t=>t.user.variants)).filter(v=>!ids.has(v.id)&&!v.hidden&&!v.rest_home_intent).map(v=>[v.id,v])).values()];
        const draft=runtime.composerDrafts.read(id),texts=[...new Set(unsent.map(v=>v.content).filter(Boolean))];
        const combined=[draft,...texts.filter(v=>v!==draft)].filter(Boolean).join('\n\n');
        if(combined!==draft){
          localStorage.setItem(draftKey(id),combined);
          if(localStorage.getItem(draftKey(id))!==combined)throw Error('draft_write_failed');
          runtime.composerDrafts.write(id,combined);
        }
        if(!unsent.some(v=>v.attachments?.length)){
          runtime.historyRecovery.discard(id,entries);
          if(!runtime.historyRecovery.list(id).length)runtime.historyConflicts.delete(id);
        }
        setHistory(id,saved);
        await loadConversation(id);
      }catch{toast('未能完成恢复操作，请检查聊天备份是否已下载。');}
    }
  }

  const windowSettings = createChatWindowSettings({
    runtime,
    currentHistory,
    setHistory,
    saveHistory,
    renderConversationList,
    renderMessages,
    toast,
  });

  async function editProjectSettings(id) {
    const url='/api/chat/projects/'+encodeURIComponent(id)+'/settings';
    const {settings}=await requestJson(url);
    if(!settings||settings.project_id!==id)throw Error('未读取到项目设置。');
    const d=document.createElement('dialog');d.className='rikka-import-preview';d.setAttribute('aria-label','项目自定义');
    const el=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;};
    const heading=el('h3','项目设置 · '+settings.name);
    const note=el('p','仅影响此项目所属窗口之后的生成，不改写全局自定义、画像或已发生的对话。');
    const label=el('label','自定义指令模式'),mode=el('select');
    mode.setAttribute('aria-label','自定义指令模式');
    for(const [v,t] of [['inherit','继承全局，再追加项目指令'],['project_only','仅使用项目指令']]){const o=el('option',t);o.value=v;mode.append(o);}
    mode.value=settings.instruction_mode;
    const text=el('textarea');text.value=settings.instructions||'';text.rows=12;text.maxLength=12000;text.setAttribute('aria-label','项目自定义指令');text.placeholder='这个项目里的模型应当知道什么？';
    const count=el('p'),error=el('p');error.setAttribute('role','alert');
    const row=el('div');row.className='rikka-preview-actions';const cancel=el('button','取消'),save=el('button','保存');cancel.type=save.type='button';row.append(cancel,save);
    let busy=false,changed=false;
    const sync=()=>{count.textContent=text.value.length+' / 12000 字符；完整正文参与上下文预算。';save.disabled=busy||text.value.length>12000||(mode.value==='project_only'&&!text.value.trim());cancel.disabled=busy;mode.disabled=text.disabled=busy;};
    const finish=()=>{if(!busy){d.close();d.remove();}};
    text.addEventListener('input',()=>{changed=true;sync();});mode.addEventListener('change',()=>{changed=true;sync();});
    let discardAsked=false;
    const discard=()=>{if(busy)return;if(!changed||discardAsked){finish();return;}discardAsked=true;error.textContent='项目设置尚未保存。再次选择放弃即可关闭。';cancel.textContent='放弃修改';};
    cancel.addEventListener('click',discard);d.addEventListener('cancel',e=>{e.preventDefault();discard();});
    const resetDiscard=()=>{discardAsked=false;cancel.textContent='取消';error.textContent='';};text.addEventListener('input',resetDiscard);mode.addEventListener('change',resetDiscard);
    save.addEventListener('click',async()=>{if(busy)return;busy=true;sync();error.textContent='';try{const data=await requestJson(url,{method:'PUT',body:JSON.stringify({instructions:text.value,instruction_mode:mode.value})});if(data.settings?.project_id!==id)throw Error('未确认保存。');busy=false;finish();toast('项目自定义已保存，下次生成时生效。');}catch(e){busy=false;sync();error.textContent=e.message||'保存失败，请重试。';}});
    d.append(heading,note,label,mode,text,count,error,row);document.body.append(d);sync();d.showModal();
  }

  const projectRouteOpen=()=>['chat-projects','chat-project-detail'].includes(router?.current()?.name);
  const refreshProjectRoute=async()=>{if(projectRouteOpen())await router.refresh();};
  function projectButton(action,id,label,glyph){return `<button class="organization-icon" type="button" data-action="chat:${action}" ${id?`data-id="${escapeAttribute(id)}"`:''} aria-label="${escapeAttribute(label)}" title="${escapeAttribute(label)}">${icon(glyph)}</button>`;}
  router?.register('chat-projects',()=>({title:'项目',className:'chat-project-page',headerAction:runtime.projectError?'':projectButton('project-create',null,'新建项目','plus'),body:runtime.projectError?'<p class="sidebar-empty">项目同步失败，请刷新。</p>':`<div class="project-directory">${(runtime.projectCatalog?.projects||[]).map(p=>{const id=escapeAttribute(p.id);return `<section class="project-directory-row"><div class="chat-partition-head"><button class="project-directory-title" type="button" data-action="chat:project-detail" data-id="${id}">${icon('folder')}<span>${escapeHtml(p.name)}</span></button>${projectButton('project-menu',p.id,'项目操作','more')}</div>${runtime.projectMenuId===p.id?`<div class="organization-menu"><button type="button" data-action="chat:project-rename" data-id="${id}">改名</button><button class="danger" type="button" data-action="chat:project-delete" data-id="${id}">移除</button></div>`:''}</section>`;}).join('')||'<p class="sidebar-empty">还没有项目，点击右上角加号新建。</p>'}</div>`}));
  router?.register('chat-project-detail',({id})=>{const p=runtime.projectCatalog?.projects.find(x=>x.id===id);if(!p)return {title:'项目',body:'<p class="sidebar-empty">项目不存在或暂不可用。</p>'};const members=new Set(runtime.projectCatalog.memberships.filter(m=>m.project_id===id).map(m=>m.conversation_id));return {title:p.name,className:'chat-project-page',headerAction:`<div class="project-header-actions">${projectButton('project-new-chat',p.id,'新建聊天','new-chat')}${projectButton('project-settings',p.id,'项目设置','settings')}</div>`,body:`<div id="chatProjectList">${runtime.conversations.filter(c=>members.has(c.id)).map(c=>conversationRow(c,runtime,ROOM_TYPE_LABELS)).join('')}</div>`};});
  async function organizationName(label, initial=''){return new Promise(resolve=>{const d=document.createElement('dialog');d.className='rikka-import-preview';d.setAttribute('aria-label',label);const title=document.createElement('h3');title.textContent=label;const input=document.createElement('input');input.type='text';input.maxLength=80;input.placeholder='名称（1–80 字符）';input.value=initial;const actions=document.createElement('div');actions.className='rikka-preview-actions';const cancel=document.createElement('button'),save=document.createElement('button');cancel.textContent='取消';save.textContent='保存';actions.append(cancel,save);const done=value=>{d.close();d.remove();resolve(value);};const sync=()=>{save.disabled=!input.value.trim()||/[\r\n\t]/.test(input.value);};cancel.addEventListener('click',()=>done(null));save.addEventListener('click',()=>done(input.value.trim()));d.addEventListener('cancel',e=>{e.preventDefault();done(null);});input.addEventListener('input',sync);d.append(title,input,actions);document.body.append(d);sync();d.showModal();input.focus();});}
  async function projectAction(action,target) {
    const id=target.dataset.id,base='/api/chat/projects',catalog=runtime.projectCatalog;
    if(action==='project-open'){if(router)await router.open('chat-projects');return;}
    if(action==='project-detail'){if(router)await router.open('chat-project-detail',{id});return;}
    if(action==='project-menu'){runtime.projectMenuId=runtime.projectMenuId===id?null:id;await refreshProjectRoute();return;}
    if(!catalog||runtime.projectError)return toast('项目服务暂不可用，请刷新。');
    try {
      if(action==='project-settings'){await editProjectSettings(id);return;}
      if(action==='project-create'||action==='project-rename'){
        const current=catalog.projects.find(p=>p.id===id);
        const name=await organizationName(action==='project-create'?'新建项目':'项目改名',current?.name||'');
        if(name==null)return;
        if(!name.trim()||name.trim().length>80)return toast('项目名称须为 1–80 字符。');
        const create=action==='project-create';
        const data=await requestJson(create?base:base+'/'+encodeURIComponent(id),{method:create?'POST':'PATCH',body:JSON.stringify({name:name.trim()})});
        if(data.project?.id)runtime.projectExpanded.set(data.project.id,true);
      }else if(action==='project-delete'){
        await requestJson(base+'/'+encodeURIComponent(id),{method:'DELETE'});
        runtime.projectExpanded.delete(id);runtime.projectPendingDelete=null;
      }else if(action==='project-move'){
        if(runtime.generation?.conversationId===id||runtime.pendingComposerSend===id||runtime.finalizingConversationId===id)return toast('请先结束这个窗口的生成任务。');
        const destination=target.value||null;
        await requestJson(base+'/membership',{method:'PUT',body:JSON.stringify({conversation_id:id,project_id:destination})});
        if(destination)runtime.projectExpanded.set(destination,true);
      }else if(action==='project-new-chat'){
        const data=await requestJson(base+'/conversation',{method:'POST',body:JSON.stringify({project_id:id})});
        if(!data.conversation?.id)throw Error('未确认新窗口。');
        runtime.projectExpanded.set(id,true);
        await fetchConversations();if(projectRouteOpen())await router.close();document.body.classList.remove('sidebar-open');const scrim=q('#scrim');if(scrim)scrim.hidden=true;await loadConversation(data.conversation.id);return;
      }else return;
      runtime.projectMenuId=null;await fetchConversations();renderConversationList();await refreshProjectRoute();
      if(runtime.projectError)toast('项目操作已提交，但刷新失败。');
    }catch(error){renderConversationList();await refreshProjectRoute();toast('项目操作失败：'+error.message);}
  }

  function savePartitionLayout(){
    try { localStorage.setItem(layoutKey,JSON.stringify({order:runtime.partitionOrder,folds:[...runtime.partitionExpanded],externalExpanded:runtime.externalExpanded})); } catch { /* display preference only */ }
  }
  function orderedPartitions(partitions){
    const ranks=new Map(runtime.partitionOrder.map((id,i)=>[id,i]));
    return [...partitions].sort((a,b)=>(ranks.get(a.id)??Number.MAX_SAFE_INTEGER)-(ranks.get(b.id)??Number.MAX_SAFE_INTEGER));
  }
  async function partitionAction(action, target) {
    const id = target.dataset.id;
    const base = '/api/chat/partitions';
    const catalog = runtime.partitionCatalog;
    if (!catalog) return;
    if(action==='partition-manager'){runtime.externalExpanded=!runtime.externalExpanded;savePartitionLayout();renderConversationList();return;}
    if(action==='partition-menu'){runtime.partitionMenuId=runtime.partitionMenuId===id?null:id;renderConversationList();return;}
    if(action==='partition-order'){
      const order=orderedPartitions(catalog.partitions).map(p=>p.id),from=order.indexOf(id),to=from+Number(target.dataset.direction);
      if(from>=0&&to>=0&&to<order.length&&Math.abs(to-from)===1){[order[from],order[to]]=[order[to],order[from]];runtime.partitionOrder=order;savePartitionLayout();}
      renderConversationList();return;
    }
    if(action==='partition-import'){runtime.partitionMenuId=null;renderConversationList();return importRikkaHub({defaultPartition:id||null,preferExternal:true});}
    if (action === 'partition-toggle') {
      runtime.partitionExpanded.set(id, target.getAttribute('aria-expanded') !== 'true');savePartitionLayout();
      renderConversationList(); return;
    }
    if (runtime.partitionError) return toast('分区同步失败，请刷新后重试。');
    try {
      if (action === 'partition-create' || action === 'partition-rename') {
        const current = catalog.partitions.find(p => p.id === id);
        const name = await organizationName(action==='partition-create'?'新建分区':'分区改名',current?.name || '');
        if (name == null) return;
        if (!name.trim() || name.trim().length > 80) return toast('分区名称须为 1–80 字符。');
        const create = action === 'partition-create';
        const data = await requestJson(create ? base : `${base}/${encodeURIComponent(id)}`, { method: create ? 'POST' : 'PATCH', body: JSON.stringify({ name: name.trim() }) });
        if (data.partition?.id) runtime.partitionExpanded.set(data.partition.id, true);
      } else if (action === 'partition-delete') {
        await requestJson(`${base}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        runtime.partitionExpanded.delete(id);runtime.partitionOrder=runtime.partitionOrder.filter(x=>x!==id);
        runtime.partitionPendingDelete = null;
      } else if (action === 'partition-move') {
        const destination = target.value || null;
        await requestJson(base + '/membership', { method: 'PUT', body: JSON.stringify({ conversation_id: id, partition_id: destination }) });
        if (destination) runtime.partitionExpanded.set(destination, true);
      } else return;
      runtime.partitionMenuId=null;savePartitionLayout();await fetchConversations();
      renderConversationList();
      if (runtime.partitionError) toast('操作已提交，但分区刷新失败，请重新刷新。');
    } catch (error) {
      renderConversationList(); toast(`分区操作失败：${error.message}`);
    }
  }

  function toggleRikkaHub() {
    runtime.rikkahubExpanded = !runtime.rikkahubExpanded;
    renderConversationList();
  }

  async function importRikkaHub({defaultPartition=null,preferExternal=false}={}) {
    if(runtime.generation||runtime.finalizing||runtime.rikkaImportBusy)return toast('当前有未结束的生成或迁入任务。');
    runtime.rikkaImportBusy=true;
    try{
      const file=await pickRikkaHubPackage();if(!file)return;
      const conversations=await readRikkaHubPackage(file);
      await fetchConversations();
      if(runtime.partitionError||!runtime.partitionCatalog)throw new Error('分区服务暂不可用，请刷新后重试。');
      const existing=new Set(runtime.conversations.filter(c=>c.source==='rikkahub').map(c=>c.source_window_id));
      const selection=await previewRikkaHubImport(conversations,runtime.partitionCatalog.partitions,existing,{defaultPartition,preferExternal,fileName:file.name});
      if(!selection)return;
      if(runtime.generation||runtime.finalizing)throw new Error('请先结束当前回复。');
      const summary=await importRikkaHubPackage(selection,(i,n)=>setStatus(`正在迁入第 ${i}/${n} 个窗口…`,'loading'));
      if(summary.partitionId){runtime.partitionExpanded.set(summary.partitionId,true);savePartitionLayout();}
      try{await fetchConversations();renderConversationList();setStatus('');}catch{setStatus('导入结果已返回，但窗口列表刷新失败，请手动刷新。','error');}
      showRikkaHubImportResult(summary);
    }catch(error){setStatus(`RikkaHub 导入失败：${error.message}`,'error');toast(`RikkaHub 导入失败：${error.message}`);}
    finally{runtime.rikkaImportBusy=false;}
  }

  async function refreshFromCoast() {
    if (runtime.generation) {
      toast('当前回复还在生成，完成后再刷新前端。');
      return false;
    }
    setStatus('正在刷新前端状态…', 'loading');
    try {
      const profileData = await requestJson(API.profile);
      runtime.profile = cleanProfile(profileData.profile || {});
      notifyProfile();
      await fetchConversations();
      renderConversationList();

      let target = runtime.conversations.find((item) => item.id === runtime.currentId)
        || runtime.conversations.find((item) => item.id === storage.getCurrentConversation())
        || runtime.conversations.find((item) => item.source !== 'rikkahub')
        || runtime.conversations[0]
        || null;
      if (!target) {
        target = await createConversation('新聊天', 'main');
        renderConversationList();
      }
      const loaded = await loadConversation(target.id);
      if (loaded) toast('前端状态已刷新');
      return loaded;
    } catch (error) {
      setStatus(`前端刷新失败：${error.message}`, 'error');
      toast(`前端刷新失败：${error.message}`);
      return false;
    }
  }

  const {
    generate,
    sendLandingLetter,
    send,
    sendImage,
  } = createChatGeneration({
    runtime,
    ui,
    toast,
    dogtalk,
    currentHistory,
    setHistory,
    composerState,
    renderMessages,
    patchAssistantStreamingText,
    renderConversationList,
    saveHistory,
    voice,
  });

  const {
    handleAction,
    handleSubmit,
    handleInput,
    handleChange,
  } = createChatActions({
    recoverHistory,
    runtime,
    ui,
    toast,
    currentHistory,
    setHistory,
    composerState,
    renderMessages,
    renderConversationList,
    saveHistory,
    generationDetail,
    generate,
    send,
    sendImage,
    newConversation,
    openRoomType,
    refreshFromCoast,
    toggleMenu,
    loadConversation: async id=>{if(projectRouteOpen()){await router.close();document.body.classList.remove('sidebar-open');const scrim=q('#scrim');if(scrim)scrim.hidden=true;}return loadConversation(id);},
    renameConversation: async id=>{await renameConversation(id);await refreshProjectRoute();},
    deleteConversation: async id=>{await deleteConversation(id);await refreshProjectRoute();},
    toggleRikkaHub,
    partitionAction,
    projectAction,
    importRikkaHub,
    attachments: chatAttachments,
    voice,
    windowSettings,
    treasures,
  });

  async function bootstrap() {
    setStatus('正在载入聊天窗口…', 'loading');
    ui.list.innerHTML = '<p class="sidebar-empty">正在载入…</p>';
    try {
      const [profileData] = await Promise.all([
        requestJson(API.profile),
        fetchConversations(),
      ]);
      const merged = mergeMigrationProfile(profileData.profile, storage.migrationProfile);
      runtime.profile = merged;
      if (storage.migrationPending && JSON.stringify(merged) !== JSON.stringify(cleanProfile(profileData.profile))) {
        await persistProfile(merged);
      } else notifyProfile();
      const migratedIds = await migrateLocalConversations();
      if (!runtime.conversations.length) runtime.conversations = [await createConversation('新聊天', 'main')];
      const remembered = storage.getCurrentConversation();
      const migratedRemembered = migratedIds.get(remembered) || remembered;
      if (migratedRemembered !== remembered) storage.setCurrentConversation(migratedRemembered);
      const target = runtime.conversations.find((item) => item.id === migratedRemembered)
        || runtime.conversations.find((item) => item.source !== 'rikkahub')
        || runtime.conversations[0];
      const loaded = await loadConversation(target.id);
      if (loaded) storage.completeMigration();
    } catch (error) {
      setComposerReady(false, '聊天窗口载入失败');
      setStatus(`聊天窗口载入失败：${error.message}`, 'error');
      ui.list.innerHTML = '<p class="sidebar-empty">无法载入聊天窗口</p>';
    }
  }

  function observeEvent(event) {
    if (event.type === 'click' && !event.target?.closest?.('[data-conversation-id]')) closeMenu();
    if (event.type === 'click' && !event.target?.closest?.('.composer-attachment-anchor')) chatAttachments.closeMenu();
  }

  function ownsEvent(_event, context) {
    const handlerName = HANDLER_NAMES[context.eventType];
    if (context.namespace !== 'chat' || typeof ({ handleAction, handleSubmit, handleInput, handleChange })[handlerName] !== 'function') return false;
    return { preventDefault: context.eventType === 'click' || context.eventType === 'submit' };
  }

  function handleEvent(event, context) {
    const handlers = { handleAction, handleSubmit, handleInput, handleChange };
    return handlers[HANDLER_NAMES[context.eventType]]?.(context.name, context.target, event);
  }

  // Search navigation previews an inactive branch locally; it does not silently
  // rewrite the owner's persisted choice of active variants.
  async function openSearchResult(hit) {
    if (!hit?.conversation_id) return false;
    if (!await loadConversation(hit.conversation_id)) return false;
    if (hit.kind === 'conversation') {
      if (ui.scroller) ui.scroller.scrollTop = 0;
      return true;
    }
    const original = currentHistory();
    const index = original.turns.findIndex((turn) => turn.id === hit.turn_id);
    if (index < 0) { toast('原始轮次已不存在，无法定位。'); return false; }
    const state = structuredClone(original);
    const turn = state.turns[index];
    const id = hit.message_id;
    let userIndex = -1, assistantIndex = -1;
    if (hit.role === 'user') {
      userIndex = turn.user.variants.findIndex((variant) => variant.id === id);
    } else {
      for (let i = 0; i < turn.user.variants.length; i += 1) {
        const variants = turn.assistant.variantsByUserVariant[String(i)] || [];
        const candidate = variants.findIndex((variant) => variant.id === id);
        if (candidate >= 0) { userIndex = i; assistantIndex = candidate; break; }
      }
    }
    if (userIndex < 0) { toast('消息版本已不存在，未跳转到其他版本。'); return false; }
    turn.user.active = userIndex;
    if (assistantIndex >= 0) turn.assistant.activeByUserVariant[String(userIndex)] = assistantIndex;
    // Display this inactive branch without changing canonical writable history.
    runtime.searchPreview.set(hit.conversation_id, state);
    renderMessages(hit.conversation_id);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const elements = [...(ui.messages?.querySelectorAll('.message') || [])];
        const target = elements.find((element) => element.dataset.messageId === id)
          || elements.find((element) => element.dataset.turn === hit.turn_id
            && element.classList.contains(hit.role));
        if (!target) { toast('已打开窗口，但原消息无法在当前视图定位。'); return; }
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        target.classList.add('coast-search-target');
        setTimeout(() => target.classList.remove('coast-search-target'), 2600);
      });
    });
    return true;
  }

  let wakeChecking=false;
  const latestWake=state=>[...(state?.turns||[])].reverse().find(t=>t.turn_type==='dream_tide')?.id||null;
  const canRefreshWake=cid=>runtime.currentId===cid&&runtime.composerReady&&!runtime.generation&&!runtime.finalizing&&!runtime.pendingComposerSend&&!runtime.attachmentUploading&&!runtime.saveChains.has(cid)&&!runtime.searchPreview.has(cid)&&!runtime.deletedIds.has(cid)&&!document.hidden&&ui.root?.getClientRects().length>0;
  async function checkWakeArrival(){
    const cid=runtime.currentId,room=runtime.conversations.find(x=>x.id===cid);
    if(wakeChecking||!cid||room?.room_type!=='main'||room?.source!=='coast'||!canRefreshWake(cid))return;
    if([...ui.messages.querySelectorAll('audio')].some(a=>!a.paused)||!window.getSelection()?.isCollapsed)return;
    const prior=runtime.histories.get(cid),revision=runtime.loadRevision;
    const safe=()=>canRefreshWake(cid)&&runtime.histories.get(cid)===prior&&runtime.loadRevision===revision;
    wakeChecking=true;
    try{
      const marker=await requestJson('/api/chat/dream-tide/arrival?conversation_id='+encodeURIComponent(cid));
      if(!safe()||!marker.turn_id||marker.turn_id===latestWake(prior))return;
      const data=await requestJson(API.history+'?conversation_id='+encodeURIComponent(cid));
      if(!safe()||!data.history||latestWake(data.history)===latestWake(prior))return;
      const clips=await requestJson(API.voiceClips+'?conversation_id='+encodeURIComponent(cid)).catch(()=>null);
      if(!safe())return;
      if(!clips&&data.history.turns?.some(t=>t.turn_type==='dream_tide'&&Object.values(t.assistant?.variantsByUserVariant||{}).flat().some(v=>v.voice_ids?.length&&!runtime.voiceClips?.get(cid)?.some(c=>c.message_id===v.id))))return;
      if([...ui.messages.querySelectorAll('audio')].some(a=>!a.paused)||!window.getSelection()?.isCollapsed)return;
      if(clips)runtime.voiceClips.set(cid,clips.clips||[]);
      const scroller=ui.scroller,top=scroller?.scrollTop||0,nearBottom=!scroller||scroller.scrollHeight-scroller.clientHeight-top<90;
      setHistory(cid,data.history);renderMessages(cid);
      if(!nearBottom)requestAnimationFrame(()=>{if(runtime.currentId===cid&&scroller)scroller.scrollTop=top;});
      runtime.desk?.onConversationChanged(runtime.histories.get(cid),cid);
      runtime.memory?.onConversationChanged(cid)?.catch(()=>{});
    }catch{/* transient read failure: leave current chat and draft untouched */}
    finally{wakeChecking=false;}
  }
  async function mount() {
    bindUi();
    setComposerReady(false, '正在连接…');
    await bootstrap();
    chatAttachments.refresh();
    composerState();
  }

  function refresh() {
    closeMenu();
    windowSettings.close();
    chatAttachments.refresh();
    composerState();
  }

  function destroy() {
    closeMenu();
    windowSettings.close();
  }

  return Object.freeze({
    id: 'chat',
    priority: 80,
    mountOrder: 70,
    refreshOnNavigation: true,
    onForegroundTick: checkWakeArrival,
    observeEvent,
    ownsEvent,
    handleEvent,
    mount,
    refresh,
    destroy,
    handleAction,
    handleSubmit,
    handleInput,
    handleChange,
    closeMenu,
    renderConversationList,
    renderMessages,
    refreshFromCoast,
    getActiveMessages: () => activeMessages(currentHistory()),
    getCurrentConversationId: () => runtime.currentId,
    openSearchResult,
    getCurrentConversation: () => runtime.conversations.find((item) => item.id === runtime.currentId) || null,
    openRoomType,
    getProfile: () => runtime.profile,
    getRunSettings: () => runtime.runSettings() || {},
    sendLandingLetter,
    updateProfile,
    importFlatMessages: async (messages) => {
      if (!runtime.currentId) throw new Error('当前没有聊天窗口');
      const state = flatMessagesToState(messages);
      setHistory(runtime.currentId, state);
      renderMessages();
      await saveHistory(runtime.currentId, state);
    },
    onProfile(listener) {
      runtime.profileListeners.add(listener);
      return () => runtime.profileListeners.delete(listener);
    },
    setRunSettingsProvider(provider) {
      runtime.runSettings = provider;
    },
    setMemoryController(controller) {
      runtime.memory = controller;
    },
    setDeskController(controller) {
      runtime.desk = controller;
    },
    setDreamTideController(controller) {
      runtime.dreamTide = controller;
    },
    setLettersController(controller) {
      runtime.letters = controller;
    },
  });
}
