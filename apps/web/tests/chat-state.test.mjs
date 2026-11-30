import assert from 'node:assert/strict';
import {
  activeBranch,
  appendAssistantVariant,
  appendTurn,
  createState,
  deleteActiveAssistantVariant,
  deleteActiveUserVariant,
  editUserVariant,
  switchVariant,
  toggleAssistantReaction,
  normalizeState,
  updateAssistantVariant,
} from '../elementera-mcp/deploy-pages/public/features/chat-state.js';

let state = createState();
let result = appendTurn(state, 'a1', {
  dogtalk_snapshot_id: 'dogtalk-snapshot-turn-a1',
});
state = result.state;
const turnId = result.turn.id;
assert.equal(
  activeBranch(state.turns[0]).user.dogtalk_snapshot_id,
  'dogtalk-snapshot-turn-a1',
);
assert.deepEqual(
  activeBranch(state.turns[0]).user.attachments || [],
  [],
  'ordinary text turns do not invent attachments',
);

const attachmentState = appendTurn(createState(), '', {
  attachments: [{
    id: 'att-1',
    type: 'image',
    name: 'coast.png',
    mime: 'image/png',
    size: 321,
    storage_key: 'chat-attachment:att-1',
    created_at: '2026-09-15T12:00:00.000Z',
  }],
  message_source: 'owner_web',
  display_author: '屋主',
});
assert.equal(activeBranch(attachmentState.state.turns[0]).user.content, '');
assert.deepEqual(activeBranch(attachmentState.state.turns[0]).user.attachments, [{
  id: 'att-1',
  type: 'image',
  name: 'coast.png',
  mime: 'image/png',
  size: 321,
  storage_key: 'chat-attachment:att-1',
  created_at: '2026-09-15T12:00:00.000Z',
}]);

state = appendAssistantVariant(state, turnId, { content: 'answer-a1-1' }).state;
state = appendAssistantVariant(state, turnId, { content: 'answer-a1-2' }).state;
assert.equal(activeBranch(state.turns[0]).assistant.content, 'answer-a1-2');

state = switchVariant(state, turnId, 'assistant', 'previous');
assert.equal(activeBranch(state.turns[0]).assistant.content, 'answer-a1-1');
state = toggleAssistantReaction(state, turnId, 'liked');
state = toggleAssistantReaction(state, turnId, 'favorite');
assert.equal(activeBranch(state.turns[0]).assistant.liked, true);
assert.equal(activeBranch(state.turns[0]).assistant.favorite, true);

result = editUserVariant(state, turnId, 'a1 edited');
state = result.state;
state = appendAssistantVariant(state, turnId, { content: 'answer-edited' }).state;
assert.equal(state.turns[0].user.variants.length, 2);
assert.equal(activeBranch(state.turns[0]).assistant.content, 'answer-edited');

state = switchVariant(state, turnId, 'user', 'previous');
assert.equal(activeBranch(state.turns[0]).user.content, 'a1');
assert.equal(activeBranch(state.turns[0]).assistants.length, 2);

state = deleteActiveAssistantVariant(state, turnId);
assert.equal(activeBranch(state.turns[0]).assistants.length, 1);
assert.equal(activeBranch(state.turns[0]).assistant.content, 'answer-a1-2');

state = deleteActiveUserVariant(state, turnId);
assert.equal(state.turns[0].user.variants.length, 1);
assert.equal(activeBranch(state.turns[0]).user.content, 'a1 edited');
assert.equal(activeBranch(state.turns[0]).assistant.content, 'answer-edited');

state = deleteActiveUserVariant(state, turnId);
assert.equal(state.turns.length, 0);

const landing = normalizeState({
  turns: [{
    id: 'landing-turn',
    turn_type: 'landing',
    model_id: 'openai/gpt-4.1-nano',
    user: { active: 0, variants: [{ id: 'landing-user', content: 'hidden letter', hidden: true, input_type: 'landing_letter' }] },
    assistant: { activeByUserVariant: { 0: 0 }, variantsByUserVariant: { 0: [{
      id: 'landing-assistant',
      content: 'I read it.',
      model_id: 'openai/gpt-4.1-nano',
      usage: { prompt_tokens: 700, completion_tokens: 12, total_tokens: 712 },
      finish_reason: 'length',
      generation_source: 'landing',
    }] } },
  }],
});
assert.equal(landing.turns[0].turn_type, 'landing');
assert.equal(activeBranch(landing.turns[0]).user.hidden, true);
assert.equal(activeBranch(landing.turns[0]).user.input_type, 'landing_letter');
assert.equal(activeBranch(landing.turns[0]).assistant.content, 'I read it.');
assert.equal(activeBranch(landing.turns[0]).assistant.model_id, 'openai/gpt-4.1-nano');
assert.deepEqual(activeBranch(landing.turns[0]).assistant.usage, { prompt_tokens: 700, completion_tokens: 12, total_tokens: 712 });
assert.equal(activeBranch(landing.turns[0]).assistant.finish_reason, 'length');
assert.equal(activeBranch(landing.turns[0]).assistant.generation_source, 'landing');

const legacy = normalizeState({
  turns: [{
    id: 'legacy-turn',
    user: { active: 0, variants: [{ id: 'legacy-user', content: 'old' }] },
    assistant: { activeByUserVariant: { 0: 0 }, variantsByUserVariant: { 0: [{ id: 'legacy-assistant', content: 'old reply' }] } },
  }],
});
const legacyAssistant = activeBranch(legacy.turns[0]).assistant;
assert.equal(legacyAssistant.content, 'old reply');
assert.equal('model_id' in legacyAssistant, false, 'legacy messages must not be backfilled with model metadata');
assert.equal('usage' in legacyAssistant, false, 'legacy messages must not get estimated usage');

const incompleteUsage = normalizeState({
  turns: [{
    id: 'usage-turn',
    user: { active: 0, variants: [{ id: 'usage-user', content: 'usage' }] },
    assistant: { activeByUserVariant: { 0: 0 }, variantsByUserVariant: { 0: [{
      id: 'usage-assistant',
      content: 'reply',
      model_id: 'openai/gpt-5.5',
      usage: { total_tokens: 999 },
      finish_reason: 'stop',
      generation_source: 'chat',
    }] } },
  }],
});
assert.equal('usage' in activeBranch(incompleteUsage.turns[0]).assistant, false, 'partial usage must not masquerade as real token metadata');

let streaming = appendTurn(createState(), 'stream this');
const streamingTurnId = streaming.turn.id;
const appended = appendAssistantVariant(streaming.state, streamingTurnId, { content: '正在连接当前模型……' });
streaming = appended.state;
const beforeVariants = activeBranch(streaming.turns[0]).assistants.length;
streaming = updateAssistantVariant(streaming, streamingTurnId, appended.userIndex, appended.assistantIndex, {
  content: '海', model_id: 'openai/gpt-5.5', generation_source: 'chat',
});
streaming = updateAssistantVariant(streaming, streamingTurnId, appended.userIndex, appended.assistantIndex, {
  content: '海岸', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, finish_reason: 'stop',
});
assert.equal(activeBranch(streaming.turns[0]).assistants.length, beforeVariants, 'stream deltas must update one assistant variant');
assert.equal(activeBranch(streaming.turns[0]).assistant.content, '海岸');
assert.equal(activeBranch(streaming.turns[0]).assistant.usage.total_tokens, 12);

const longReply = '很长的自然回复。'.repeat(3000);
let longState = appendTurn(createState(), '请按自己的判断回答。');
longState = appendAssistantVariant(longState.state, longState.turn.id, { content: longReply }).state;
assert.equal(activeBranch(longState.turns[0]).assistant.content, longReply, 'long replies must not be sliced while entering client state');

console.log('chat-state: ok');

const provenance={message_id:'image-assistant',provider:'openrouter',requested_model:'fixture/image:free',prompt:'draw a wolf',cost_usd:0};
const media={id:'generated-image',type:'image',name:'generated.png',mime:'image/png',size:28,storage_key:'chat-attachment:generated-image',created_at:'2026-11-26T00:00:00Z',image_generation:{...provenance,key:'must-not-travel'}};
const generatedState=normalizeState({turns:[{id:'image-turn',user:{variants:[{id:'image-user',content:'draw',attachments:[media]}]},assistant:{variantsByUserVariant:{0:[{id:'image-assistant',content:'',attachments:[media]},{id:'other-assistant',content:'',attachments:[media]}]}}}]});
assert.equal(generatedState.turns[0].user.variants[0].attachments[0].image_generation,undefined);
assert.deepEqual(generatedState.turns[0].assistant.variantsByUserVariant['0'][0].attachments[0].image_generation,provenance);
assert.equal(generatedState.turns[0].assistant.variantsByUserVariant['0'][1].attachments[0].image_generation,undefined);

// A presentation split never changes the number or identity of stored messages.
const {splitReplySegments,plainReplyText,REPLY_SEGMENT_MARKER}=await import('../elementera-mcp/deploy-pages/public/core/dom.js');
const marker=REPLY_SEGMENT_MARKER;
if(splitReplySegments('甲\n\n乙').length!==1)throw Error('ordinary paragraphs split');
if(JSON.stringify(splitReplySegments('甲\n'+marker+'\n乙'))!==JSON.stringify(['甲','乙']))throw Error('explicit split');
if(splitReplySegments('```html\n'+marker+'\n```').length!==1)throw Error('code fence split');
if(plainReplyText('甲\n'+marker+'\n乙')!=='甲\n\n乙')throw Error('copy marker');
if(splitReplySegments('甲\n'+marker.slice(0,8),true)[0]!=='甲')throw Error('partial marker flashed');


 // Foundations: persistent history must not be treated as a context window.
const retentionTurns = Array.from({length:1000}, (_, i) => ({
  id: 'retention-turn-'+i,
  user:{active:0,variants:[{id:'retention-user-'+i,content:'fixture '+i}]},
  assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:'retention-reply-'+i,content:'reply '+i}]}}
}));
const {normalizeState: normalizeServerHistory}=await import('../functions/chat-store.js');
for (const count of [400,401,1000]) {
  const raw={turns:retentionTurns.slice(0,count)};
  for (const normalize of [normalizeState,normalizeServerHistory]) {
    const preserved=normalize(raw);
    assert.deepEqual(preserved.turns.map(t=>t.id),raw.turns.map(t=>t.id),'history IDs must survive normalization');
    assert.deepEqual(preserved.turns.map(t=>t.user.variants[0].content),raw.turns.map(t=>t.user.variants[0].content));
  }
}
const beyondBoundary=appendTurn({turns:retentionTurns.slice(0,400)},'new turn');
assert.equal(beyondBoundary.state.turns.length,401);
assert.equal(beyondBoundary.state.turns[0].id,'retention-turn-0');
let revisions=appendTurn(createState(),'version 0');
const revisionTurnId=revisions.turn.id;
let versionHistory=revisions.state;
for(let i=0;i<50;i++){
  if(i>0)versionHistory=editUserVariant(versionHistory,revisionTurnId,'version '+i).state;
  versionHistory=appendAssistantVariant(versionHistory,revisionTurnId,{content:'reply '+i}).state;
}
for(const normalized of [normalizeState(versionHistory),normalizeServerHistory(versionHistory)]){
  const turn=normalized.turns[0];
  assert.equal(turn.user.variants.length,50);
  for(let i=0;i<50;i++){
    assert.equal(turn.user.variants[i].content,'version '+i);
    assert.equal(turn.assistant.variantsByUserVariant[String(i)][0].content,'reply '+i);
  }
}
let removed=normalizeState(versionHistory);
removed.turns[0].user.active=20;
removed=deleteActiveUserVariant(removed,revisionTurnId);
assert.equal(removed.turns[0].user.variants[20].content,'version 21');
assert.equal(removed.turns[0].assistant.variantsByUserVariant['20'][0].content,'reply 21');
let retries=appendTurn(createState(),'one question');
let retryHistory=retries.state;
for(let i=0;i<50;i++)retryHistory=appendAssistantVariant(retryHistory,retries.turn.id,{content:'alternative '+i}).state;
assert.equal(normalizeState(retryHistory).turns[0].assistant.variantsByUserVariant['0'].length,50);
assert.equal(normalizeServerHistory(retryHistory).turns[0].assistant.variantsByUserVariant['0'][0].content,'alternative 0');


 // The media rebase may adopt only the exact reserved variant's legitimate
 // new original, never unrelated edits, newly appended turns or branch moves.
{
  const {rebaseReservedMedia}=await import('../elementera-mcp/deploy-pages/public/features/chat/chat-media-rebase.js');
  const date='2026-11-29T00:00:00.000Z',mid='media-reply';
  const base=normalizeState({history_revision:'a'.repeat(64),updated_at:date,turns:[{
    id:'media-turn',user:{active:0,variants:[{id:'media-user',content:'draw',created_at:date}]},
    assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:mid,content:'正在连接当前模型……',created_at:date,finish_reason:'image_tool_ready'}]}}
  }]});
  const fresh=structuredClone(base);
  fresh.history_revision='b'.repeat(64);
  const target=fresh.turns[0].assistant.variantsByUserVariant['0'][0];
  target.content='';target.finish_reason='image_saved';
  target.attachments=[{id:'media-original',type:'image',name:'media.png',mime:'image/png',size:28,storage_key:'chat-attachment:media-original',created_at:date,image_generation:{message_id:mid,provider:'openrouter',requested_model:'fixture/image:free',prompt:'draw',cost_usd:0}}];
  const identity={turnId:'media-turn',userId:'media-user',messageId:mid};
  const merged=rebaseReservedMedia(base,fresh,identity);
  assert.equal(merged.history_revision,fresh.history_revision);
  assert.equal(merged.turns[0].assistant.variantsByUserVariant['0'][0].attachments[0].id,'media-original');
  const other=structuredClone(fresh);
  other.turns[0].user.variants[0].content='different question';
  assert.equal(rebaseReservedMedia(base,other,identity),null);
  other.turns[0].user.variants[0].content='draw';
  other.turns.push({id:'new-turn',user:{variants:[{id:'new-user',content:'new message',created_at:date}]},assistant:{variantsByUserVariant:{0:[]}}});
  assert.equal(rebaseReservedMedia(base,other,identity),null);
  assert.equal(rebaseReservedMedia(base,fresh,{...identity,messageId:'wrong'}),null);
  const foreign=structuredClone(fresh);
  foreign.turns[0].assistant.variantsByUserVariant['0'][0].attachments[0].image_generation.message_id='other';
  assert.equal(rebaseReservedMedia(base,foreign,identity),null);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {planHistorySegments,beginHistoryShadow,stageHistoryShadowPart,verifyHistoryShadow,discardHistoryShadow,HISTORY_SEGMENT_BYTES,readHistoryShadowPage,readHistoryShadowTurn}=await import('../functions/chat-history-shadow.js');
  const db=new D1Database();
  const turn=(i,content='文字🌊')=>({id:'turn-'+i,user:{active:1,variants:[{id:'u-'+i+'-0',content:'original'},{id:'u-'+i+'-1',content,attachments:[{id:'att-'+i,name:'原件.png'}]}]},assistant:{activeByUserVariant:{0:0,1:0},variantsByUserVariant:{0:[{id:'a-'+i+'-0',content:'first branch'}],1:[{id:'a-'+i+'-1',content:'edited branch',finish_reason:'stop'}]}},custom_fixture:{retained:true}});
  const state={version:4,updated_at:'2026-01-01T00:00:00Z',turns:Array.from({length:405},(_,i)=>turn(i)),unknown_header:{retained:true}};
  const raw=JSON.stringify(state);
  const plan=await beginHistoryShadow(db,'fixture',raw);
  assert.equal(plan.turns.length,405);assert.equal(plan.message_count,1620);
  assert.equal(JSON.parse(plan.header_json).unknown_header.retained,true);
  await stageHistoryShadowPart(db,'fixture',raw,404,0);
  await stageHistoryShadowPart(db,'fixture',raw,404,0);
  await assert.rejects(()=>verifyHistoryShadow(db,'fixture',raw),/shadow_turn_count_mismatch/);
  await assert.rejects(()=>stageHistoryShadowPart(db,'fixture',JSON.stringify({...state,updated_at:'changed'}),0,0),/shadow_source_changed/);
  for(let i=0;i<404;i++)await stageHistoryShadowPart(db,'fixture',raw,i,0);
  const verified=await verifyHistoryShadow(db,'fixture',raw);
  assert.equal(verified.verified,true);assert.equal(verified.turns,405);assert.equal(verified.publication_pending,true);
  const revision=verified.source_revision;
  let cursor=null;const readIds=[];
  do {
    const page=await readHistoryShadowPage(db,'fixture',{revision,before:cursor,limit:47});
    assert.equal(page.total_turns,405);assert.equal(page.total_messages,1620);
    assert.equal(page.header.unknown_header.retained,true);
    assert.ok(page.turns.length<=47);
    readIds.unshift(...page.turns.map(t=>t.id));cursor=page.next_before;
  } while(cursor!==null);
  assert.deepEqual(readIds,state.turns.map(t=>t.id));
  const direct=await readHistoryShadowTurn(db,'fixture',revision,'turn-404');
  assert.equal(direct.position,404);assert.deepEqual(direct.turn,state.turns[404]);
  await assert.rejects(()=>readHistoryShadowPage(db,'fixture',{revision:'0'.repeat(64)}),/shadow_not_verified_or_changed/);
  await assert.rejects(()=>readHistoryShadowPage(db,'fixture',{revision,limit:101}),/invalid_shadow_page_limit/);
  await assert.rejects(()=>readHistoryShadowPage(db,'fixture',{revision,before:406}),/invalid_shadow_cursor/);
  await stageHistoryShadowPart(db,'fixture',raw,404,0);
  await assert.rejects(()=>readHistoryShadowPage(db,'fixture',{revision}),/shadow_not_verified_or_changed/);
  await verifyHistoryShadow(db,'fixture',raw);

  const stored=db.database.prepare("SELECT data FROM coast_history_shadow_parts WHERE conversation_id='fixture' AND turn_id='turn-404'").get();
  assert.deepEqual(JSON.parse(new TextDecoder().decode(stored.data)),state.turns[404]);
  const bad=new Uint8Array(stored.data);bad[0]^=1;
  db.database.prepare("UPDATE coast_history_shadow_parts SET data=? WHERE conversation_id='fixture' AND turn_id='turn-404'").run(bad);
  await assert.rejects(()=>readHistoryShadowTurn(db,'fixture',revision,'turn-404'),/shadow_part_digest_mismatch/);
  await assert.rejects(()=>verifyHistoryShadow(db,'fixture',raw),/shadow_part_digest_mismatch/);
  await assert.rejects(()=>readHistoryShadowPage(db,'fixture',{revision}),/shadow_not_verified_or_changed/);
  await discardHistoryShadow(db,'fixture');
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_shadow_parts').get().n,0);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
  // The same source bytes are not a generation identity. Rebuild during
  // verification and during a read: neither old operation may return success.
  const small=JSON.stringify({version:4,turns:[turn(0)]});
  const raceId='epoch-fixture';
  const smallPlan=await beginHistoryShadow(db,raceId,small);
  await stageHistoryShadowPart(db,raceId,small,0,0);
  const originalPrepare=db.prepare.bind(db);
  const rebuild=async()=>{
    await discardHistoryShadow(db,raceId);
    await beginHistoryShadow(db,raceId,small);
    await stageHistoryShadowPart(db,raceId,small,0,0);
    await verifyHistoryShadow(db,raceId,small);
  };
  let injected=false;
  db.prepare=sql=>{
    const statement=originalPrepare(sql);
    if(!injected&&sql.startsWith('INSERT INTO coast_history_shadow_verified')){
      const bind=statement.bind.bind(statement);
      statement.bind=(...params)=>{
        const bound=bind(...params),run=bound.run.bind(bound);
        bound.run=async()=>{injected=true;await rebuild();return run();};
        return bound;
      };
    }
    return statement;
  };
  try{
    await assert.rejects(()=>verifyHistoryShadow(db,raceId,small),/shadow_verification_unconfirmed/);
    assert.equal(injected,true);
    assert.equal((await readHistoryShadowPage(db,raceId,{revision:smallPlan.source_revision})).turns.length,1);
  }finally{db.prepare=originalPrepare;}
  injected=false;
  db.prepare=sql=>{
    const statement=originalPrepare(sql);
    if(!injected&&sql.startsWith('SELECT data FROM coast_history_shadow_parts')){
      const bind=statement.bind.bind(statement);
      statement.bind=(...params)=>{
        const bound=bind(...params),first=bound.first.bind(bound);
        bound.first=async()=>{const value=await first();injected=true;await rebuild();return value;};
        return bound;
      };
    }
    return statement;
  };
  try{
    await assert.rejects(()=>readHistoryShadowTurn(db,raceId,smallPlan.source_revision,'turn-0'),/shadow_epoch_changed/);
    assert.equal(injected,true);
  }finally{db.prepare=originalPrepare;}
  await discardHistoryShadow(db,raceId);
  const huge=JSON.stringify({version:4,turns:[turn(0,'潮🌊'.repeat(320000))]});
  assert.ok(new TextEncoder().encode(huge).length>2*1024*1024);
  const bigPlan=await beginHistoryShadow(db,'large-fixture',huge);
  assert.ok(bigPlan.turns[0].parts>8);
  for(let i=bigPlan.turns[0].parts-1;i>=0;i--)await stageHistoryShadowPart(db,'large-fixture',huge,0,i);
  assert.equal((await verifyHistoryShadow(db,'large-fixture',huge)).verified,true);
  assert.ok(db.database.prepare('SELECT MAX(length(data)) AS n FROM coast_history_shadow_parts').get().n<=HISTORY_SEGMENT_BYTES);
  await assert.rejects(()=>planHistorySegments(JSON.stringify({version:4,turns:[turn(0),turn(0)]})),/duplicate_turn_id/);
  await discardHistoryShadow(db,'large-fixture');
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {beginIncrementalRehearsal,stageIncrementalOperation,publishIncrementalOperation,readIncrementalTurn}=await import('../functions/chat-history-incremental.js');
  const {HISTORY_SEGMENT_BYTES}=await import('../functions/chat-history-shadow.js');
  const db=new D1Database(),id='incremental-fixture';
  const turn=(id,text,messageId='u-'+id)=>({id,user:{variants:[{id:messageId,content:text}]},assistant:{variantsByUserVariant:{0:[{id:'a-'+id,content:'reply'}]}}});
  const base=(await beginIncrementalRehearsal(db,id)).revision;
  const first={operationId:'first',baseRevision:base,kind:'append',turnId:'t1',turn:turn('t1','潮🌊'.repeat(330000))};
  const staged=await stageIncrementalOperation(db,id,first,0);
  assert.ok(staged.part_count>8);
  await assert.rejects(()=>publishIncrementalOperation(db,id,'first'),/incremental_parts_incomplete/);
  assert.equal((await beginIncrementalRehearsal(db,id)).revision,base);
  for(let i=1;i<staged.part_count;i++)await stageIncrementalOperation(db,id,first,i);
  await stageIncrementalOperation(db,id,first,0);
  await assert.rejects(()=>stageIncrementalOperation(db,id,{...first,turn:turn('t1','different')},0),/incremental_operation_id_reused/);
  const r1=await publishIncrementalOperation(db,id,'first');
  assert.deepEqual(await publishIncrementalOperation(db,id,'first'),r1);
  assert.deepEqual((await readIncrementalTurn(db,id,r1.revision,'t1')).turn,first.turn);
  assert.ok(db.database.prepare('SELECT MAX(length(data)) AS n FROM coast_history_inc_parts').get().n<=HISTORY_SEGMENT_BYTES);
  const second={operationId:'second',baseRevision:r1.revision,kind:'append',turnId:'t2',turn:turn('t2','other')};
  const stale={...second,operationId:'stale',turnId:'t3',turn:turn('t3','stale')};
  await stageIncrementalOperation(db,id,second,0);await stageIncrementalOperation(db,id,stale,0);
  const outcomes=await Promise.allSettled([publishIncrementalOperation(db,id,'second'),publishIncrementalOperation(db,id,'stale')]);
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  assert.match(outcomes.find(x=>x.status==='rejected').reason.message,/incremental_publish_conflict/);
  const winner=outcomes.find(x=>x.status==='fulfilled').value;
  const winId=winner.operation_id==='second'?'t2':'t3';
  const collision={operationId:'collision',baseRevision:winner.revision,kind:'append',turnId:'t4',turn:turn('t4','collision','u-t1')};
  await stageIncrementalOperation(db,id,collision,0);
  await assert.rejects(()=>publishIncrementalOperation(db,id,'collision'),/incremental_publish_conflict/);
  assert.equal((await beginIncrementalRehearsal(db,id)).revision,winner.revision);
  const replace={operationId:'edit',baseRevision:winner.revision,kind:'replace',turnId:'t1',turn:turn('t1','edited')};
  await stageIncrementalOperation(db,id,replace,0);
  const r2=await publishIncrementalOperation(db,id,'edit');
  assert.equal((await readIncrementalTurn(db,id,r2.revision,'t1')).position,0);
  assert.equal((await readIncrementalTurn(db,id,r2.revision,'t1')).turn.user.variants[0].content,'edited');
  assert.equal((await readIncrementalTurn(db,id,r2.revision,winId)).position,1);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM coast_history_inc_parts WHERE op_id='first'").get().n,staged.part_count);
  await assert.rejects(()=>readIncrementalTurn(db,id,r1.revision,'t1'),/incremental_base_changed/);
  await stageIncrementalOperation(db,id,{operationId:'delete',baseRevision:r2.revision,kind:'delete',turnId:'t1'});
  const r3=await publishIncrementalOperation(db,id,'delete');
  await assert.rejects(()=>readIncrementalTurn(db,id,r3.revision,'t1'),/incremental_turn_missing/);
  assert.equal((await readIncrementalTurn(db,id,r3.revision,winId)).position,1);
  const reuse={operationId:'reuse',baseRevision:r3.revision,kind:'append',turnId:'t1',turn:turn('t1','reuse')};
  await stageIncrementalOperation(db,id,reuse,0);
  await assert.rejects(()=>publishIncrementalOperation(db,id,'reuse'),/incremental_publish_conflict/);
  assert.deepEqual(await publishIncrementalOperation(db,id,'first'),r1);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {beginIncrementalRehearsal,stageIncrementalOperation,publishIncrementalOperation,readIncrementalTurn,readIncrementalPage}=await import('../functions/chat-history-incremental.js');
  const db=new D1Database(),id='incremental-identity-page';
  let revision=(await beginIncrementalRehearsal(db,id)).revision;
  const send=async(operationId,kind,turnId,turn)=>{
    const op={operationId,baseRevision:revision,kind,turnId,turn};
    const staged=await stageIncrementalOperation(db,id,op,kind==='delete'?null:0);
    for(let i=1;i<staged.part_count;i++)await stageIncrementalOperation(db,id,op,i);
    revision=(await publishIncrementalOperation(db,id,operationId)).revision;
  };
  const ordinary=i=>({id:'t-'+i,user:{variants:[{id:'u-'+i,content:'text'}]},assistant:{variantsByUserVariant:{0:[{id:'a-'+i,content:'reply'}]}}});
  for(let i=0;i<12;i++)await send('append-'+i,'append','t-'+i,ordinary(i));
  const branch={id:'branch',user:{variants:[{id:'u-first',content:'first'},{id:'u-second',content:'second'}]},assistant:{variantsByUserVariant:{0:[{id:'a-first',content:'first reply'}],1:[{id:'a-second',content:'second reply'}]}}};
  await send('branch','append','branch',branch);
  const beforeEdit=revision;
  const moved=structuredClone(branch);
  moved.assistant.variantsByUserVariant={0:[{id:'a-second',content:'wrong parent'}],1:[]};
  await assert.rejects(()=>send('wrong-parent','replace','branch',moved),/incremental_publish_conflict/);
  assert.equal(revision,beforeEdit);
  const role=structuredClone(branch);
  role.user.variants[0].id='a-first';role.assistant.variantsByUserVariant[0]=[];
  await assert.rejects(()=>send('wrong-role','replace','branch',role),/incremental_publish_conflict/);
  const shifted={...branch,user:{variants:[branch.user.variants[1]]},assistant:{variantsByUserVariant:{0:branch.assistant.variantsByUserVariant[1]}}};
  await send('shift-index','replace','branch',shifted);
  assert.deepEqual((await readIncrementalTurn(db,id,revision,'branch')).turn,shifted);
  // Userless autonomous turns have a reserved empty parent identity.
  const dream={id:'dream',turn_type:'dream_tide',user:{variants:[]},assistant:{variantsByUserVariant:{0:[{id:'dream-a',content:'awake'}]}}};
  await send('dream','append','dream',dream);
  await send('delete-2','delete','t-2');await send('delete-8','delete','t-8');
  let cursor=null,seen=[];
  do{
    const page=await readIncrementalPage(db,id,{revision,before:cursor,limit:3});
    assert.equal(page.total_turns,12);assert.equal(page.metadata_only,true);
    assert.ok(page.turns.every(t=>!Object.hasOwn(t,'turn')&&t.byte_length>0));
    seen.unshift(...page.turns.map(t=>t.turn_id));cursor=page.next_before;
  }while(cursor!==null);
  assert.deepEqual(seen,[...Array.from({length:12},(_,i)=>'t-'+i).filter(t=>!['t-2','t-8'].includes(t)),'branch','dream']);
  await assert.rejects(()=>readIncrementalPage(db,id,{revision,before:15}),/invalid_incremental_cursor/);
  await assert.rejects(()=>readIncrementalPage(db,id,{revision,limit:101}),/invalid_incremental_page_limit/);
  const stale=revision;await send('append-extra','append','t-99',ordinary(99));
  await assert.rejects(()=>readIncrementalPage(db,id,{revision:stale}),/incremental_base_changed/);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {beginHistoryShadow,stageHistoryShadowPart,verifyHistoryShadow,discardHistoryShadow}=await import('../functions/chat-history-shadow.js');
  const {readIncrementalTurn,readIncrementalPage}=await import('../functions/chat-history-incremental.js');
  const {beginHistoryMigrationRehearsal,stepHistoryMigrationRehearsal,readCompletedHistoryMigrationRehearsal}=await import('../functions/chat-history-migration.js');
  const db=new D1Database(),sourceId='migration-source',migrationId='migration-fixture';
  const turn=(i,content)=>({id:'turn-'+i,user:{variants:[{id:'u-'+i,content,attachments:[{id:'att-'+i}]}]},assistant:{variantsByUserVariant:{0:[{id:'a-'+i,content:'reply'}]}},unknown:{retain:true}});
  const state={version:4,context_settings:{custom:true},unknown_header:{retain:true},turns:[turn(0,'first'),turn(1,'潮🌊'.repeat(330000)),turn(2,'last')]};
  const raw=JSON.stringify(state);
  const rebuild=async()=>{
    await discardHistoryShadow(db,sourceId);
    const plan=await beginHistoryShadow(db,sourceId,raw);
    for(const t of plan.turns)for(let i=0;i<t.parts;i++)await stageHistoryShadowPart(db,sourceId,raw,t.position,i);
    return verifyHistoryShadow(db,sourceId,raw);
  };
  const verified=await rebuild();
  const args={migrationId,sourceId,sourceRevision:verified.source_revision};
  const initial=await beginHistoryMigrationRehearsal(db,args);
  assert.equal(initial.completed_turns,0);assert.equal(initial.total_turns,3);
  await assert.rejects(()=>readCompletedHistoryMigrationRehearsal(db,migrationId),/migration_not_complete/);
  const prepare=db.prepare.bind(db);let injected=false;
  db.prepare=sql=>{
    const stmt=prepare(sql);
    if(!injected&&sql.startsWith('UPDATE coast_history_migration_runs SET next_position=')){
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...params)=>{const bound=bind(...params);bound.run=async()=>{injected=true;throw Error('simulated_checkpoint_interruption');};return bound;};
    }
    return stmt;
  };
  try{await assert.rejects(()=>stepHistoryMigrationRehearsal(db,migrationId),/simulated_checkpoint_interruption/);}
  finally{db.prepare=prepare;}
  assert.equal(injected,true);
  assert.equal((await beginHistoryMigrationRehearsal(db,args)).completed_turns,0);
  assert.equal((await stepHistoryMigrationRehearsal(db,migrationId)).completed_turns,1);
  assert.equal((await stepHistoryMigrationRehearsal(db,migrationId)).completed_turns,2);
  assert.equal((await stepHistoryMigrationRehearsal(db,migrationId)).complete,false);
  const finished=await stepHistoryMigrationRehearsal(db,migrationId);
  assert.equal(finished.complete,true);assert.equal(finished.completed_turns,3);
  assert.deepEqual(await stepHistoryMigrationRehearsal(db,migrationId),finished);
  const view=await readCompletedHistoryMigrationRehearsal(db,migrationId);
  assert.deepEqual(view.header,{version:4,context_settings:{custom:true},unknown_header:{retain:true}});
  assert.equal(view.production_publication_pending,true);
  assert.equal((await readIncrementalPage(db,view.target_id,{revision:view.target_revision})).total_turns,3);
  for(const [i,t] of state.turns.entries()){
    const restored=await readIncrementalTurn(db,view.target_id,view.target_revision,t.id);
    assert.equal(restored.position,i);assert.deepEqual(restored.turn,t);
  }
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_ops WHERE conversation_id=?').get(view.target_id).n,3);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_shadow_turns WHERE conversation_id=?').get(sourceId).n,3);
  const second={...args,migrationId:'second-migration'};
  await beginHistoryMigrationRehearsal(db,second);
  await stepHistoryMigrationRehearsal(db,second.migrationId);
  await rebuild();
  await assert.rejects(()=>stepHistoryMigrationRehearsal(db,second.migrationId),/migration_source_changed/);
  await assert.rejects(()=>readCompletedHistoryMigrationRehearsal(db,migrationId),/migration_source_changed/);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {beginHistoryShadow,stageHistoryShadowPart,verifyHistoryShadow}=await import('../functions/chat-history-shadow.js');
  const {beginHistoryMigrationRehearsal,stepHistoryMigrationRehearsal,readCompletedHistoryMigrationRehearsal,beginHistoryMigrationVerification,stepHistoryMigrationVerification,readVerifiedHistoryMigrationRehearsal}=await import('../functions/chat-history-migration.js');
  const db=new D1Database(),sourceId='verify-source',id='verify-run';
  const turns=Array.from({length:4},(_,i)=>({id:'t-'+i,user:{variants:[{id:'u-'+i,content:'user'}]},assistant:{variantsByUserVariant:{0:[{id:'a-'+i,content:i===2?'潮🌊'.repeat(330000):'reply'}]}}}));
  const raw=JSON.stringify({version:4,unknown_header:{retain:true},turns});
  const plan=await beginHistoryShadow(db,sourceId,raw);
  for(const t of plan.turns)for(let i=0;i<t.parts;i++)await stageHistoryShadowPart(db,sourceId,raw,t.position,i);
  const source=await verifyHistoryShadow(db,sourceId,raw);
  await beginHistoryMigrationRehearsal(db,{migrationId:id,sourceId,sourceRevision:source.source_revision});
  await assert.rejects(()=>beginHistoryMigrationVerification(db,id),/migration_not_complete/);
  for(let i=0;i<=turns.length;i++)await stepHistoryMigrationRehearsal(db,id);
  const copied=await readCompletedHistoryMigrationRehearsal(db,id);
  assert.equal((await beginHistoryMigrationVerification(db,id)).checked_turns,0);
  assert.equal((await stepHistoryMigrationVerification(db,id)).checked_turns,1);
  assert.equal((await beginHistoryMigrationVerification(db,id)).checked_turns,1);
  await assert.rejects(()=>readVerifiedHistoryMigrationRehearsal(db,id),/migration_verification_incomplete/);
  // Corrupt a target identity without changing the aggregate counts.
  db.database.prepare("UPDATE coast_history_inc_message_ids SET parent_id='wrong' WHERE conversation_id=? AND message_id='a-1'").run(copied.target_id);
  await assert.rejects(()=>stepHistoryMigrationVerification(db,id),/migration_verification_identity_mismatch/);
  assert.equal((await beginHistoryMigrationVerification(db,id)).verification_failed,true);
  await assert.rejects(()=>stepHistoryMigrationVerification(db,id),/migration_verification_restart_required/);
  db.database.prepare("UPDATE coast_history_inc_message_ids SET parent_id='u-1' WHERE conversation_id=? AND message_id='a-1'").run(copied.target_id);
  assert.equal((await beginHistoryMigrationVerification(db,id,{restart:true})).checked_turns,0);
  // Restart while an old scanner is about to checkpoint: no old progress may leak.
  const prepare=db.prepare.bind(db);let injected=false;
  db.prepare=sql=>{
    const stmt=prepare(sql);
    if(!injected&&sql.startsWith('UPDATE coast_history_migration_checks SET checked_turns=')){
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...params)=>{const bound=bind(...params),run=bound.run.bind(bound);bound.run=async()=>{injected=true;await beginHistoryMigrationVerification(db,id,{restart:true});return run();};return bound;};
    }
    return stmt;
  };
  try{await assert.rejects(()=>stepHistoryMigrationVerification(db,id),/migration_verification_restarted/);}
  finally{db.prepare=prepare;}
  assert.equal(injected,true);
  assert.equal((await beginHistoryMigrationVerification(db,id)).checked_turns,0);
  for(let i=1;i<=turns.length;i++){
    const p=await stepHistoryMigrationVerification(db,id);
    assert.equal(p.checked_turns,i);assert.equal(p.verified,false);
  }
  const final=await stepHistoryMigrationVerification(db,id);
  assert.equal(final.verified,true);
  const receipt=await readVerifiedHistoryMigrationRehearsal(db,id);
  assert.equal(receipt.production_publication_pending,true);assert.deepEqual(receipt.header,{version:4,unknown_header:{retain:true}});
  assert.equal((await stepHistoryMigrationVerification(db,id)).verified,true);
  // Explicit restart revokes the earlier receipt; byte corruption fails the new scan.
  await beginHistoryMigrationVerification(db,id,{restart:true});
  const part=db.database.prepare("SELECT data FROM coast_history_inc_parts WHERE conversation_id=? AND op_id='migration-turn-0' AND part_index=0").get(copied.target_id);
  const bad=Uint8Array.from(part.data);bad[0]^=1;
  db.database.prepare("UPDATE coast_history_inc_parts SET data=? WHERE conversation_id=? AND op_id='migration-turn-0' AND part_index=0").run(bad,copied.target_id);
  await assert.rejects(()=>stepHistoryMigrationVerification(db,id),/incremental_part_digest/);
  await assert.rejects(()=>readVerifiedHistoryMigrationRehearsal(db,id),/migration_verification_incomplete/);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {digestBytes}=await import('../functions/coast-archive-v2-chunks.js');
  const {HISTORY_SEGMENT_BYTES}=await import('../functions/chat-history-shadow.js');
  const {beginIncrementalRehearsal,describeIncrementalOperation,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation,readIncrementalManifest,readIncrementalPart}=await import('../functions/chat-history-incremental.js');
  const db=new D1Database(),id='transport-fixture',base=(await beginIncrementalRehearsal(db,id)).revision;
  const turn={id:'large',user:{variants:[{id:'u',content:'潮🌊'.repeat(330000)}]},assistant:{variantsByUserVariant:{0:[{id:'a',content:'reply'}]}}};
  const raw=new TextEncoder().encode(JSON.stringify(turn));
  const manifest=await describeIncrementalOperation({operationId:'transport',baseRevision:base,kind:'append',turnId:turn.id,turn});
  assert.ok(raw.length>2*1024*1024);
  await stageIncrementalManifest(db,id,manifest);
  await assert.rejects(()=>readIncrementalManifest(db,id,base,turn.id),/incremental_turn_missing/);
  const part=i=>raw.subarray(i*HISTORY_SEGMENT_BYTES,(i+1)*HISTORY_SEGMENT_BYTES);
  const bad=part(0).slice();bad[0]^=1;
  await assert.rejects(()=>stageIncrementalPart(db,id,'transport',0,bad),/incremental_part_digest/);
  await assert.rejects(()=>stageIncrementalPart(db,id,'transport',0,part(0).slice(1)),/incremental_part_length/);
  for(let i=manifest.partHashes.length-1;i>=0;i--)await stageIncrementalPart(db,id,'transport',i,part(i));
  const receipt=await publishIncrementalOperation(db,id,'transport');
  const descriptor=await readIncrementalManifest(db,id,receipt.revision,turn.id);
  assert.equal(descriptor.byte_length,raw.length);assert.equal(descriptor.sha256,await digestBytes(raw));
  const rebuilt=new Uint8Array(raw.length);
  for(let i=0;i<descriptor.part_hashes.length;i++){
    const r=await readIncrementalPart(db,id,receipt.revision,turn.id,i);
    assert.ok(r.data.byteLength<=HISTORY_SEGMENT_BYTES);assert.equal(r.sha256,descriptor.part_hashes[i]);
    rebuilt.set(r.data,i*HISTORY_SEGMENT_BYTES);
  }
  assert.deepEqual(rebuilt,raw);
  await assert.rejects(()=>readIncrementalPart(db,id,receipt.revision,turn.id,descriptor.part_hashes.length),/invalid_incremental_part/);
  await assert.rejects(()=>readIncrementalPart(db,id,base,turn.id,0),/incremental_base_changed/);
  db.database.prepare("UPDATE coast_history_inc_parts SET data=? WHERE conversation_id=? AND op_id='transport' AND part_index=0").run(bad,id);
  await assert.rejects(()=>readIncrementalPart(db,id,receipt.revision,turn.id,0),/incremental_part_digest/);
  // Another valid manifest with an inconsistent whole digest must never publish.
  const other={...turn,id:'other',user:{variants:[{id:'u2',content:'text'}]},assistant:{variantsByUserVariant:{0:[{id:'a2',content:'reply'}]}}};
  const desc=await describeIncrementalOperation({operationId:'forged',baseRevision:receipt.revision,kind:'append',turnId:other.id,turn:other});
  await stageIncrementalManifest(db,id,{...desc,sha256:'0'.repeat(64)});
  await stageIncrementalPart(db,id,'forged',0,new TextEncoder().encode(JSON.stringify(other)));
  await assert.rejects(()=>publishIncrementalOperation(db,id,'forged'),/incremental_part_digest/);
  assert.equal((await beginIncrementalRehearsal(db,id)).revision,receipt.revision);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {beginHistoryShadow,stageHistoryShadowPart,verifyHistoryShadow}=await import('../functions/chat-history-shadow.js');
  const {beginIncrementalRehearsal,describeIncrementalOperation,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation}=await import('../functions/chat-history-incremental.js');
  const {beginHistoryMigrationRehearsal,stepHistoryMigrationRehearsal,readCompletedHistoryMigrationRehearsal,cancelHistoryMigrationRehearsal,cleanupCancelledHistoryMigration}=await import('../functions/chat-history-migration.js');
  const db=new D1Database(),sourceId='cancel-source',id='cancel-run';
  const turns=Array.from({length:3},(_,i)=>({id:'t-'+i,user:{variants:[{id:'u-'+i,content:'user'}]},assistant:{variantsByUserVariant:{0:[{id:'a-'+i,content:'reply'}]}}}));
  const raw=JSON.stringify({version:4,turns});
  const plan=await beginHistoryShadow(db,sourceId,raw);
  for(const t of plan.turns)for(let i=0;i<t.parts;i++)await stageHistoryShadowPart(db,sourceId,raw,t.position,i);
  const source=await verifyHistoryShadow(db,sourceId,raw),args={migrationId:id,sourceId,sourceRevision:source.source_revision};
  await beginHistoryMigrationRehearsal(db,args);
  const step=await stepHistoryMigrationRehearsal(db,id);
  const target=db.database.prepare('SELECT target_id FROM coast_history_migration_runs WHERE migration_id=?').get(id).target_id;
  const other=await beginIncrementalRehearsal(db,'unrelated');
  const op=await describeIncrementalOperation({operationId:'late',baseRevision:step.target_revision,kind:'append',turnId:turns[1].id,turn:turns[1]});
  await stageIncrementalManifest(db,target,op);
  await assert.rejects(()=>cleanupCancelledHistoryMigration(db,id),/migration_not_cancelled/);
  assert.equal((await cancelHistoryMigrationRehearsal(db,id)).cancelled,true);
  await assert.rejects(()=>beginHistoryMigrationRehearsal(db,args),/migration_cancelled/);
  await assert.rejects(()=>stepHistoryMigrationRehearsal(db,id),/migration_cancelled/);
  await assert.rejects(()=>readCompletedHistoryMigrationRehearsal(db,id),/migration_cancelled/);
  await assert.rejects(()=>beginIncrementalRehearsal(db,target,{migrationId:id}),/incremental_initialization_unconfirmed/);
  await assert.rejects(()=>beginIncrementalRehearsal(db,target),/incremental_reserved_id/);
  await assert.rejects(()=>stageIncrementalPart(db,target,'late',0,new TextEncoder().encode(JSON.stringify(turns[1]))),/incremental_part_unconfirmed/);
  await assert.rejects(()=>publishIncrementalOperation(db,target,'late'),/incremental_parts_incomplete/);
  let removed=0,done=false;
  for(let i=0;i<32;i++){
    const p=await cleanupCancelledHistoryMigration(db,id,{limit:1});assert.ok(p.removed<=1);removed+=p.removed;
    if(!p.cleanup_pending){done=true;break;}
  }
  assert.equal(done,true);assert.ok(removed>0);
  for(const t of ['heads','parts','ops','turns','message_ids'])assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_'+t+' WHERE conversation_id=?').get(target).n,0);
  assert.equal((await cleanupCancelledHistoryMigration(db,id)).removed,0);
  assert.equal((await beginIncrementalRehearsal(db,'unrelated')).revision,other.revision);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_shadow_turns WHERE conversation_id=?').get(sourceId).n,3);
  await beginHistoryMigrationRehearsal(db,{...args,migrationId:'new-run'});
  assert.equal((await stepHistoryMigrationRehearsal(db,'new-run')).completed_turns,1);
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {beginIncrementalRehearsal,stageIncrementalOperation,publishIncrementalOperation,readIncrementalTurn,pruneIncrementalOperation}=await import('../functions/chat-history-incremental.js');
  const db=new D1Database(),id='prune-fixture';
  let revision=(await beginIncrementalRehearsal(db,id)).revision;
  const turn=(id,content)=>({id,user:{variants:[{id:'u-'+id,content}]},assistant:{variantsByUserVariant:{0:[{id:'a-'+id,content:'reply'}]}}});
  const first={operationId:'first',baseRevision:revision,kind:'append',turnId:'t1',turn:turn('t1','潮🌊'.repeat(90000))};
  const staged=await stageIncrementalOperation(db,id,first,0);
  for(let i=1;i<staged.part_count;i++)await stageIncrementalOperation(db,id,first,i);
  const original=await publishIncrementalOperation(db,id,'first');revision=original.revision;
  await assert.rejects(()=>pruneIncrementalOperation(db,id,revision,'first'),/incremental_prune_conflict_or_active/);
  const stale={operationId:'stale',baseRevision:revision,kind:'append',turnId:'t2',turn:turn('t2','draft')};
  await stageIncrementalOperation(db,id,stale,0);
  await assert.rejects(()=>pruneIncrementalOperation(db,id,revision,'stale'),/incremental_prune_conflict_or_active/);
  const edit={operationId:'edit',baseRevision:revision,kind:'replace',turnId:'t1',turn:turn('t1','new')};
  await stageIncrementalOperation(db,id,edit,0);revision=(await publishIncrementalOperation(db,id,'edit')).revision;
  await assert.rejects(()=>pruneIncrementalOperation(db,id,original.revision,'first'),/incremental_prune_conflict_or_active/);
  const partial=await pruneIncrementalOperation(db,id,revision,'first',{limit:1});
  assert.equal(partial.removed,1);assert.equal(partial.cleanup_pending,true);
  assert.deepEqual(await publishIncrementalOperation(db,id,'first'),original);
  await assert.rejects(()=>stageIncrementalOperation(db,id,first,0),/incremental_operation_pruned/);
  let result=partial;while(result.cleanup_pending)result=await pruneIncrementalOperation(db,id,revision,'first',{limit:1});
  assert.equal((await pruneIncrementalOperation(db,id,revision,'first')).removed,0);
  assert.equal((await pruneIncrementalOperation(db,id,revision,'stale')).cleanup_pending,false);
  await assert.rejects(()=>publishIncrementalOperation(db,id,'stale'),/incremental_operation_pruned/);
  await assert.rejects(()=>stageIncrementalOperation(db,id,stale,0),/incremental_operation_pruned/);
  assert.equal((await readIncrementalTurn(db,id,revision,'t1')).turn.user.variants[0].content,'new');
  await assert.rejects(()=>pruneIncrementalOperation(db,id,revision,'edit'),/incremental_prune_conflict_or_active/);
  const del={operationId:'delete',baseRevision:revision,kind:'delete',turnId:'t1'};
  await stageIncrementalOperation(db,id,del);revision=(await publishIncrementalOperation(db,id,'delete')).revision;
  assert.equal((await pruneIncrementalOperation(db,id,revision,'edit')).cleanup_pending,false);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_parts WHERE conversation_id=?').get(id).n,0);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_ops WHERE conversation_id=?').get(id).n,4);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=?').get(id).n,2);
  await assert.rejects(()=>pruneIncrementalOperation(db,'migration-disposable',revision,'first'),/invalid_incremental_prune_target/);
  assert.equal(db.database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
}

{
  const {readFile}=await import('node:fs/promises');
  const fixtureBytes=await readFile(new URL('./fixtures/history-contract-v1.json',import.meta.url),'utf8');
  const f=JSON.parse(fixtureBytes);
  assert.equal(f.contract_version,1);
  const turns=Array.from({length:f.turn_count},(_,i)=>({
    id:'fixture-turn-'+i,user:{active:f.expected.active_user,variants:f.user_variants.map((content,j)=>({id:'fixture-u-'+i+'-'+j,content,created_at:f.updated_at}))},
    assistant:{activeByUserVariant:{0:0,1:f.expected.active_assistant},variantsByUserVariant:Object.fromEntries(f.assistant_variants.map((content,j)=>[String(j),[{id:'fixture-a-'+i+'-'+j,content,created_at:f.updated_at}]]))}
  }));
  const history={version:f.history_version,updated_at:f.updated_at,turns};
  const normalized=normalizeState(history);
  assert.equal(normalized.turns.length,f.turn_count);
  assert.equal(normalized.turns[0].id,f.expected.first_turn);
  assert.equal(normalized.turns.at(-1).id,f.expected.last_turn);
  for(const [i,t] of normalized.turns.entries()){
    assert.equal(activeBranch(t).user.content,f.user_variants[1]);
    assert.equal(activeBranch(t).assistant.id,'fixture-a-'+i+'-1');
    assert.deepEqual(t.user.variants.map(v=>v.content),f.user_variants);
    assert.equal(t.assistant.variantsByUserVariant['0'][0].content,f.assistant_variants[0]);
    assert.equal(t.assistant.variantsByUserVariant['1'][0].content,f.assistant_variants[1]);
  }
  const {planHistorySegments}=await import('../functions/chat-history-shadow.js');
  const plan=await planHistorySegments(JSON.stringify(history));
  assert.equal(plan.turns.length,f.turn_count);assert.equal(plan.message_count,f.expected.message_count);
  assert.deepEqual(plan.turns.map(t=>t.id),turns.map(t=>t.id));
}

{
  const {readFile}=await import('node:fs/promises');
  assert.equal(await readFile(new URL('./fixtures/history-contract-v1.json',import.meta.url),'utf8'),await readFile(new URL('../../android/app/src/test/resources/history-contract-v1.json',import.meta.url),'utf8'),'shared history fixture drift');
}

{
  const {D1Database}=await import('./d1-helper.mjs');
  const {createConversation,readConversationState,writeConversationState}=await import('../functions/chat-store.js');
  const {acquireSingleChatRun,releaseSingleChatRun}=await import('../functions/chat-single-run.js');
  const {beginHistoryShadow,stageHistoryShadowPart,verifyHistoryShadow}=await import('../functions/chat-history-shadow.js');
  const {beginHistoryMigrationRehearsal,stepHistoryMigrationRehearsal,beginHistoryMigrationVerification,stepHistoryMigrationVerification}=await import('../functions/chat-history-migration.js');
  const {captureLegacyHistoryForRehearsal,beginBoundHistoryCutoverRehearsal,inspectHistoryCutoverCandidate}=await import('../functions/chat-history-cutover.js');
  const db=new D1Database(),cv=await createConversation(db,'Legacy bridge fixture','main');
  const base=await readConversationState(db,cv.id,{withRevision:true});
  const turn={id:'bridge-turn',user:{active:0,variants:[{id:'bridge-user',content:'潮🌊'}]},assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:'bridge-assistant',content:'reply',finish_reason:'stop'}]}}};
  await writeConversationState(db,cv.id,{...base.state,turns:[turn]},{baseRevision:base.revision});
  const saved=await readConversationState(db,cv.id,{withRevision:true});
  const args={conversationId:cv.id,expectedRevision:saved.revision,migrationId:'bridge-copy'};
  const source=await captureLegacyHistoryForRehearsal(db,args);
  const rawBefore=db.database.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').get(cv.id).state_json;
  assert.equal(source.raw,rawBefore);
  const bound=await beginBoundHistoryCutoverRehearsal(db,args),plan=bound.plan;
  assert.equal((await beginBoundHistoryCutoverRehearsal(db,args)).shadow_id,bound.shadow_id);
  for(const t of plan.turns)for(let i=0;i<t.parts;i++)await stageHistoryShadowPart(db,bound.shadow_id,source.raw,t.position,i);
  await verifyHistoryShadow(db,bound.shadow_id,source.raw);
  await beginHistoryMigrationRehearsal(db,{migrationId:args.migrationId,sourceId:bound.shadow_id,sourceRevision:source.revision});
  await stepHistoryMigrationRehearsal(db,args.migrationId);await stepHistoryMigrationRehearsal(db,args.migrationId);
  await beginHistoryMigrationVerification(db,args.migrationId);
  await assert.rejects(()=>inspectHistoryCutoverCandidate(db,args),/migration_verification_incomplete/);
  await stepHistoryMigrationVerification(db,args.migrationId);await stepHistoryMigrationVerification(db,args.migrationId);
  const receipt=await inspectHistoryCutoverCandidate(db,args);
  assert.equal(receipt.preflight_passed,true);assert.equal(receipt.publication_allowed,false);assert.equal(receipt.write_freeze_acquired,false);
  assert.equal(receipt.total_turns,1);assert.equal(receipt.total_messages,2);assert.equal(Object.hasOwn(receipt,'raw'),false);
  assert.equal(db.database.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').get(cv.id).state_json,rawBefore);

  const {installHistoryFreezeRehearsal,acquireHistoryFreezeRehearsal,releaseHistoryFreezeRehearsal}=await import('../functions/chat-history-cutover.js');
  await installHistoryFreezeRehearsal(db);
  await installHistoryFreezeRehearsal(db);
  const freeze=await acquireHistoryFreezeRehearsal(db,args);
  assert.equal(freeze.write_freeze_acquired,true);assert.equal(freeze.publication_allowed,false);
  await assert.rejects(()=>acquireHistoryFreezeRehearsal(db,args),/cutover_freeze_conflict/);
  const direct=async(sql,...params)=>db.prepare(sql).bind(...params).run();
  await assert.rejects(()=>direct('UPDATE conversation_states SET state_json=? WHERE conversation_id=?','{}',cv.id),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct('DELETE FROM conversation_states WHERE conversation_id=?',cv.id),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct('INSERT OR REPLACE INTO conversation_states VALUES(?,?,?)',cv.id,'{}',0),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct('UPDATE conversations SET deleted_at=1 WHERE id=?',cv.id),/history_frozen_rehearsal/);
  // Admission now refuses before inserting; direct SQL is still fenced.
  assert.equal(await acquireSingleChatRun(db,cv.id),null);
  await assert.rejects(()=>direct('INSERT INTO chat_single_runs(conversation_id,claim_id,started_at,updated_at) VALUES(?,?,?,?)',cv.id,'freeze-single',0,0),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct("INSERT INTO chat_reply_runs(sequence_id,conversation_id,turn_id,user_variant_id,status,max_messages,tool_budget,token_budget,updated_at) VALUES(?,?,?,?, 'running',1,1,1,0)",'freeze-reply',cv.id,'bridge-turn','bridge-user'),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct("INSERT INTO dream_tide_runs(conversation_id,slot_key,local_day,kind,arm_revision,claim_id,model_id,status,started_at,updated_at) VALUES(?,?,?,'daily',?,?,'fixture','running',0,0)",cv.id,'slot','2026-01-01','arm','freeze-dream'),/history_frozen_rehearsal/);
  // The candidate itself cannot be changed while it is frozen.
  const {cancelHistoryMigrationRehearsal}=await import('../functions/chat-history-migration.js');
  const {discardHistoryShadow}=await import('../functions/chat-history-shadow.js');
  await assert.rejects(()=>cancelHistoryMigrationRehearsal(db,args.migrationId),/history_frozen_rehearsal/);
  await assert.rejects(()=>beginHistoryMigrationVerification(db,args.migrationId,{restart:true}),/history_frozen_rehearsal/);
  await assert.rejects(()=>discardHistoryShadow(db,freeze.shadow_id),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct('DELETE FROM coast_history_inc_parts WHERE conversation_id=?',freeze.target_id),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct('UPDATE coast_history_inc_heads SET revision=? WHERE conversation_id=?','wrong',freeze.target_id),/history_frozen_rehearsal/);
  await assert.rejects(()=>direct('DELETE FROM coast_history_cutover_bindings WHERE migration_id=?',args.migrationId),/history_frozen_rehearsal/);
  assert.equal((await inspectHistoryCutoverCandidate(db,args)).target_revision,freeze.target_revision);

  const {selectFrozenHistoryReadSide,readFrozenHistoryPage,readFrozenHistoryTurn}=await import('../functions/chat-history-cutover.js');
  const oldView={conversationId:cv.id,token:freeze.token,selectionEpoch:freeze.selection_epoch};
  const oldPage=await readFrozenHistoryPage(db,oldView);
  const oldTurn=await readFrozenHistoryTurn(db,oldView,'bridge-turn');
  assert.equal(oldPage.read_side,'legacy');
  await assert.rejects(()=>selectFrozenHistoryReadSide(db,oldView,'legacy'),/cutover_selection_already_active/);
  const selected=await selectFrozenHistoryReadSide(db,oldView,'incremental');
  assert.equal(selected.publication_allowed,false);assert.equal(selected.read_only,true);
  const newView={...oldView,selectionEpoch:selected.selection_epoch};
  await assert.rejects(()=>readFrozenHistoryPage(db,oldView),/cutover_selection_changed/);
  const newPage=await readFrozenHistoryPage(db,newView);
  const newTurn=await readFrozenHistoryTurn(db,newView,'bridge-turn');
  assert.equal(newPage.read_side,'incremental');
  assert.deepEqual(newPage.turns,oldPage.turns);assert.deepEqual(newPage.header,oldPage.header);
  assert.deepEqual(newTurn.turn,oldTurn.turn);assert.equal(newTurn.position,oldTurn.position);
  await assert.rejects(()=>readFrozenHistoryTurn(db,newView,'missing'),/incremental_turn_missing/);
  await assert.rejects(()=>releaseHistoryFreezeRehearsal(db,cv.id,freeze.token),/cutover_freeze_not_owned/);
  const prepareRead=db.prepare.bind(db);let rolled=false,back;
  db.prepare=sql=>{
    const stmt=prepareRead(sql);
    if(!rolled&&sql.startsWith('SELECT t.turn_id,t.position,o.byte_length')){
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...params)=>{const bound=bind(...params),all=bound.all.bind(bound);bound.all=async()=>{rolled=true;back=await selectFrozenHistoryReadSide(db,newView,'legacy');return all();};return bound;};
    }
    return stmt;
  };
  try{await assert.rejects(()=>readFrozenHistoryPage(db,newView),/cutover_selection_changed/);}
  finally{db.prepare=prepareRead;}
  assert.equal(rolled,true);
  const rollbackView={...oldView,selectionEpoch:back.selection_epoch};
  assert.deepEqual((await readFrozenHistoryPage(db,rollbackView)).turns,oldPage.turns);
  await assert.rejects(()=>selectFrozenHistoryReadSide(db,newView,'legacy'),/cutover_selection_changed/);
  await assert.rejects(()=>readFrozenHistoryPage(db,oldView),/cutover_selection_changed/);

  const unrelated=await createConversation(db,'Unfrozen fixture','main');
  const otherClaim=await acquireSingleChatRun(db,unrelated.id);assert.ok(otherClaim);await releaseSingleChatRun(db,otherClaim);
  await assert.rejects(()=>releaseHistoryFreezeRehearsal(db,cv.id,'wrong-token'),/cutover_freeze_not_owned/);
  assert.equal(db.database.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').get(cv.id).state_json,rawBefore);
  assert.equal((await releaseHistoryFreezeRehearsal(db,cv.id,freeze.token)).released,true);
  await assert.rejects(()=>releaseHistoryFreezeRehearsal(db,cv.id,freeze.token),/cutover_freeze_not_owned/);
  // A writer that wins between preflight and atomic freeze admission is not overwritten.
  const prepareFreeze=db.prepare.bind(db);let raced=false;
  db.prepare=sql=>{
    const stmt=prepareFreeze(sql);
    if(!raced&&sql.startsWith('INSERT OR IGNORE INTO coast_history_freeze_rehearsal')){
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...params)=>{const bound=bind(...params),run=bound.run.bind(bound);bound.run=async()=>{raced=true;await direct('UPDATE conversation_states SET state_json=? WHERE conversation_id=?',rawBefore+' ',cv.id);return run();};return bound;};
    }
    return stmt;
  };
  try{await assert.rejects(()=>acquireHistoryFreezeRehearsal(db,args),/cutover_freeze_conflict/);}
  finally{db.prepare=prepareFreeze;}
  assert.equal(raced,true);
  assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_history_freeze_rehearsal').get().n,0);
  await direct('UPDATE conversation_states SET state_json=? WHERE conversation_id=?',rawBefore,cv.id);

  const claim=await acquireSingleChatRun(db,cv.id);assert.ok(claim);
  await assert.rejects(()=>inspectHistoryCutoverCandidate(db,args),/cutover_active_run/);
  await releaseSingleChatRun(db,claim);
  const other=await createConversation(db,'Other fixture','main');
  const otherState=await readConversationState(db,other.id,{withRevision:true});
  await assert.rejects(()=>inspectHistoryCutoverCandidate(db,{...args,conversationId:other.id,expectedRevision:otherState.revision}),/cutover_binding_mismatch/);
  // Even byte-identical V4 rows do not share migration authority.
  await direct('UPDATE conversation_states SET state_json=? WHERE conversation_id=?',rawBefore,other.id);
  await assert.rejects(()=>inspectHistoryCutoverCandidate(db,{...args,conversationId:other.id}),/cutover_binding_mismatch/);
  await assert.rejects(()=>beginBoundHistoryCutoverRehearsal(db,{...args,conversationId:other.id}),/cutover_binding_mismatch/);
  const changed=structuredClone(saved.state);changed.turns[0].user.variants[0].content='new canonical text';
  await writeConversationState(db,cv.id,changed,{baseRevision:saved.revision});
  await assert.rejects(()=>inspectHistoryCutoverCandidate(db,args),/cutover_source_changed/);
  const fresh=await readConversationState(db,cv.id,{withRevision:true});
  assert.equal(fresh.state.turns[0].user.variants[0].content,'new canonical text');
  const pending=structuredClone(fresh.state);pending.turns[0].assistant.variantsByUserVariant['0'][0].finish_reason='image_pending';
  pending.turns[0].assistant.variantsByUserVariant['0'][0].created_at=new Date().toISOString();
  const pendingRaw=JSON.stringify(pending);
  db.database.prepare('UPDATE conversation_states SET state_json=? WHERE conversation_id=?').run(pendingRaw,cv.id);
  const {digestBytes}=await import('../functions/coast-archive-v2-chunks.js');
  const pendingRevision=await digestBytes(new TextEncoder().encode(pendingRaw));
  await assert.rejects(()=>captureLegacyHistoryForRehearsal(db,{conversationId:cv.id,expectedRevision:pendingRevision}),/cutover_media_pending/);
  assert.equal(db.database.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').get(cv.id).state_json,pendingRaw);
}
