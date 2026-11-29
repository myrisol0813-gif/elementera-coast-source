import assert from 'node:assert/strict';
import { createConversation } from '../functions/chat-store.js';
import { assembleCleanContext } from '../functions/context-assemble-clean.js';
import { registerMailboxVisitor } from '../functions/mailbox-service.js';
import { writeSoil } from '../functions/memory-store.js';
import { RoomAccessError, roomAccess } from '../functions/surface-access-rules.js';
import { createWorldbookEntry } from '../functions/worldbook.js';
import { D1Database } from './d1-helper.mjs';

const db = new D1Database();
const env = { COAST_CHAT_DB: db, COAST_SESSION_SECRET: 'room-access-secret-'.repeat(5) };
const main = await createConversation(db, 'Owner private', 'main');
const radio = await createConversation(db, '共通聊天室测试', 'radio');
const lighthouse = await createConversation(db, 'MCP 对话区测试', 'lighthouse');
assert.equal(main.room_type, 'main');
assert.equal(radio.room_type, 'radio');
assert.equal(lighthouse.room_type, 'lighthouse');

await writeSoil(db, main.id, { current_text: 'OWNER_MAIN_SOIL_SECRET' });
await writeSoil(db, radio.id, { current_text: '共通聊天室自己的讨论纸条。', hand_seeds: [{ name: '聊天室种', life_core: '只沿着这个 conversation 行走。' }], do_not_repeat: '', pocket_candidates: [] });
await writeSoil(db, lighthouse.id, { current_text: 'MCP 对话区自己的低频纸条。', hand_seeds: [], do_not_repeat: '', pocket_candidates: [] });

const ownerAccess = [roomAccess('main_chat'), roomAccess('radio'), roomAccess('lighthouse')];
assert.deepEqual(ownerAccess.map((access) => access.surface), ['main_chat', 'radio', 'lighthouse']);
for (const access of ownerAccess) {
  assert.equal(access.soil, 'conversation');
  assert.equal(access.memory, 'conversation_and_global');
  assert.deepEqual(access.modelVisibleTools, [
    'web.independent_search', 'web.independent_read',
    'daily.create_moment', 'daily.create_diary', 'daily.moment_comment', 'daily.moment_like',
    'dogtalk.read', 'vault.search', 'vault.read', 'memory.search', 'memory.write_candidate', 'memory.global_excerpt_propose', 'memory.user_portrait_propose',
    'cross_window.search', 'cross_window.keyword_search', 'cross_window.read_messages', 'cross_window.read_recent',
    'calendar.list', 'calendar.create', 'calendar.update', 'calendar.delete',
    'library.books', 'library.read', 'library.notes', 'library.write', 'voice.create',
    ...(access.surface==='main_chat'?['dream.readback','daily.moments.list','daily.diaries.list','worldbook.list']:[]),
  ]);
  assert.deepEqual(access.backendTools, ['web.independent_search', 'web.independent_read', 'daily.*', 'dogtalk.*', 'memory.*', 'cross_window.*', 'calendar.*', 'library.*', 'voice.create', 'vault.*', ...(access.surface==='main_chat'?['dream.readback','worldbook.list']:[])]);
}
for (const access of ownerAccess.slice(1)) {
  assert.deepEqual(access.backendTools, ownerAccess[0].backendTools.filter(k=>!['dream.readback','worldbook.list'].includes(k)), 'only main chat may read autonomous history');
  assert.deepEqual(access.modelVisibleTools, ownerAccess[0].modelVisibleTools.filter(k=>!['dream.readback','daily.moments.list','daily.diaries.list','worldbook.list'].includes(k)), 'only main chat may expose autonomous history');
  assert.equal(access.soil, ownerAccess[0].soil);
  assert.equal(access.memory, ownerAccess[0].memory);
}

for (const [surface, conversation, expected, forbidden] of [
  ['main_chat', main, 'OWNER_MAIN_SOIL_SECRET', '共通聊天室自己的'],
  ['radio', radio, '共通聊天室自己的', 'MCP 对话区自己的'],
  ['lighthouse', lighthouse, 'MCP 对话区自己的', '共通聊天室自己的'],
]) {
  const lastUser = { role: 'user', content: `继续${expected}的内容。` };
  const assembled = await assembleCleanContext(env, { surface, conversationId: conversation.id, messages: [lastUser], lastUser, permission: 'owner', preview: true });
  const text = assembled.modelMessages.map((item) => item.content).join('\n');
  assert.match(text, new RegExp(expected));
  assert.doesNotMatch(text, new RegExp(forbidden));
  if (surface !== 'main_chat') assert.doesNotMatch(text, /OWNER_MAIN_SOIL_SECRET/);
  const functionToolNames = assembled.tools
    .filter((tool) => tool.type === 'function')
    .map((tool) => tool.function.name)
    .sort();
  for (const required of ['create_diary', 'create_moment', 'global_excerpt_propose', 'user_portrait_propose', 'memory_search', 'memory_write_candidate', 'moment_comment', 'moment_like', 'read_mystic_dogtalk']) {
    assert.ok(functionToolNames.includes(required), `${surface} lost required owner tool ${required}`);
  }
  assert.ok(!functionToolNames.includes('dream_readback'),'readback defaults off');
  for(const name of ['list_daily_moments','list_daily_diaries','worldbook_list']) assert.ok(!functionToolNames.includes(name),`${surface} must not expose wake-only reader ${name}`);
  assert.ok(functionToolNames.includes('calendar_list'), `${surface} lost owner calendar tool`);
  assert.ok(functionToolNames.includes('library_read'), `${surface} lost owner reader tool`);
  assert.equal(
    assembled.tools.some((tool) => tool.type === 'openrouter:web_search'),
    surface === 'main_chat' || surface === 'radio',
    `${surface} web search exposure drifted`,
  );
}

const modelDecidesUser = { role: 'user', content: '如果需要，可以去别的窗口取一点信。' };
const modelDecidesContext = await assembleCleanContext(env, {
  surface: 'main_chat',
  conversationId: main.id,
  messages: [modelDecidesUser],
  lastUser: modelDecidesUser,
  permission: 'owner',
  preview: true,
  crossWindow: { mode: 'model_decides' },
});
const modelDecidesNames = modelDecidesContext.tools
  .filter((tool) => tool.type === 'function')
  .map((tool) => tool.function.name);
for (const required of [
  'create_diary',
  'create_moment',
  'cross_window_read_messages',
  'cross_window_read_recent',
  'cross_window_search',
  'global_excerpt_propose',
  'memory_search',
  'memory_write_candidate',
  'moment_comment',
  'moment_like',
  'read_mystic_dogtalk',
]) {
  assert.ok(modelDecidesNames.includes(required), `model-decides lost required tool ${required}`);
}
assert.equal(modelDecidesNames.includes('cross_window_keyword_search'), false, 'model-decides must not receive local keyword search');
assert.ok(modelDecidesContext.tools.some((tool) => tool.type === 'openrouter:web_search'));

const keywordUser = { role: 'user', content: '只翻应用里的历史消息关键词，不要搜索互联网。' };
const keywordContext = await assembleCleanContext(env, {
  surface: 'main_chat',
  conversationId: main.id,
  messages: [keywordUser],
  lastUser: keywordUser,
  permission: 'owner',
  preview: true,
  crossWindow: { mode: 'keyword' },
});
const keywordNames = keywordContext.tools
  .filter((tool) => tool.type === 'function')
  .map((tool) => tool.function.name);
assert.deepEqual(
  keywordNames.filter((name) => name.startsWith('cross_window_')).sort(),
  ['cross_window_keyword_search', 'cross_window_read_messages'],
);
assert.equal(keywordContext.tools.some((tool) => tool.type === 'openrouter:web_search'), false, 'keyword mode must not expose web search');

assert.throws(() => roomAccess('main_chat', { permission: 'visitor' }), (error) => error instanceof RoomAccessError && error.type === 'surface_forbidden');
assert.throws(() => roomAccess('mailbox_visitor', { permission: 'visitor' }), (error) => error instanceof RoomAccessError && error.type === 'visitor_id_required');
assert.throws(() => roomAccess('', { permission: 'owner' }), (error) => error instanceof RoomAccessError && error.type === 'surface_required');

await createWorldbookEntry(db, { title: '访客安全词', content: '只是当前访客可用的词典纸条。', keywords: ['同一发音'], scope: 'visitor', visitor_safe: true, priority: 300 });
await createWorldbookEntry(db, { title: 'Owner 私密词', content: 'OWNER_WORLDBOOK_SECRET', keywords: ['同一发音'], scope: 'owner', visitor_safe: false, priority: 400 });
const visitorA = await registerMailboxVisitor(db, env, { display_name: '访客甲', passphrase: '甲-独立暗号', allow_memory: true });
const visitorB = await registerMailboxVisitor(db, env, { display_name: '访客乙', passphrase: '乙-独立暗号', allow_memory: true });
const notebookTime = new Date().toISOString();
for (const row of [
  ['visitor-a-relevant', visitorA.id, '同一发音的纸条', 'VISITOR_A_NOTEBOOK_MATCH', '只属于甲的相关记事。'],
  ['visitor-a-unrelated', visitorA.id, '完全无关的收藏', 'VISITOR_A_UNRELATED_NOTEBOOK', '不应因为同属一人就每轮全部倾倒。'],
  ['visitor-b-secret', visitorB.id, '同一发音的乙纸条', 'VISITOR_B_NOTEBOOK_SECRET', '不得进入甲的上下文。'],
]) {
  db.database.prepare(`INSERT INTO visitor_notebook_entries (id, visitor_id, title, life_core, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(...row, notebookTime, notebookTime);
}
db.database.prepare('UPDATE mailbox_thought_soils SET current_text = ? WHERE visitor_id = ?').run('VISITOR_A_SOIL_ONLY', visitorA.id);
db.database.prepare('UPDATE mailbox_thought_soils SET current_text = ? WHERE visitor_id = ?').run('VISITOR_B_SOIL_SECRET', visitorB.id);

const visitorInput = { role: 'user', content: '同一发音，继续我自己的信。' };
const visitorContext = await assembleCleanContext(env, { surface: 'mailbox_visitor', conversationId: `mailbox:${visitorA.id}`, visitorId: visitorA.id, messages: [visitorInput], lastUser: visitorInput, permission: 'visitor', preview: true });
const visitorText = visitorContext.modelMessages.map((item) => item.content).join('\n');
assert.match(visitorText, /VISITOR_A_SOIL_ONLY/);
assert.match(visitorText, /访客安全词/);
assert.match(visitorText, /VISITOR_A_NOTEBOOK_MATCH/);
assert.doesNotMatch(visitorText, /VISITOR_A_UNRELATED_NOTEBOOK|VISITOR_B_NOTEBOOK_SECRET|VISITOR_B_SOIL_SECRET|OWNER_MAIN_SOIL_SECRET|OWNER_WORLDBOOK_SECRET/);
assert.deepEqual(visitorContext.tools, []);
assert.equal(Object.hasOwn(visitorContext, 'desk_slip'), false);

console.log('room-access: ok');
// Independent networking remains opt-in and uses the same privacy boundary as hosted search.
const networkEnv={...env,COAST_INDEPENDENT_WEB_ENABLED:'true',TAVILY_API_KEY:'fixture-not-a-real-key'};
for(const [surface,conversation,mode,expected] of [['main_chat',main,'off',true],['radio',radio,'off',true],['lighthouse',lighthouse,'off',false],['main_chat',main,'keyword',false]]){
  const input={role:'user',content:'public fixture'};
  const a=await assembleCleanContext(networkEnv,{surface,conversationId:conversation.id,messages:[input],lastUser:input,permission:'owner',preview:true,crossWindow:{mode}});
  assert.equal(a.tools.some(t=>t.function?.name==='independent_web_search'),expected);
  assert.equal(a.tools.some(t=>t.function?.name==='independent_web_read'),expected);
  if(expected)assert.equal(a.tools.some(t=>t.type==='openrouter:web_search'),false);
  assert.doesNotMatch(JSON.stringify(a.deskSlip()),/fixture-not-a-real-key/);
}


 // Foundations: MCP room history must not evict old turns on append.
{
  const {readConversationState,writeConversationState}=await import('../functions/chat-store.js');
  const {appendRoomMessage}=await import('../functions/room-conversation-service.js');
  const retentionRoom=await createConversation(db,'Retention fixture','lighthouse');
  const initial=await readConversationState(db,retentionRoom.id);
  initial.turns=Array.from({length:120},(_,i)=>({
    id:'room-retention-'+i,
    user:{active:0,variants:[{id:'room-user-'+i,content:'fixture '+i}]},
    assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[]}}
  }));
  await writeConversationState(db,retentionRoom.id,initial);
  await appendRoomMessage(db,'lighthouse',{conversation_id:retentionRoom.id,body:'new message',tool_call_id:'room-new-fixture'});
  const result=await readConversationState(db,retentionRoom.id);
  assert.equal(result.turns.length,121);
  assert.equal(result.turns[0].id,'room-retention-0');
  assert.equal(result.turns[119].id,'room-retention-119');
  assert.equal(result.turns[120].user.variants[0].content,'new message');
}


 // Compare the editing baseline, not a snapshot read after the request arrives.
{
  const {readConversationState,writeConversationState}=await import('../functions/chat-store.js');
  const cv=await createConversation(db,'Concurrent fixture','main');
  const first=await readConversationState(db,cv.id,{withRevision:true});
  const second=await readConversationState(db,cv.id,{withRevision:true});
  assert.equal(first.revision,second.revision);
  const makeTurn=id=>({id,user:{variants:[{id:'user-'+id,content:id}]},assistant:{variantsByUserVariant:{0:[]}}});
  first.state.turns.push(makeTurn('first'));
  second.state.turns.push(makeTurn('second'));
  await writeConversationState(db,cv.id,first.state,{baseRevision:first.revision});
  await assert.rejects(()=>writeConversationState(db,cv.id,second.state,{baseRevision:second.revision}),e=>e.type==='history_changed'&&e.status===409);
  const fresh=await readConversationState(db,cv.id,{withRevision:true});
  assert.notEqual(fresh.revision,first.revision);
  assert.deepEqual(fresh.state.turns.map(t=>t.id),['first']);
  fresh.state.turns.push(makeTurn('second'));
  await writeConversationState(db,cv.id,fresh.state,{baseRevision:fresh.revision});
  assert.deepEqual((await readConversationState(db,cv.id)).turns.map(t=>t.id),['first','second']);
}


 // Landing completion may arrive after another device has saved a new turn.
{
  const {readConversationState,writeConversationState,writeLandingExchange,readLandingStatus}=await import('../functions/chat-store.js');
  const cv=await createConversation(db,'Concurrent landing fixture','main');
  const stale=await readConversationState(db,cv.id);
  const fresh=await readConversationState(db,cv.id,{withRevision:true});
  fresh.state.turns.push({id:'concurrent-landing-turn',user:{variants:[{id:'concurrent-landing-user',content:'keep me'}]}});
  await writeConversationState(db,cv.id,fresh.state,{baseRevision:fresh.revision});
  const result=await writeLandingExchange(db,cv.id,{state:stale,model_id:'fixture/model',letter_text:'hello',letter_hash:'fixture-hash',assistant_text:'reply'});
  const saved=await readConversationState(db,cv.id);
  assert.equal(saved.turns.length,2);
  assert.equal(result.revision,(await readConversationState(db,cv.id,{withRevision:true})).revision);
  assert.equal(saved.turns[0].id,'concurrent-landing-turn');
  assert.equal(saved.turns[1].assistant.variantsByUserVariant['0'][0].id,result.assistant.id);
  assert.equal((await readLandingStatus(db,cv.id,'fixture/model')).assistant_turn_id,saved.turns[1].id);
  // Inject a competing write immediately before the landing batch. A failed
  // comparison must not leave an orphan delivery record.
  const originalBatch=db.batch.bind(db);
  db.batch=async statements=>{
    db.batch=originalBatch;
    const current=await readConversationState(db,cv.id,{withRevision:true});
    current.state.turns.push({id:'race-winner',user:{variants:[{id:'race-user',content:'winner'}]}});
    await writeConversationState(db,cv.id,current.state,{baseRevision:current.revision});
    return originalBatch(statements);
  };
  try{
    await assert.rejects(()=>writeLandingExchange(db,cv.id,{state:saved,model_id:'fixture/race',letter_text:'race',letter_hash:'race-hash',assistant_text:'not committed'}),e=>e.type==='history_changed');
  }finally{db.batch=originalBatch;}
  assert.equal((await readLandingStatus(db,cv.id,'fixture/race')).sent,false);
  assert.equal((await readConversationState(db,cv.id)).turns.at(-1).id,'race-winner');
}

{
  const {readFile}=await import('node:fs/promises');
  const {routeChatApi}=await import('../functions/chat-router.js');
  const {readConversationState}=await import('../functions/chat-store.js');
  const f=JSON.parse(await readFile(new URL('./fixtures/history-contract-v1.json',import.meta.url),'utf8'));
  const store=new D1Database(),env={COAST_CHAT_DB:store};
  const cv=await createConversation(store,'Shared history HTTP contract','main');
  const url='https://coast.test/api/chat/history?conversation_id='+encodeURIComponent(cv.id);
  const call=async(method='GET',revision=null,payload=null)=>{
    const headers={'Origin':'https://coast.test'};
    if(revision!==null)headers['X-Coast-Base-Revision']=revision;
    if(payload!==null)headers['Content-Type']='application/json';
    const response=await routeChatApi(new Request(url,{method,headers,...(payload!==null?{body:JSON.stringify(payload)}:{})}),env);
    return {status:response.status,body:await response.json()};
  };
  const a=await call(),b=await call();
  assert.equal(a.status,200);assert.equal(b.status,200);
  const base=a.body.history_revision;
  assert.match(base,/^[a-f0-9]{64}$/);
  assert.equal(b.body.history.history_revision,base);
  const turns=Array.from({length:f.turn_count},(_,i)=>({
    id:'fixture-turn-'+i,
    user:{active:f.expected.active_user,variants:f.user_variants.map((content,j)=>({id:'fixture-u-'+i+'-'+j,content,created_at:f.updated_at}))},
    assistant:{activeByUserVariant:{0:0,1:f.expected.active_assistant},variantsByUserVariant:Object.fromEntries(f.assistant_variants.map((content,j)=>[String(j),[{id:'fixture-a-'+i+'-'+j,content,created_at:f.updated_at}]]))}
  }));
  const put=await call('PUT',base,{version:f.history_version,updated_at:f.updated_at,turns});
  assert.equal(put.status,200,JSON.stringify(put.body.error));
  const fresh=await call();
  assert.equal(fresh.status,200);
  assert.notEqual(fresh.body.history_revision,base);
  assert.equal(put.body.history_revision,fresh.body.history_revision);
  assert.equal(fresh.body.history.history_revision,fresh.body.history_revision);
  const saved=fresh.body.history;
  assert.equal(saved.turns.length,f.turn_count);
  assert.equal(saved.turns[0].id,f.expected.first_turn);assert.equal(saved.turns.at(-1).id,f.expected.last_turn);
  let count=0;
  for(const [i,t] of saved.turns.entries()){
    assert.equal(t.id,turns[i].id);assert.equal(t.user.active,f.expected.active_user);
    assert.deepEqual(t.user.variants.map(v=>v.content),f.user_variants);
    assert.deepEqual(t.user.variants.map(v=>v.id),turns[i].user.variants.map(v=>v.id));
    for(const [j,content] of f.assistant_variants.entries()){
      const v=t.assistant.variantsByUserVariant[String(j)];
      assert.equal(v.length,1);assert.equal(v[0].id,'fixture-a-'+i+'-'+j);assert.equal(v[0].content,content);
      count+=v.length;
    }
    count+=t.user.variants.length;
  }
  assert.equal(count,f.expected.message_count);
  const stale=await call('PUT',base,{turns:[]});
  assert.equal(stale.status,f.expected.stale_write_status);assert.equal(stale.body.error.type,'history_changed');
  assert.deepEqual((await call()).body.history,saved);
  const stored=await readConversationState(store,cv.id,{withRevision:true});
  assert.equal(stored.revision,fresh.body.history_revision);
  assert.equal(stored.state.turns.length,f.turn_count);
  assert.equal(Object.hasOwn(stored.state,'history_revision'),false);

  // Same authenticated history route, additive versioned transport views.
  const view=async(q)=>routeChatApi(new Request(url+'&'+new URLSearchParams(q)),env);
  const pages=[];let before=null,firstPage;
  do{
    const response=await view({view:'page',limit:'100',...(before===null?{}:{before:String(before),revision:fresh.body.history_revision})});
    assert.equal(response.status,200);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    const p=await response.json();firstPage??=p;
    assert.equal(p.history_revision,fresh.body.history_revision);
    assert.equal(p.total_turns,f.turn_count);pages.unshift(...p.turns);before=p.next_before;
  }while(before!==null);
  assert.equal(pages.length,f.turn_count);assert.deepEqual(pages.map(t=>t.turn_id),turns.map(t=>t.id));
  const {digestBytes}=await import('../functions/coast-archive-v2-chunks.js');
  const selected=pages.at(-1),q={revision:fresh.body.history_revision,turn_id:selected.turn_id};
  const manifestResponse=await view({...q,view:'manifest'});assert.equal(manifestResponse.status,200);
  const manifest=await manifestResponse.json();
  assert.equal(manifest.sha256,selected.sha256);
  const rebuilt=new Uint8Array(manifest.byte_length);
  for(let i=0;i<manifest.part_hashes.length;i++){
    const part=await view({...q,view:'part',part_index:String(i)});
    assert.equal(part.status,200);assert.match(part.headers.get('Cache-Control'),/no-store/);
    const bytes=new Uint8Array(await part.arrayBuffer());
    assert.ok(bytes.length<=manifest.part_bytes);
    assert.equal(await digestBytes(bytes),manifest.part_hashes[i]);
    rebuilt.set(bytes,i*manifest.part_bytes);
  }
  assert.equal(await digestBytes(rebuilt),manifest.sha256);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(rebuilt)),saved.turns.at(-1));
  assert.equal((await view({view:'page',before:'100'})).status,400);
  assert.equal((await view({...q,view:'part',part_index:'-1'})).status,400);
  assert.equal((await view({...q,view:'manifest',turn_id:'missing'})).status,404);
  assert.equal((await view({...q,view:'manifest',revision:base})).status,409);
  assert.equal((await view({view:'unknown'})).status,400);
  assert.deepEqual((await call()).body.history,saved);

  // Actual client reader against the actual history route, with transport faults.
  const {createSegmentedHistoryReader}=await import('../elementera-mcp/deploy-pages/public/features/chat/history-segment-reader.js');
  const clientFetch=(path,opts)=>routeChatApi(new Request('https://coast.test'+path,opts),env);
  const reader=createSegmentedHistoryReader(cv.id,{fetcher:clientFetch});
  const cp=await reader.page({limit:2});
  assert.equal(cp.read_only,true);assert.equal(cp.complete,false);
  assert.deepEqual(cp.turns.map(t=>t.turn_id),turns.slice(-2).map(t=>t.id));
  const previous=await reader.page({revision:cp.history_revision,before:cp.next_before,limit:2});
  assert.equal(previous.turns.at(-1).position,cp.turns[0].position-1);
  assert.deepEqual(await reader.turn(cp.turns.at(-1),cp.history_revision),saved.turns.at(-1));
  const corrupted=createSegmentedHistoryReader(cv.id,{fetcher:async(path,opts)=>{
    const r=await clientFetch(path,opts);
    if(!path.includes('view=part'))return r;
    const data=new Uint8Array(await r.arrayBuffer());data[0]^=1;
    return new Response(data,{headers:r.headers,status:r.status});
  }});
  await assert.rejects(()=>corrupted.turn(cp.turns.at(-1),cp.history_revision),e=>e.type==='history_integrity_failed');
  const wrongRevision=createSegmentedHistoryReader(cv.id,{fetcher:async(path,opts)=>{
    const r=await clientFetch(path,opts);
    if(!path.includes('view=part'))return r;
    const headers=new Headers(r.headers);headers.set('X-Coast-History-Revision','0'.repeat(64));
    return new Response(await r.arrayBuffer(),{headers,status:r.status});
  }});
  await assert.rejects(()=>wrongRevision.turn(cp.turns.at(-1),cp.history_revision),e=>e.type==='history_integrity_failed');
  const cancel=new AbortController();cancel.abort();
  await assert.rejects(()=>reader.page({signal:cancel.signal}),e=>e.name==='AbortError');
  const update=await call('PUT',cp.history_revision,{...saved,turns:[...saved.turns,{id:'after-client-read',user:{variants:[{id:'after-client-user',content:'new'}]}}]});
  assert.equal(update.status,200);
  await assert.rejects(()=>reader.turn(cp.turns.at(-1),cp.history_revision),e=>e.type==='history_changed'&&e.status===409);

  // Server-side write boundary must fail closed even if a client ignores its own read-only guard.
  const beforeRejected=(await call()).body;
  const freshRevision=beforeRejected.history_revision;
  const pageProjection=await (await view({view:'page',limit:'2'})).json();
  assert.equal(pageProjection.read_only,true);assert.equal(pageProjection.complete,false);
  const manifestProjection=await (await view({view:'manifest',revision:freshRevision,turn_id:pageProjection.turns.at(-1).turn_id})).json();
  assert.equal(manifestProjection.read_only,true);assert.equal(manifestProjection.complete,false);
  for(const invalid of [pageProjection,{history:pageProjection},manifestProjection,
    {history:{turns:[],complete:false}}, {turns:pageProjection.turns}, {},
    {turns:[],read_only:true},{history:{turns:[]},metadata_only:true}]){
    const rejected=await call('PUT',freshRevision,invalid);
    assert.equal(rejected.status,409);assert.equal(rejected.body.error.type,'history_partial');
    assert.deepEqual((await call()).body,beforeRejected);
  }
  const illegalView=await routeChatApi(new Request(url+'&view=page',{method:'PUT',headers:{Origin:'https://coast.test','Content-Type':'application/json','X-Coast-Base-Revision':freshRevision},body:JSON.stringify({turns:[]})}),env);
  assert.equal(illegalView.status,405);assert.deepEqual((await call()).body,beforeRejected);
  const {writeConversationState}=await import('../functions/chat-store.js');
  await assert.rejects(()=>writeConversationState(store,cv.id,pageProjection,{baseRevision:freshRevision}),e=>e.type==='history_partial');
  assert.deepEqual((await call()).body,beforeRejected);

  const opCall=async(input)=>routeChatApi(new Request(url+'&operation=turn',{method:'POST',headers:{Origin:'https://coast.test','Content-Type':'application/json'},body:JSON.stringify(input)}),env);
  const opTurn={id:'op-turn',user:{active:0,variants:[{id:'op-user',content:'append 🌊'}]},assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[]}}};
  const input={operation_id:'op-append',base_revision:freshRevision,kind:'append',turn_id:opTurn.id,turn:opTurn};
  const response=await opCall(input);assert.equal(response.status,200);
  const appended=await response.json();assert.equal(appended.replayed,false);
  const afterAppend=(await call()).body;assert.equal(afterAppend.history.turns.length,beforeRejected.history.turns.length+1);
  assert.equal(afterAppend.history_revision,appended.history_revision);
  const replay=await (await opCall(input)).json();assert.equal(replay.replayed,true);assert.equal(replay.history_revision,appended.history_revision);
  assert.deepEqual((await call()).body,afterAppend);
  assert.equal((await opCall({...input,turn:{...opTurn,user:{variants:[{id:'op-user',content:'changed'}]}}})).status,409);
  const conflict=await opCall({...input,operation_id:'stale-op',turn_id:'different',turn:{...opTurn,id:'different'}});
  assert.equal(conflict.status,409);
  const replacement={operation_id:'op-replace',base_revision:appended.history_revision,kind:'replace',turn_id:opTurn.id,turn:{...opTurn,user:{variants:[{id:'op-user',content:'edited'}]}}};
  const replaced=await opCall(replacement);assert.equal(replaced.status,200);
  const rr=await replaced.json();assert.equal((await call()).body.history.turns.at(-1).user.variants[0].content,'edited');
  const badIdentity=await opCall({...replacement,operation_id:'bad-id',base_revision:rr.history_revision,turn:{...opTurn,user:{variants:[{id:'fixture-u-0-0',content:'collision'}]}}});
  assert.equal(badIdentity.status,409);
  const removed=await opCall({operation_id:'op-delete',base_revision:rr.history_revision,kind:'delete',turn_id:opTurn.id});assert.equal(removed.status,200);
  assert.deepEqual((await call()).body.history.turns,beforeRejected.history.turns);
  const delayed=await (await opCall(input)).json();assert.equal(delayed.replayed,true);assert.equal(delayed.history_revision,appended.history_revision);
  assert.equal((await call()).body.history.turns.some(t=>t.id===opTurn.id),false);




}
