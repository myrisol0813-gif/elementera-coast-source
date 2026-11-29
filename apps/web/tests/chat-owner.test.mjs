import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { createEventSpine } from '../elementera-mcp/deploy-pages/public/core/event-spine.js';
import { createChat } from '../elementera-mcp/deploy-pages/public/features/chat.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFile(resolve(rootDir, path), 'utf8');
const window = new Window({ url: 'https://coast.test/' });
const { document } = window;
globalThis.window = window;
globalThis.document = document;
globalThis.localStorage = window.localStorage;
globalThis.requestAnimationFrame = (callback) => { callback(); return 1; };

document.body.innerHTML = `
  <div id="chatConversationList"></div>
  <section id="chatWindow">
    <section id="messageScroller"><div id="messages"></div></section>
    <div id="chatStatus" hidden></div>
    <span id="modelName"></span>
    <form id="composer" data-submit="chat:composer">
      <div id="mainDogtalkComposer"></div>
      <textarea id="promptInput" data-input="chat:composer"></textarea>
      <button id="micButton" type="button" data-action="chat:mic"></button>
      <button id="composerActionButton" type="submit" data-action="chat:composer-primary"></button>
    </form>
  </section>`;

const storageState = {
  runControl: { streamingEnabled: false, outputLength: 'normal', creativity: 'balanced', recentTurns: 8, seedCooldownTurns: 2 },
};
let currentConversation = '';
let migrationCompleted = false;
const storage = {
  read: () => storageState,
  migrationPending: false,
  migrationProfile: null,
  migrationConversations: [],
  getCurrentConversation: () => currentConversation,
  setCurrentConversation(value) { currentConversation = value; },
  completeMigration() { migrationCompleted = true; },
};

const dogtalk = {
  mountComposer() {},
  submission() { return null; },
};

const fetchCalls = [];
let blockNextChat = false;
let failHistoryPut = false;
let blockedSignal = null;
globalThis.fetch = async (url, options = {}) => {
  const path = String(url);
  fetchCalls.push({ path, method: options.method || 'GET', body: options.body || '', signal: options.signal || null });

  if (path === '/api/chat/profile') {
    return new Response(JSON.stringify({
      profile: {
        assistant_avatar_dataurl: '',
        current_chat_model: 'openai/gpt-4.1-nano',
        current_image_model: '',
        model_box: { chat: ['openai/gpt-4.1-nano'], free: [], image: [] },
      },
    }), { status: 200 });
  }
  if (path === '/api/chat/conversations' && (options.method || 'GET') === 'GET') {
    return new Response(JSON.stringify({
      conversations: [{ id: 'conversation-1', title: 'Test conversation', title_manual: true }, { id: 'conversation-2', title: 'Other conversation', title_manual: true }],
    }), { status: 200 });
  }
  if (path.startsWith('/api/chat/history?')) {
    if ((options.method || 'GET') === 'PUT') return failHistoryPut
      ? new Response(JSON.stringify({ error: { message: 'fixture save failure' } }), { status: 503 })
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({ history: { turns: [] } }), { status: 200 });
  }
  if (path === '/api/chat' && options.method === 'POST') {
    if (blockNextChat) {
      blockNextChat = false;
      blockedSignal = options.signal;
      return new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    return new Response(JSON.stringify({
      message: { content: 'assistant reply' },
      model: 'openai/gpt-4.1-nano',
      finish_reason: 'stop',
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      memory: { selected_entry_ids: [] },
    }), { status: 200 });
  }
  if (path === '/api/chat/title' && options.method === 'POST') {
    return new Response(JSON.stringify({ conversation: { id: 'conversation-1', title: 'Test conversation', title_manual: true } }), { status: 200 });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};

const toastMessages = [];
const chat = createChat({ storage, dogtalk, toast(message) { toastMessages.push(message); } });
assert.equal(chat.id, 'chat');
assert.equal(chat.priority, 80);
assert.equal(chat.mountOrder, 70);
for (const method of ['mount', 'refresh', 'destroy', 'ownsEvent', 'handleEvent']) {
  assert.equal(typeof chat[method], 'function', `Chat native owner misses ${method}`);
}

const spine = createEventSpine({ root: document, owners: [chat] });
await spine.mount();
assert.equal(currentConversation, 'conversation-1');
assert.equal(migrationCompleted, true);

function syntheticEvent(type, target) {
  return {
    type,
    target,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
}

const input = document.querySelector('#promptInput');
const composer = document.querySelector('#composer');
input.value = 'hello owner';
await spine.dispatch(syntheticEvent('input', input));
const submitEvent = syntheticEvent('submit', composer);
const submitOutcome = await spine.dispatch(submitEvent);
assert.equal(submitOutcome.ownerId, 'chat');
assert.equal(submitEvent.defaultPrevented, true);
const chatPost = fetchCalls.find((call) => call.path === '/api/chat' && call.method === 'POST');
assert.ok(chatPost, 'composer submit still reaches the original chat request path');
const chatPayload = JSON.parse(chatPost.body);
assert.equal(chatPayload.conversation_id, 'conversation-1');
assert.equal(chatPayload.model, 'openai/gpt-4.1-nano');
assert.equal(chatPayload.messages.at(-1)?.content, 'hello owner');
assert.equal(chat.getActiveMessages().at(-1)?.content, 'assistant reply');
assert.equal(input.value, '', 'accepted send clears only its submitted draft');

const menuButton = document.querySelector('[data-action="chat:menu"]');
assert.ok(menuButton, 'conversation menu button rendered');
await spine.dispatch(syntheticEvent('click', menuButton));
const menu = document.querySelector('[data-conversation-menu]');
assert.equal(menu.hidden, false, 'message/conversation action menu opens through Chat owner');
await spine.dispatch(syntheticEvent('click', document.body));
assert.equal(menu.hidden, true, 'outside click closes the Chat menu through owner observation');

await spine.dispatch(syntheticEvent('click', menuButton));
assert.equal(menu.hidden, false);
const conversationBeforeRefresh = chat.getCurrentConversationId();
await chat.refresh({ navigation: { reason: 'open', current: { name: 'models' }, previous: null } });
assert.equal(menu.hidden, true, 'navigation refresh clears temporary Chat menu state');
assert.equal(chat.getCurrentConversationId(), conversationBeforeRefresh, 'navigation refresh must not discard conversation state');

input.value = 'please stop';
blockNextChat = true;
const pendingGeneration = spine.dispatch(syntheticEvent('submit', composer));
for (let attempt = 0; attempt < 20 && !blockedSignal; attempt += 1) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
}
assert.ok(blockedSignal, 'generation reached the original request path before stop');
const primaryButton = document.querySelector('#composerActionButton');
await chat.handleAction('open', { dataset: { id: 'conversation-2' } });
assert.equal(blockedSignal.aborted, false, 'navigation must not cancel the originating reply');
assert.equal(primaryButton.disabled, true, 'other window cannot stop or start a reply during the active task');
await chat.handleSubmit('composer');
assert.equal(blockedSignal.aborted, false, 'submit in another window must not abort the original reply');
await chat.handleAction('open', { dataset: { id: 'conversation-1' } });
assert.equal(primaryButton.disabled, false, 'origin retains stop control');
assert.ok(chat.getActiveMessages().some(message => message.content === 'please stop'), 'reopening origin must not replace pending history with stale server history');
const stopOutcome = await spine.dispatch(syntheticEvent('click', primaryButton));
assert.equal(stopOutcome.ownerId, 'chat');
assert.equal(blockedSignal.aborted, true, 'Chat primary button keeps the original stop/abort behavior');
await pendingGeneration;

// Composer storage is private to its conversation and survives reconstruction.
input.value = 'draft A ';
await spine.dispatch(syntheticEvent('input', input));
await chat.handleAction('open', { dataset: { id: 'conversation-2' } });
assert.equal(input.value, '');
input.value = 'draft B';
await spine.dispatch(syntheticEvent('input', input));
await chat.handleAction('open', { dataset: { id: 'conversation-1' } });
assert.equal(input.value, 'draft A ');
failHistoryPut = true;
await spine.dispatch(syntheticEvent('submit', composer));
failHistoryPut = false;
assert.equal(input.value, 'draft A ', 'failed history save keeps the submitted draft');
await spine.unmount();
const reopened = createChat({ storage, dogtalk, toast() {} });
await reopened.mount();
assert.equal(input.value, 'draft A ');
await reopened.handleAction('open', { dataset: { id: 'conversation-2' } });
assert.equal(input.value, 'draft B');
input.value = '';
reopened.handleInput('composer');
await reopened.handleAction('open', { dataset: { id: 'conversation-1' } });
await reopened.handleAction('open', { dataset: { id: 'conversation-2' } });
assert.equal(input.value, '');
reopened.destroy();

const chatSource = await read('elementera-mcp/deploy-pages/public/features/chat.js');
const chatModuleDir = resolve(rootDir, 'elementera-mcp/deploy-pages/public/features/chat');
const chatModuleFiles = (await readdir(chatModuleDir)).filter((file) => file.endsWith('.js')).sort();
const chatModuleSources = await Promise.all(chatModuleFiles.map((file) => read(`elementera-mcp/deploy-pages/public/features/chat/${file}`)));
const chatOwnerSource = [chatSource, ...chatModuleSources].join('\n');
assert.equal(chatOwnerSource.includes('document.addEventListener'), false, 'Chat owner cluster cannot add global document listeners');
assert.equal(chatOwnerSource.includes('window.addEventListener'), false, 'Chat owner cluster cannot add global window listeners');
assert.equal(chatOwnerSource.includes("ui.messages.addEventListener('touchstart'"), false, 'manual long-press pocket gesture is retired');
assert.equal(chatOwnerSource.includes("ui.messages.addEventListener('contextmenu'"), false, 'manual context-menu pocket gesture is retired');
assert.equal(chatOwnerSource.includes('getPocketSource'), false, 'raw message pocket source helper is retired');
assert.equal(chatOwnerSource.includes('TODO(chat-owner)'), false, 'Chat owner contract has no retired long-press debt');
assert.equal(chatOwnerSource.includes('TODO(event-spine)'), false, 'Chat no longer needs a long-press Event Spine exception');
assert.equal(chatOwnerSource.includes('dogtalk?.mount('), false, 'Chat cannot call the retired Dogtalk domain mount name');
assert.match(chatOwnerSource, /dogtalk\?\.mountComposer\(/);

console.log('chat-owner: ok');


 // Two local queued saves must chain confirmed revisions; a server conflict
 // must not reload over the unsaved state or send a dependent snapshot.
{
  const {createChatConversations}=await import('../elementera-mcp/deploy-pages/public/features/chat/chat-conversations.js');
  const {normalizeState,appendTurn}=await import('../elementera-mcp/deploy-pages/public/features/chat-state.js');
  const cid='revision-fixture',A='a'.repeat(64),B='b'.repeat(64),C='c'.repeat(64);
  const runtime={currentId:cid,histories:new Map(),saveChains:new Map(),deletedIds:new Set(),historyConflicts:new Map()};
  const savedHeaders=[];let fail=false,release,ready=true;
  const originalFetch=globalThis.fetch;
  const conversations=createChatConversations({runtime,storage:{},ui:{},roomTypeLabels:{},setHistory:(id,value)=>runtime.histories.set(id,normalizeState(value)),setStatus(){},setComposerReady(value){ready=value;},renderMessages(){},toast(){}});
  try{
    globalThis.fetch=async (_url,options)=>{
      assert.equal(options.method,'PUT','a version conflict must not refresh over local data');
      savedHeaders.push(options.headers['X-Coast-Base-Revision']);
      if(fail){await new Promise(resolve=>{release=resolve;});return new Response(JSON.stringify({error:{type:'history_changed',message:'conflict'}}),{status:409});}
      const revision=savedHeaders.length===1?B:C;
      return new Response(JSON.stringify({history_revision:revision,history:{...JSON.parse(options.body),history_revision:revision}}),{status:200});
    };
    const one=appendTurn({history_revision:A,turns:[]},'first').state;
    const two=appendTurn(one,'second').state;
    await Promise.all([conversations.saveHistory(cid,one),conversations.saveHistory(cid,two)]);
    assert.deepEqual(savedHeaders,[A,B]);
    assert.equal(runtime.histories.get(cid).history_revision,C);
    const three=appendTurn(runtime.histories.get(cid),'unsaved third').state;
    const four=appendTurn(three,'unsaved fourth').state;
    fail=true;
    const pending1=conversations.saveHistory(cid,three);
    const pending2=conversations.saveHistory(cid,four);
    const outcomes=Promise.allSettled([pending1,pending2]);
    while(!release)await Promise.resolve();
    release();
    assert.deepEqual((await outcomes).map(v=>v.status),['rejected','rejected']);
    assert.deepEqual(savedHeaders,[A,B,C]);
    assert.equal(runtime.historyConflicts.has(cid),true);
    assert.equal(ready,false);
    assert.equal(runtime.histories.get(cid).turns.at(-1).user.variants[0].content,'unsaved fourth');
  }finally{globalThis.fetch=originalFetch;}
}


 // Pending history recovery: isolation, persistence across reconstruction,
 // and clearing only the exact acknowledged revision.
{
  const {createHistoryRecovery}=await import('../elementera-mcp/deploy-pages/public/features/chat/history-recovery.js');
  const slots=new Map();
  const storage={get length(){return slots.size;},key:i=>[...slots.keys()][i]??null,getItem:k=>slots.get(k)??null,setItem:(k,v)=>slots.set(k,v),removeItem:k=>slots.delete(k)};
  const one=createHistoryRecovery(storage,'tab-a'),two=createHistoryRecovery(storage,'tab-b');
  const snapshot=text=>({turns:[{user:{variants:[{content:text}]}}]});
  const first=one.stage('cv',snapshot('first'));
  const newer=one.stage('cv',snapshot('newer'));
  one.confirm('cv',first);
  assert.equal(one.list('cv')[0].entry.history.turns[0].user.variants[0].content,'newer');
  const other=two.stage('cv',snapshot('other tab'));
  two.stage('cv.other',snapshot('different window'));
  const reopened=createHistoryRecovery(storage,'reopened');
  assert.equal(reopened.list('cv').length,2);
  assert.equal(reopened.list('cv.other').length,1);
  const observed=reopened.list('cv');
  const newest=one.stage('cv',snapshot('new change after review'));
  reopened.discard('cv',observed);
  assert.equal(reopened.list('cv').length,1);
  assert.equal(reopened.list('cv')[0].entry.ticket,newest);
  assert.equal(reopened.list('cv.other').length,1);
  one.confirm('cv',newer);
  assert.equal(reopened.list('cv').length,1);
  one.confirm('cv',newest);
  assert.equal(reopened.list('cv').length,0);
  assert.equal(reopened.list('cv.other').length,1);
  assert.throws(()=>createHistoryRecovery({...storage,setItem(){throw Error('quota');}},'full').stage('cv',snapshot('unsaved')),/quota/);
}

{
  const {createHistoryBrowsePanel}=await import('../elementera-mcp/deploy-pages/public/features/chat/history-browse-panel.js');
  let reads=0,turnReads=0,signal;
  const p=createHistoryBrowsePanel({documentRef:document,readerFactory:id=>{
    assert.equal(id,'conversation-1');
    return {page:async opts=>{reads++;signal=opts.signal;return {history_revision:'a'.repeat(64),total_turns:1,next_before:null,turns:[{position:0,byte_length:10,turn_id:'t'}]};},turn:async()=>{turnReads++;return {user:{variants:[{content:'<img src=x onerror=alert(1)>'}]},assistant:{variantsByUserVariant:{0:[{content:'reply'}]}}};}};
  }});
  await p.open('conversation-1','Fixture');
  const dlg=document.querySelector('.history-browse-panel');assert.ok(dlg);
  assert.equal(reads,1);assert.equal(turnReads,0);
  dlg.querySelector('.rikka-preview-rows button').click();
  await Promise.resolve();await Promise.resolve();
  assert.equal(turnReads,1);assert.ok(dlg.textContent.includes('<img src=x onerror=alert(1)>'));assert.equal(dlg.querySelector('img'),null);
  p.close();assert.equal(signal.aborted,true);assert.equal(document.querySelector('.history-browse-panel'),null);
}
