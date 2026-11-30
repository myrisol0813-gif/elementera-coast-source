import {createHistoryBrowsePanel} from '../elementera-mcp/deploy-pages/public/features/chat/history-browse-panel.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { createEventSpine } from '../elementera-mcp/deploy-pages/public/core/event-spine.js';
import { createChat } from '../elementera-mcp/deploy-pages/public/features/chat.js';
import { createShell } from '../elementera-mcp/deploy-pages/public/features/shell.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFile(resolve(rootDir, path), 'utf8');
const window = new Window({ url: 'https://coast.test/' });
const { document } = window;
globalThis.window = window;
globalThis.document = document;
globalThis.requestAnimationFrame = (callback) => { callback(); return 1; };
globalThis.prompt = () => 'Renamed conversation';
Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });

let viewportResize = null;
Object.defineProperty(window, 'visualViewport', {
  configurable: true,
  value: {
    height: 640,
    addEventListener(type, listener) { if (type === 'resize') viewportResize = listener; },
    removeEventListener(type, listener) { if (type === 'resize' && viewportResize === listener) viewportResize = null; },
  },
});

document.body.innerHTML = `
  <div id="app" class="app-shell">
    <button id="scrim" type="button" hidden></button>
    <aside id="sidebar"><div id="chatConversationList"></div></aside>
    <span id="themeLabel"></span><span id="orbitDays"></span><span id="sampleMilestoneDays"></span><span id="projectDateDays"></span>
    <section id="chatWindow">
      <section id="messageScroller"><div id="messages"></div></section>
      <div id="chatStatus" hidden></div>
      <span id="modelName"></span>
      <div id="mainDogtalkComposer" class="dogtalk-composer-slot dogtalk-composer-slot--chat-shell">
        <div class="dogtalk-composer-placeholder">loading</div>
      </div>
      <form id="composer" data-submit="chat:composer" aria-busy="true">
        <div id="composerAttachmentTray" hidden></div>
        <div class="composer-attachment-anchor">
          <button id="attachmentButton" type="button" data-action="chat:attachments-menu" aria-expanded="false" disabled></button>
          <div id="attachmentMenu" hidden>
            <button type="button" data-action="chat:attachment-image">图片</button>
            <button type="button" data-action="chat:attachment-file">文件</button>
          </div>
          <input id="attachmentImageInput" type="file" data-change="chat:attachment-image-input" hidden>
          <input id="attachmentFileInput" type="file" data-change="chat:attachment-file-input" hidden>
        </div>
        <textarea id="promptInput" data-input="chat:composer" disabled></textarea>
        <button id="micButton" type="button" data-action="chat:mic" disabled></button>
        <button id="composerActionButton" type="submit" data-action="chat:composer-primary" disabled></button>
      </form>
    </section>
  </div>`;

const state = {
  preferences: { theme: 'light', userBubble: '', accent: '' },
  runControl: { streamingEnabled: false, outputLength: 'normal', creativity: 'balanced', recentTurns: 8, seedCooldownTurns: 2 },
};
let currentConversation = '';
const storage = {
  read: () => state,
  update(mutator) { mutator(state); },
  migrationPending: false,
  migrationProfile: null,
  migrationConversations: [],
  getCurrentConversation: () => currentConversation,
  setCurrentConversation(value) { currentConversation = value; },
  completeMigration() {},
};
const dogtalk = { mountComposer() {}, submission() { return null; } };

let releaseProfile;
let profileRequested = false;
const profileGate = new Promise((resolvePromise) => { releaseProfile = resolvePromise; });
const fetchCalls = [];
let segmentedFixture=false;
let partitionMemberships = [];
globalThis.fetch = async (url, options = {}) => {
  const path = String(url);
  const method = options.method || 'GET';
  fetchCalls.push({ path, method, body: options.body || '' });
  if (path === '/api/chat/profile') {
    profileRequested = true;
    await profileGate;
    return new Response(JSON.stringify({ profile: {
      assistant_avatar_dataurl: '',
      current_chat_model: 'openai/gpt-4.1-nano',
      current_image_model: '',
      model_box: { chat: ['openai/gpt-4.1-nano'], free: [], image: [] },
    } }), { status: 200 });
  }
  if (path === '/api/chat/partitions' && method === 'GET') return new Response(JSON.stringify({partitions:[{id:'group-1',name:'旧信'}],memberships:partitionMemberships}),{status:200});
  if (path === '/api/chat/partitions/membership' && method === 'PUT') { const value=JSON.parse(options.body); partitionMemberships=[value]; return new Response(JSON.stringify({membership:value}),{status:200}); }
  if (path === '/api/chat/conversations' && method === 'GET') {
    return new Response(JSON.stringify({ conversations: [
      { id: 'conversation-1', title: 'First', title_manual: true },
      { id: 'conversation-2', title: 'Second', title_manual: true },
    ] }), { status: 200 });
  }
  if (path.startsWith('/api/chat/history?')) {
    if(segmentedFixture&&path.includes('conversation_id=conversation-2')){
      if(path.includes('view=page'))return new Response(JSON.stringify({ok:true,contract_version:1,conversation_id:'conversation-2',source:'d1-segmented-v1',history_revision:'a'.repeat(64),part_bytes:262144,total_turns:0,next_before:null,header:{version:4},turns:[]}),{status:200});
      return new Response(JSON.stringify({ok:false,error:{type:'history_authority_unavailable',message:'segmented fixture'}}),{status:409});
    }
    return new Response(JSON.stringify({ history: { turns: [] } }), { status: 200 });
  }
  if (path === '/api/chat/conversations/conversation-1' && method === 'PATCH') {
    return new Response(JSON.stringify({ conversation: { id: 'conversation-1', title: 'Renamed conversation', title_manual: true } }), { status: 200 });
  }
  if (path.startsWith('/api/chat/conversations/') && method === 'DELETE') {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};

const shell = createShell({ storage });
const chat = createChat({ storage, dogtalk, toast() {} });
const spine = createEventSpine({ root: document, owners: [shell, chat] });

const mountPromise = spine.mount();
for (let attempt = 0; attempt < 20 && !profileRequested; attempt += 1) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
}
assert.equal(profileRequested, true, 'slow bootstrap reached profile request');
const composer = document.querySelector('#composer');
const input = document.querySelector('#promptInput');
assert.ok(composer, 'composer shell exists during cold start');
assert.equal(composer.hidden, false, 'composer shell is never removed while data loads');
assert.equal(composer.getAttribute('aria-busy'), 'true', 'composer advertises loading instead of disappearing');
assert.equal(input.disabled, true, 'slow bootstrap keeps the visible composer disabled');
assert.equal(document.documentElement.style.getPropertyValue('--app-viewport-height'), '640px', 'shell owns the current visual viewport height');
assert.ok(viewportResize, 'shell listens for visual viewport resize');

releaseProfile();
await mountPromise;
assert.equal(composer.getAttribute('aria-busy'), 'false');
assert.equal(input.disabled, false, 'composer transitions from disabled to enabled after chat data is ready');
const attachmentButton = document.querySelector('#attachmentButton');
const attachmentMenu = document.querySelector('#attachmentMenu');
assert.equal(attachmentButton.disabled, false, 'unified plus attachment entrance becomes available with the composer');
await spine.dispatch(event('click', attachmentButton));
assert.equal(attachmentMenu.hidden, false, 'plus opens one lightweight attachment menu');
assert.ok(attachmentMenu.querySelector('[data-action="chat:attachment-image"]'));
assert.ok(attachmentMenu.querySelector('[data-action="chat:attachment-file"]'));
await spine.dispatch(event('click', document.body));
assert.equal(attachmentMenu.hidden, true, 'outside click closes the attachment menu');

function event(type, target) {
  return {
    type,
    target,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
}

shell.openSidebar();
const firstMenuButton = document.querySelector('[data-conversation-id="conversation-1"] [data-action="chat:menu"]');
const beforeMenuConversation = chat.getCurrentConversationId();
await spine.dispatch(event('click', firstMenuButton));
assert.equal(document.body.classList.contains('sidebar-open'), true, 'kebab does not close the mobile drawer');
assert.equal(chat.getCurrentConversationId(), beforeMenuConversation, 'kebab does not select/switch the conversation row');
let menu = document.querySelector('[data-conversation-id="conversation-1"] [data-conversation-menu]');
assert.equal(menu.hidden, false, 'kebab opens rename/delete menu');
assert.ok(menu.querySelector('[data-action="chat:rename"]'));
assert.ok(menu.querySelector('[data-action="chat:delete-conversation"]'));
const partitionSelect=menu.querySelector('[data-change="chat:partition-move"]');
assert.ok(partitionSelect);
partitionSelect.value='group-1';
await spine.dispatch(event('change', partitionSelect));
assert.ok(fetchCalls.some(call=>call.path==='/api/chat/partitions/membership' && call.method==='PUT'));
assert.ok(document.querySelector('[data-partition-id="group-1"] [data-conversation-id="conversation-1"]'));
await spine.dispatch(event('click', document.querySelector('[data-conversation-id="conversation-1"] [data-action="chat:menu"]')));
menu=document.querySelector('[data-conversation-id="conversation-1"] [data-conversation-menu]');

await spine.dispatch(event('click', menu.querySelector('[data-action="chat:rename"]')));
assert.equal(document.body.classList.contains('sidebar-open'), true, 'rename is owned locally instead of being pre-closed by Shell');
assert.ok(fetchCalls.some((call) => call.path === '/api/chat/conversations/conversation-1' && call.method === 'PATCH'));
assert.match(document.querySelector('[data-conversation-id="conversation-1"]').textContent, /Renamed conversation/);

shell.openSidebar();
await spine.dispatch(event('click', document.querySelector('[data-conversation-id="conversation-1"] [data-action="chat:menu"]')));
menu = document.querySelector('[data-conversation-id="conversation-1"] [data-conversation-menu]');
assert.equal(menu.hidden, false);
await spine.dispatch(event('click', document.body));
assert.equal(menu.hidden, true, 'outside click closes the menu');

shell.openSidebar();
const secondTitle = document.querySelector('[data-conversation-id="conversation-2"] [data-action="chat:open"]');
await spine.dispatch(event('click', secondTitle));
assert.equal(chat.getCurrentConversationId(), 'conversation-2', 'conversation title still switches chat');
assert.equal(document.body.classList.contains('sidebar-open'), false, 'conversation navigation still closes mobile drawer');
segmentedFixture=true;
const beforeSelected=fetchCalls.length;
await spine.dispatch(event('click', document.querySelector('[data-conversation-id="conversation-2"] [data-action="chat:open"]')));
assert.equal(document.querySelector('#promptInput').disabled,true);
assert.ok(document.querySelector('.history-browse-panel'));
await assert.rejects(()=>chat.importFlatMessages([{role:'user',content:'must not overwrite'}]),/分段窗口/);
assert.ok(!fetchCalls.slice(beforeSelected).some(call=>call.method==='PUT'||call.path==='/api/chat'));
[...document.querySelectorAll('.history-browse-panel button')].find(b=>b.textContent==='关闭')?.click();
segmentedFixture=false;
await spine.dispatch(event('click', document.querySelector('[data-conversation-id="conversation-2"] [data-action="chat:open"]')));
assert.equal(document.querySelector('#promptInput').disabled,false);


shell.openSidebar();
await spine.dispatch(event('click', document.querySelector('[data-conversation-id="conversation-1"] [data-action="chat:menu"]')));
menu = document.querySelector('[data-conversation-id="conversation-1"] [data-conversation-menu]');
await spine.dispatch(event('click', menu.querySelector('[data-action="chat:delete-conversation"]')));
assert.ok(fetchCalls.some((call) => call.path === '/api/chat/conversations/conversation-1' && call.method === 'DELETE'));
assert.equal(document.querySelector('[data-conversation-id="conversation-1"]'), null, 'delete flow removes the requested row');

const indexSource = await read('elementera-mcp/deploy-pages/index.html');
const dogtalkIndex = indexSource.indexOf('id="mainDogtalkComposer"');
const composerIndex = indexSource.indexOf('<form id="composer"');
assert.ok(dogtalkIndex >= 0 && composerIndex > dogtalkIndex, 'Dogtalk occupies its own row above the persistent composer shell');
assert.match(indexSource, /id="promptInput"[^>]*disabled/);
assert.match(indexSource, /id="attachmentButton"[^>]*data-action="chat:attachments-menu"/);
assert.match(indexSource, /data-action="chat:attachment-image"/);
assert.match(indexSource, /data-action="chat:attachment-file"/);
assert.doesNotMatch(indexSource, /data-action="chat:image"/);
assert.match(indexSource, /interactive-widget=resizes-content/);
const shellCssSource = await read('elementera-mcp/deploy-pages/public/styles/shell.css');
assert.match(shellCssSource, /height:\s*var\(--app-viewport-height, 100svh\)/);
assert.match(shellCssSource, /#chatWindow\s*\{[^}]*grid-template-rows:\s*minmax\(0, 1fr\) auto auto auto auto;/s);
const chatCssSource = await read('elementera-mcp/deploy-pages/public/styles/chat.css');
assert.match(chatCssSource, /@media \(max-width: 979px\)[\s\S]*?\.conversation-menu[\s\S]*?position:\s*static/);

await spine.unmount();
assert.equal(viewportResize, null, 'Shell removes visualViewport listener when unmounted');
assert.equal(document.documentElement.style.getPropertyValue('--app-viewport-height'), '');

// Recovery UI remains separate from ordinary chat history and never
// submits without explicit interaction.
let journalItems=[{operationId:'pending-ui',kind:'append',turnId:'pending-turn'}],uiSubmits=0,uiReads=0,writeEnabled=true,conflict=true;
const recoveryClient={page:async()=>{uiReads++;return {turns:[],total_turns:0,next_before:null,...(writeEnabled?{write_contract:{version:1}}:{})};},pending:async()=>journalItems,recover:async()=>({body:'{"content":"<script>not executable</script>"}'}),submit:async()=>{uiSubmits++;if(conflict)throw Object.assign(Error('conflict'),{type:'history_changed'});journalItems=[];return {recovery_pending:false};}};
const browse=createHistoryBrowsePanel({documentRef:document,storageFactory:()=>({}),clientFactory:()=>recoveryClient});
const waitFor=async condition=>{for(let i=0;i<50&&!condition();i++)await new Promise(r=>setTimeout(r,0));assert.ok(condition());};
const findButton=label=>[...document.querySelectorAll('.history-browse-panel button')].find(b=>b.textContent===label);
await browse.open('conversation-2','Recovery fixture');
assert.equal(uiSubmits,0);
findButton('查看原请求').click();
await waitFor(()=>!document.querySelector('.history-browse-panel pre').hidden);
assert.match(document.querySelector('.history-browse-panel pre').textContent,/<script>/);
assert.equal(document.querySelector('.history-browse-panel pre script'),null);
findButton('重试原保存').click();
await waitFor(()=>document.querySelector('.history-browse-panel').textContent.includes('历史版本已变化'));
assert.equal(uiSubmits,1);assert.equal(journalItems.length,1);
conflict=false;
findButton('重试原保存').click();
await waitFor(()=>document.querySelector('.history-browse-panel').textContent.includes('原保存已确认'));
assert.equal(uiSubmits,2);assert.equal(uiReads,2);assert.equal(journalItems.length,0);
browse.close();
journalItems=[{operationId:'pending-ui',kind:'append',turnId:'pending-turn'}];writeEnabled=false;
await browse.open('conversation-2','Read only');
assert.equal(findButton('重试原保存').disabled,true);
assert.equal(uiSubmits,2);
browse.close();
const targetRevision='a'.repeat(64),targetMeta={position:41,turn_id:'target-turn',byte_length:80};
let requestedPage=null,requestedTurn=null;
const targetReader={page:async options=>{requestedPage=options;return {history_revision:targetRevision,turns:[targetMeta],total_turns:60,next_before:41};},turn:async(meta,rev)=>{requestedTurn={meta,rev};return {user:{variants:[{id:'target-user',content:'original'}]},assistant:{variantsByUserVariant:{0:[{id:'target-message',content:'target reply'}]}}};}};
const targetBrowse=createHistoryBrowsePanel({documentRef:document,readerFactory:()=>targetReader});
const targetHit={conversation_id:'conversation-2',history_source:'d1-segmented-v1',history_revision:targetRevision,history_position:41,turn_id:'target-turn',message_id:'target-message'};
assert.equal(await targetBrowse.open('conversation-2','Search fixture',targetHit),true);
assert.equal(requestedPage.before,42);assert.equal(requestedPage.revision,targetRevision);
assert.equal(requestedTurn.rev,targetRevision);
assert.match(document.querySelector('.history-browse-panel .coast-search-target').textContent,/target reply/);
targetBrowse.close();
assert.equal(await targetBrowse.open('conversation-2','Missing message',{...targetHit,message_id:'missing'}),false);
assert.equal(document.querySelector('.history-browse-panel .coast-search-target'),null);
targetBrowse.close();
let generationChecks=0;
journalItems=[{operationId:'generate:pending-a',kind:'generate',turnId:'pending-turn'}];writeEnabled=false;
recoveryClient.inspectGeneration=async()=>{generationChecks++;return {status:'unconfirmed',recovery_pending:true};};
await browse.open('conversation-2','Generation recovery');
assert.equal(generationChecks,0);
assert.equal(findButton('查询生成状态').disabled,false);
findButton('查询生成状态').click();
await waitFor(()=>document.querySelector('.history-browse-panel').textContent.includes('原生成已认领'));
assert.equal(generationChecks,1);assert.equal(uiSubmits,2);
browse.close();
// The paged conversation has an explicit two-step pure-text composer.
const composerStorage=new Map(),composerStore={getItem:k=>composerStorage.get(k)??null,setItem:(k,v)=>composerStorage.set(k,v),removeItem:k=>composerStorage.delete(k)};
let composedTurn=null,saveCount=0,generateCount=0,composerPending=[],composerRevision='b'.repeat(64);
const composingClient={
  page:async()=>({history_revision:composerRevision,turns:composedTurn?[{position:0,turn_id:composedTurn.id,byte_length:100}]:[],total_turns:composedTurn?1:0,next_before:null,write_contract:{version:1,generation:'single-text-v1'}}),
  turn:async()=>composedTurn,pending:async()=>composerPending,
  prepare:(page,op)=>op,
  submit:async op=>{saveCount++;composedTurn=op.turn;return {recovery_pending:false};},
  prepareGeneration:(page,op)=>op,
  submitGeneration:async op=>{generateCount++;assert.equal(op.userVariantId,composedTurn.user.variants[0].id);composedTurn.assistant.variantsByUserVariant['0']=[{id:'reply',content:'saved reply'}];return {recovery_pending:false};}
};
const composingBrowse=createHistoryBrowsePanel({documentRef:document,storageFactory:()=>composerStore,clientFactory:()=>composingClient,generationOptions:()=>({model:'test/text'})});
await composingBrowse.open('conversation-2','Compose fixture');
const segmentedDraftInput=document.querySelector('.history-browse-panel textarea');
segmentedDraftInput.value='new persisted message';segmentedDraftInput.dispatchEvent(new window.Event('input'));
assert.equal(findButton('保存用户消息').disabled,false);
findButton('保存用户消息').click();
await waitFor(()=>!findButton('生成回复').disabled);
assert.equal(saveCount,1);assert.equal(generateCount,0);assert.equal(composedTurn.user.variants[0].content,'new persisted message');
assert.equal(findButton('保存用户消息').disabled,true);
findButton('生成回复').click();
await waitFor(()=>generateCount===1&&findButton('生成回复').disabled);
assert.equal(saveCount,1);assert.equal(composerStore.getItem('coast.history.selected.draft.v1.conversation-2'),null);
composingBrowse.close();
console.log('pwa-chat-menu-composer: ok');
