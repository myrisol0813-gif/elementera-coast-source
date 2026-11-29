// Independent workerd/Miniflare D1 integration. No production credentials.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {createConversation,readConversationState,writeConversationState} from '../functions/chat-store.js';
import {stageHistoryShadowPart,verifyHistoryShadow} from '../functions/chat-history-shadow.js';
import {beginHistoryMigrationRehearsal,stepHistoryMigrationRehearsal,beginHistoryMigrationVerification,stepHistoryMigrationVerification} from '../functions/chat-history-migration.js';
import {captureLegacyHistoryForRehearsal,beginBoundHistoryCutoverRehearsal,installHistoryFreezeRehearsal,acquireHistoryFreezeRehearsal,selectFrozenHistoryReadSide,readFrozenHistoryPage,readFrozenHistoryTurn,releaseHistoryFreezeRehearsal} from '../functions/chat-history-cutover.js';
import {beginIncrementalRehearsal,describeIncrementalOperation,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation,readIncrementalPart} from '../functions/chat-history-incremental.js';
import {digestBytes} from '../functions/coast-archive-v2-chunks.js';

assert.ok(process.env.COAST_D1_TEST_DEPS,'isolated Miniflare installation required');
const {Miniflare}=createRequire(resolve(process.env.COAST_D1_TEST_DEPS,'package.json'))('miniflare');
const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response("isolated test")}}',compatibilityDate:'2026-07-30',d1Databases:{DB:'coast-history-disposable'},d1Persist:false});
try{
  const db=await mf.getD1Database('DB');
  const sql=(q,...args)=>db.prepare(q).bind(...args);
  const cv=await createConversation(db,'Synthetic D1 history','main');
  const base=await readConversationState(db,cv.id,{withRevision:true});
  const turns=Array.from({length:3},(_,i)=>({id:'t-'+i,user:{active:0,variants:[{id:'u-'+i,content:'潮🌊 한글 日本語 '+i}]},assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:'a-'+i,content:'reply '+i,finish_reason:'stop'}]}}}));
  await writeConversationState(db,cv.id,{...base.state,turns},{baseRevision:base.revision});
  const saved=await readConversationState(db,cv.id,{withRevision:true});
  const args={conversationId:cv.id,expectedRevision:saved.revision,migrationId:'runtime-copy'};
  const source=await captureLegacyHistoryForRehearsal(db,args);
  const bound=await beginBoundHistoryCutoverRehearsal(db,args);
  for(const t of bound.plan.turns)for(let i=0;i<t.parts;i++)await stageHistoryShadowPart(db,bound.shadow_id,source.raw,t.position,i);
  await verifyHistoryShadow(db,bound.shadow_id,source.raw);
  await beginHistoryMigrationRehearsal(db,{migrationId:args.migrationId,sourceId:bound.shadow_id,sourceRevision:source.revision});
  for(let i=0;i<=turns.length;i++)await stepHistoryMigrationRehearsal(db,args.migrationId);
  await beginHistoryMigrationVerification(db,args.migrationId);
  for(let i=0;i<=turns.length;i++)await stepHistoryMigrationVerification(db,args.migrationId);
  await installHistoryFreezeRehearsal(db);
  const freeze=await acquireHistoryFreezeRehearsal(db,args);
  const old={conversationId:cv.id,token:freeze.token,selectionEpoch:freeze.selection_epoch};
  const oldPage=await readFrozenHistoryPage(db,old,{limit:2});
  const oldTurn=await readFrozenHistoryTurn(db,old,'t-1');
  await assert.rejects(()=>sql('UPDATE conversation_states SET state_json=? WHERE conversation_id=?','{}',cv.id).run(),/history_frozen_rehearsal/);
  await assert.rejects(()=>db.batch([
    sql('CREATE TABLE IF NOT EXISTS coast_runtime_rollback_probe (id TEXT PRIMARY KEY)'),
    sql('UPDATE conversation_states SET state_json=? WHERE conversation_id=?','{}',cv.id)
  ]),/history_frozen_rehearsal/);
  assert.equal(await sql("SELECT name FROM sqlite_master WHERE name='coast_runtime_rollback_probe'").first(),null,'failed batch must roll back earlier DDL');
  const next=await selectFrozenHistoryReadSide(db,old,'incremental');
  const view={...old,selectionEpoch:next.selection_epoch};
  const newPage=await readFrozenHistoryPage(db,view,{limit:2});
  assert.deepEqual(newPage.turns,oldPage.turns);assert.equal(newPage.next_before,oldPage.next_before);
  assert.deepEqual((await readFrozenHistoryTurn(db,view,'t-1')).turn,oldTurn.turn);
  await assert.rejects(()=>readFrozenHistoryPage(db,old),/cutover_selection_changed/);
  const back=await selectFrozenHistoryReadSide(db,view,'legacy');
  await releaseHistoryFreezeRehearsal(db,cv.id,freeze.token);
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',cv.id).first()).state_json,source.raw);
  await assert.rejects(()=>readFrozenHistoryPage(db,{...old,selectionEpoch:back.selection_epoch}),/cutover_selection_changed/);
  // Large UTF-8 turn through actual D1 bound BLOBs, not the old single JSON row.
  const id='runtime-large',head=await beginIncrementalRehearsal(db,id);
  const turn={id:'large',user:{variants:[{id:'large-u',content:'潮🌊'.repeat(330000)}]},assistant:{variantsByUserVariant:{0:[{id:'large-a',content:'reply'}]}}};
  const raw=new TextEncoder().encode(JSON.stringify(turn));
  assert.ok(raw.length>2*1024*1024);
  const manifest=await describeIncrementalOperation({operationId:'large-op',baseRevision:head.revision,kind:'append',turnId:turn.id,turn});
  await stageIncrementalManifest(db,id,manifest);
  const partBytes=256*1024;
  for(let i=0;i<manifest.partHashes.length;i++)await stageIncrementalPart(db,id,'large-op',i,raw.subarray(i*partBytes,(i+1)*partBytes));
  const receipt=await publishIncrementalOperation(db,id,'large-op');
  const rebuilt=new Uint8Array(raw.length);
  for(let i=0;i<manifest.partHashes.length;i++){
    const part=await readIncrementalPart(db,id,receipt.revision,turn.id,i);
    assert.equal(part.sha256,manifest.partHashes[i]);
    rebuilt.set(part.data,i*partBytes);
  }
  assert.equal(await digestBytes(rebuilt),await digestBytes(raw));
  console.log('D1 runtime history rehearsal passed: migration, freeze, batch rollback, read selection, large BLOB transport');
}finally{await mf.dispose();}
