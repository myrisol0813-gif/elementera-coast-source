import {validateDreamArchive,validateArchivedDreamTurn,readPublishedDreamEvidence,rebaseDreamArchive,readDreamArchive} from '../functions/dream-tide-archive.js';
import {readDreamSettings} from '../functions/dream-tide-ledger.js';
import {readArchivedRelated,archivedRelatedDirectory,relatedRecordId} from '../functions/chat-history-archive-related.js';
import {dogtalkScope} from '../functions/dogtalk-store.js';
import {publishSegmentedArchiveWindow} from '../functions/coast-archive-v2-segmented.js';
import {routeArchiveV2} from '../functions/coast-archive-v2-api.js';
import {collectArchiveV2} from '../elementera-mcp/deploy-pages/public/core/archive-v2-collect.js';
import {openArchiveV2} from '../elementera-mcp/deploy-pages/public/core/archive-v2-read.js';
import {MODULES,validateArchiveManifest,encodeRecordObject} from '../functions/coast-archive-v2-manifest.js';
import {createArchiveSession,registerArchiveObject,putArchiveChunk,cancelArchiveSession} from '../functions/coast-archive-v2-stage.js';
import {createSegmentedHistoryReader} from '../elementera-mcp/deploy-pages/public/features/chat/history-segment-reader.js';
import {inspectLegacyHearts} from '../functions/coast-vault-legacy.js';
import {prepareArchiveVault} from '../functions/coast-archive-v2-restore-vault.js';
import {readCrossWindow,listCrossWindowSources,searchCrossWindowMessages} from '../functions/cross-window-service.js';
import {readSnapshotConversation} from '../functions/snapshot-api.js';
import {readSoil,writeSoil} from '../functions/memory-store/memory-soil-store.js';
import {listSoilSnapshots} from '../functions/memory-store/memory-soil-history.js';
import {getConversation,listConversations} from '../functions/chat-store.js';
import {saveTreasure,resolveTreasureSource} from '../functions/coast-vault-treasures.js';
import {readArchiveChat,readArchiveVoice,archiveRecordPage} from '../functions/coast-archive-v2-records.js';
import {ensureVoiceSchema,voiceClipAudio,listVoiceClips} from '../functions/voice-clips.js';
import {routeVoiceApi} from '../functions/voice-api.js';
import {listMediaLibrary} from '../functions/coast-vault-media.js';
import {ensureChatAttachmentSchema,getChatAttachmentRecord,deleteChatAttachment} from '../functions/chat-attachments.js';
import {listArchiveAttachments,readArchiveAttachment} from '../functions/coast-archive-v2-media.js';
import {searchChatMessages} from '../functions/chat-search.js';
import {createSelectedHistoryClient} from '../elementera-mcp/deploy-pages/public/features/chat/history-selected-client.js';
import {executeSelectedSingleTextRehearsal} from '../functions/chat-history-single.js';
import {acquireSingleChatRun,recoverSingleChatRuns} from '../functions/chat-single-run.js';
import {executeDreamTide} from '../functions/dream-tide-executor.js';
import {armDreamTide,claimDreamTide,settleDreamTide} from '../functions/dream-tide-ledger.js';
import {reserveDreamStep,recordDreamStep,reserveDreamTool,recordDreamTool,readDreamHistory} from '../functions/dream-tide-records.js';
import {executeDurableReplyRun,acquireReplyRun,reserveReplyStep,claimReplyStep,commitReplyStep,recoverStaleReplyRuns} from '../functions/chat-reply-run.js';
import {getWritableHistoryRehearsal,readSelectedProducerState,writeSelectedHistoryTurn,selectedHistoryRevision} from '../functions/chat-history-writable.js';
import {restoreLegacyHistoryRehearsal} from '../functions/chat-history-rollback.js';
import {routeChatApi} from '../functions/chat-router.js';
// Independent workerd/Miniflare D1 integration. No production credentials.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {appendDreamMessage,createConversation,readConversationState,writeConversationState,writeHistoryTurnOperation,normalizeState} from '../functions/chat-store.js';
import {stageHistoryShadowPart,verifyHistoryShadow} from '../functions/chat-history-shadow.js';
import {beginHistoryMigrationRehearsal,stepHistoryMigrationRehearsal,beginHistoryMigrationVerification,stepHistoryMigrationVerification} from '../functions/chat-history-migration.js';
import {captureLegacyHistoryForRehearsal,beginBoundHistoryCutoverRehearsal,installHistoryFreezeRehearsal,acquireHistoryFreezeRehearsal,beginWritableHistoryRehearsal,selectFrozenHistoryReadSide,readFrozenHistoryPage,readFrozenHistoryTurn,releaseHistoryFreezeRehearsal} from '../functions/chat-history-cutover.js';
import {beginIncrementalRehearsal,describeIncrementalOperation,stageIncrementalManifest,stageIncrementalPart,publishIncrementalOperation,readIncrementalPart} from '../functions/chat-history-incremental.js';
import {digestBytes,describeObject} from '../functions/coast-archive-v2-chunks.js';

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
  const preMigration=await readConversationState(db,cv.id,{withRevision:true});
  const oldRetired=normalizeState({turns:[{id:'legacy-retired',user:{variants:[{id:'legacy-retired-u',content:'old user'}]},assistant:{variantsByUserVariant:{0:[{id:'legacy-retired-a',content:'old reply'}]}}}]}).turns[0];
  const oldAppendInput={operation_id:'old-append',base_revision:preMigration.revision,kind:'append',turn_id:oldRetired.id,turn:oldRetired};
  const oldAppend=await writeHistoryTurnOperation(db,cv.id,oldAppendInput);
  await writeHistoryTurnOperation(db,cv.id,{operation_id:'old-delete',base_revision:oldAppend.history_revision,kind:'delete',turn_id:oldRetired.id});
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

  // Exercise the actual authenticated history transport handler using the
  // disposable selection, not an independent read-only helper.
  const requestView=async(query,enabled=true)=>routeChatApi(new Request('https://coast.test/api/chat/history?'+new URLSearchParams({conversation_id:cv.id,...query})),{COAST_CHAT_DB:db,COAST_HISTORY_REHEARSAL_READ:enabled?'1':'0'});
  const selectedPageResponse=await requestView({view:'page',limit:'2'});
  assert.equal(selectedPageResponse.status,200);
  const selectedPage=await selectedPageResponse.json();
  assert.equal(selectedPage.source,'d1-segmented-v1');assert.notEqual(selectedPage.history_revision,source.revision);
  assert.deepEqual(selectedPage.turns,newPage.turns);
  assert.equal(selectedPage.next_before,newPage.next_before);
  const selectedQuery={revision:selectedPage.history_revision,turn_id:'t-1'};
  const selectedManifestResponse=await requestView({...selectedQuery,view:'manifest'});
  assert.equal(selectedManifestResponse.status,200);
  const selectedManifest=await selectedManifestResponse.json();
  const selectedPart=await requestView({...selectedQuery,view:'part',part_index:'0'});
  assert.equal(selectedPart.status,200);
  assert.equal(selectedPart.headers.get('X-Coast-History-Revision'),selectedPage.history_revision);
  assert.equal(await digestBytes(new Uint8Array(await selectedPart.arrayBuffer())),selectedManifest.part_hashes[0]);
  const legacyRoute=await (await requestView({view:'page',limit:'2'},false)).json();
  assert.equal(legacyRoute.source,'d1-json-v4');assert.equal(legacyRoute.history_revision,source.revision);

  const back=await selectFrozenHistoryReadSide(db,view,'legacy');
  assert.equal((await requestView({view:'manifest',...selectedQuery})).status,409);
  const selectedAgain=await selectFrozenHistoryReadSide(db,{...old,selectionEpoch:back.selection_epoch},'incremental');
  const againPage=await (await requestView({view:'page',limit:'2'})).json();
  assert.notEqual(againPage.history_revision,selectedPage.history_revision);
  assert.equal((await requestView({view:'manifest',...selectedQuery})).status,409);
  const finalBack=await selectFrozenHistoryReadSide(db,{...old,selectionEpoch:selectedAgain.selection_epoch},'legacy');

  await releaseHistoryFreezeRehearsal(db,cv.id,freeze.token);
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',cv.id).first()).state_json,source.raw);
  await assert.rejects(()=>readFrozenHistoryPage(db,{...old,selectionEpoch:finalBack.selection_epoch}),/cutover_selection_changed/);


  // Reacquire the unchanged verified migration, then enter an explicitly
  // writable disposable window. No old-source write or fallback is allowed.
  const writeFreeze=await acquireHistoryFreezeRehearsal(db,args);
  const writeOld={conversationId:cv.id,token:writeFreeze.token,selectionEpoch:writeFreeze.selection_epoch};
  const writeRead=await selectFrozenHistoryReadSide(db,writeOld,'incremental');
  const writable=await beginWritableHistoryRehearsal(db,{...writeOld,selectionEpoch:writeRead.selection_epoch});
  const writeView=async(query={},method='GET',payload=null,enabled=true)=>routeChatApi(new Request('https://coast.test/api/chat/history?'+new URLSearchParams({conversation_id:cv.id,...query}),{method,headers:{Origin:'https://coast.test','Content-Type':'application/json'},...(payload?{body:JSON.stringify(payload)}:{})}),{COAST_CHAT_DB:db,COAST_HISTORY_REHEARSAL_READ:enabled?'1':'0',COAST_HISTORY_REHEARSAL_WRITE:enabled?'1':'0'});
  const beforeWrite=await (await writeView({view:'page',limit:'2'})).json();
  assert.equal(beforeWrite.source,'d1-segmented-v1');
  const oldReplay=await (await writeView({operation:'turn'},'POST',oldAppendInput)).json();
  assert.equal(oldReplay.replayed,true);assert.equal(oldReplay.history_revision,oldAppend.history_revision);
  assert.equal((await writeView({operation:'turn'},'POST',{...oldAppendInput,base_revision:beforeWrite.history_revision})).status,409);
  assert.equal((await writeView({operation:'turn'},'POST',{operation_id:'revive-old-id',base_revision:beforeWrite.history_revision,kind:'append',turn_id:oldRetired.id,turn:oldRetired})).status,409);
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=(SELECT target_id FROM coast_history_freeze_rehearsal WHERE conversation_id=?) AND message_id IN (?,?)',cv.id,'legacy-retired-u','legacy-retired-a').first()).n,2);
  await assert.rejects(()=>sql('DELETE FROM coast_history_write_receipts WHERE conversation_id=?',cv.id).run(),/history_frozen_rehearsal/);
  await assert.rejects(()=>sql('DELETE FROM coast_history_write_identities WHERE conversation_id=?',cv.id).run(),/history_frozen_rehearsal/);
  const freshTurn=normalizeState({turns:[{id:'new-t',user:{active:0,variants:[{id:'new-u',content:'new user'}]},assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:'new-a',content:'new reply'}]}}}]}).turns[0];
  const appendInput={operation_id:'new-op',base_revision:beforeWrite.history_revision,kind:'append',turn_id:freshTurn.id,turn:freshTurn};
  assert.equal((await writeView({operation:'turn'},'POST',appendInput,false)).status,409);
  const appendedResponse=await writeView({operation:'turn'},'POST',appendInput);
  assert.equal(appendedResponse.status,200);
  const appended=await appendedResponse.json();
  assert.equal(appended.replayed,false);
  const duplicate=await (await writeView({operation:'turn'},'POST',appendInput)).json();
  assert.equal(duplicate.replayed,true);assert.equal(duplicate.history_revision,appended.history_revision);
  assert.equal((await writeView({operation:'turn'},'POST',{...appendInput,turn:{...freshTurn,user:{variants:[{id:'new-u',content:'different'}]}}})).status,409);
  assert.equal((await writeView({view:'page',revision:beforeWrite.history_revision})).status,409);
  const deleteResponse=await writeView({operation:'turn'},'POST',{operation_id:'delete-middle',base_revision:appended.history_revision,kind:'delete',turn_id:'t-1'});
  assert.equal(deleteResponse.status,200);
  const removedRevision=(await deleteResponse.json()).history_revision;
  const p1=await (await writeView({view:'page',limit:'2'})).json();
  assert.equal(p1.history_revision,removedRevision);assert.equal(p1.total_turns,3);
  const headerStamp=Date.parse(p1.header.updated_at);
  assert.ok(headerStamp>Date.parse(beforeWrite.header.updated_at));
  assert.equal((await readSelectedProducerState(db,await getWritableHistoryRehearsal(db,cv.id))).updated_at,p1.header.updated_at);
  const replayAfterDelete=await (await writeView({operation:'turn'},'POST',appendInput)).json();
  assert.equal(replayAfterDelete.history_revision,appended.history_revision);
  assert.equal((await getWritableHistoryRehearsal(db,cv.id)).history_updated_at,headerStamp);
  assert.deepEqual(p1.turns.map(t=>[t.turn_id,t.position]),[['t-2',1],['new-t',2]]);
  const p2=await (await writeView({view:'page',limit:'2',before:String(p1.next_before),revision:p1.history_revision})).json();
  assert.deepEqual(p2.turns.map(t=>[t.turn_id,t.position]),[['t-0',0]]);
  assert.equal((await writeView({view:'page'},'GET',null,false)).status,409);
  assert.equal((await writeView()).status,409);
  assert.equal((await writeView({},'PUT',{turns:[]})).status,409);
  await assert.rejects(()=>readConversationState(db,cv.id),e=>e.type==='history_authority_unavailable');
  await assert.rejects(()=>selectFrozenHistoryReadSide(db,{...writeOld,selectionEpoch:writable.selection_epoch},'legacy'),/cutover_selection_changed/);
  await assert.rejects(()=>releaseHistoryFreezeRehearsal(db,cv.id,writeFreeze.token),/cutover_freeze_not_owned/);
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',cv.id).first()).state_json,source.raw);


  const selectedRow=await sql('SELECT target_revision FROM coast_history_freeze_rehearsal WHERE conversation_id=?',cv.id).first();
  const rollbackArgs={conversationId:cv.id,token:writeFreeze.token,selectionEpoch:writable.selection_epoch,expectedTargetRevision:selectedRow.target_revision};
  await assert.rejects(()=>restoreLegacyHistoryRehearsal(db,{...rollbackArgs,expectedTargetRevision:'stale'}),/rollback_selection_changed/);
  await db.prepare("CREATE TRIGGER coast_runtime_rollback_fail BEFORE UPDATE ON conversations WHEN NEW.id='"+cv.id+"' BEGIN SELECT RAISE(ABORT,'runtime_rollback_failed'); END").run();
  try{
    await assert.rejects(()=>restoreLegacyHistoryRehearsal(db,rollbackArgs),/runtime_rollback_failed/);
    assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',cv.id).first()).state_json,source.raw);
    assert.equal((await sql('SELECT read_side FROM coast_history_freeze_rehearsal WHERE conversation_id=?',cv.id).first()).read_side,'incremental_write');
  }finally{await db.prepare('DROP TRIGGER coast_runtime_rollback_fail').run();}
  const restored=await restoreLegacyHistoryRehearsal(db,rollbackArgs);
  assert.equal(restored.total_turns,3);assert.equal(restored.restored_receipts,2);
  const recovered=await readConversationState(db,cv.id,{withRevision:true});
  assert.equal(recovered.revision,restored.history_revision);
  assert.equal(recovered.state.updated_at,p1.header.updated_at);
  assert.deepEqual(recovered.state.turns.map(t=>t.id),['t-0','t-2','new-t']);
  assert.deepEqual(recovered.state.turns.at(-1),freshTurn);
  const restoredReplay=await writeHistoryTurnOperation(db,cv.id,appendInput);
  assert.equal(restoredReplay.replayed,true);assert.equal(restoredReplay.history_revision,appended.history_revision);
  assert.equal((await writeHistoryTurnOperation(db,cv.id,oldAppendInput)).history_revision,oldAppend.history_revision);
  await assert.rejects(()=>writeHistoryTurnOperation(db,cv.id,{operation_id:'revive-original-retired',base_revision:recovered.revision,kind:'append',turn_id:oldRetired.id,turn:oldRetired}),e=>e.type==='history_identity_conflict');
  await assert.rejects(()=>writeHistoryTurnOperation(db,cv.id,{operation_id:'retired-after-rollback',base_revision:recovered.revision,kind:'append',turn_id:'t-1',turn:saved.state.turns[1]}),e=>e.type==='history_identity_conflict');


  // Late legacy full-state clients must not erase post-cutover writes or revive IDs.
  const restoredBefore=await readConversationState(db,cv.id,{withRevision:true});
  await assert.rejects(()=>writeConversationState(db,cv.id,saved.state),e=>e.type==='history_revision_required');
  await assert.rejects(()=>writeConversationState(db,cv.id,saved.state,{baseRevision:saved.revision}),e=>e.type==='history_changed');
  await assert.rejects(()=>writeConversationState(db,cv.id,{...restoredBefore.state,turns:restoredBefore.state.turns.slice(0,2)},{baseRevision:restoredBefore.revision}),e=>e.type==='history_delete_revision_required');
  await assert.rejects(()=>writeConversationState(db,cv.id,{...restoredBefore.state,turns:[...restoredBefore.state.turns,oldRetired]},{baseRevision:restoredBefore.revision}),e=>e.type==='history_identity_conflict');
  const extra=normalizeState({turns:[{id:'after-rollback',user:{variants:[{id:'after-rollback-u',content:'new after rollback'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  const afterFull=await writeConversationState(db,cv.id,{...restoredBefore.state,turns:[...restoredBefore.state.turns,extra]},{baseRevision:restoredBefore.revision,withRevision:true});
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_identities WHERE conversation_id=? AND message_id=?',cv.id,'after-rollback-u').first()).n,1);
  const afterDelete=await writeConversationState(db,cv.id,restoredBefore.state,{baseRevision:afterFull.revision,deleteRevision:afterFull.state.updated_at,withRevision:true});
  await assert.rejects(()=>writeConversationState(db,cv.id,{...afterDelete.state,turns:[...afterDelete.state.turns,extra]},{baseRevision:afterDelete.revision}),e=>e.type==='history_identity_conflict');
  const failTurn=normalizeState({turns:[{id:'fail-full',user:{variants:[{id:'fail-full-u',content:'rollback probe'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  const fullRaw=await sql('SELECT state_json,updated_at FROM conversation_states WHERE conversation_id=?',cv.id).first();
  await db.prepare("CREATE TRIGGER coast_runtime_full_fail BEFORE INSERT ON coast_history_write_identities WHEN NEW.message_id='fail-full-u' BEGIN SELECT RAISE(ABORT,'runtime_full_rollback'); END").run();
  try{
    await assert.rejects(()=>writeConversationState(db,cv.id,{...afterDelete.state,turns:[...afterDelete.state.turns,failTurn]},{baseRevision:afterDelete.revision}),/runtime_full_rollback/);
    assert.deepEqual(await sql('SELECT state_json,updated_at FROM conversation_states WHERE conversation_id=?',cv.id).first(),fullRaw);
  }finally{await db.prepare('DROP TRIGGER coast_runtime_full_fail').run();}


  // Actual continuous-reply runner on the selected authority (text only).
  const replyCv=await createConversation(db,'Segmented text reply','main');
  const replyBase=await readConversationState(db,replyCv.id,{withRevision:true});
  const replyTurn=normalizeState({turns:[{id:'seg-reply-turn',user:{variants:[{id:'seg-reply-user',content:'hello'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  await writeConversationState(db,replyCv.id,{...replyBase.state,context_settings:{...replyBase.state.context_settings,reply_sequence_enabled:true,reply_sequence_max_messages:2},turns:[replyTurn]},{baseRevision:replyBase.revision});
  const replySaved=await readConversationState(db,replyCv.id,{withRevision:true});
  const replyArgs={conversationId:replyCv.id,expectedRevision:replySaved.revision,migrationId:'runtime-copy-reply'};
  const replySource=await captureLegacyHistoryForRehearsal(db,replyArgs),replyBound=await beginBoundHistoryCutoverRehearsal(db,replyArgs);
  for(const t of replyBound.plan.turns)for(let k=0;k<t.parts;k++)await stageHistoryShadowPart(db,replyBound.shadow_id,replySource.raw,t.position,k);
  await verifyHistoryShadow(db,replyBound.shadow_id,replySource.raw);
  await beginHistoryMigrationRehearsal(db,{migrationId:replyArgs.migrationId,sourceId:replyBound.shadow_id,sourceRevision:replySource.revision});
  for(let k=0;k<=1;k++)await stepHistoryMigrationRehearsal(db,replyArgs.migrationId);
  await beginHistoryMigrationVerification(db,replyArgs.migrationId);
  for(let k=0;k<=1;k++)await stepHistoryMigrationVerification(db,replyArgs.migrationId);
  const rf=await acquireHistoryFreezeRehearsal(db,replyArgs);
  const rr=await selectFrozenHistoryReadSide(db,{conversationId:replyCv.id,token:rf.token,selectionEpoch:rf.selection_epoch},'incremental');
  await beginWritableHistoryRehearsal(db,{conversationId:replyCv.id,token:rf.token,selectionEpoch:rr.selection_epoch});
  const ri={conversationId:replyCv.id,turnId:replyTurn.id,userVariantId:'seg-reply-user',sequenceId:'seg-reply-seq'};
  let count=0;
  const run=await executeDurableReplyRun(db,ri,{maxMessages:2,toolBudget:0,tokenBudget:200},{
    newMessageId:()=> 'seg-reply-'+(++count),
    invoke:async({messageId,index,previous})=>{
      assert.equal(previous.length,index);
      return {variant:{id:messageId,content:'reply '+index,created_at:new Date().toISOString(),finish_reason:'stop'},receipt:{tool_calls:0,total_tokens:10,continue_requested:index===0}};
    }
  });
  assert.equal(run.saved,2);
  const rs=await getWritableHistoryRehearsal(db,replyCv.id);
  const latest=await readSelectedProducerState(db,rs);
  assert.equal(Date.parse(latest.updated_at),rs.history_updated_at);
  assert.ok(Date.parse(latest.updated_at)>Date.parse(replySaved.state.updated_at));
  assert.deepEqual(latest.turns[0].assistant.variantsByUserVariant['0'].map(v=>v.id),['seg-reply-1','seg-reply-2']);
  assert.equal(JSON.parse((await sql('SELECT receipts_json FROM chat_reply_runs WHERE sequence_id=?',ri.sequenceId).first()).receipts_json).length,2);
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',replyCv.id).first()).state_json,replySource.raw);


  // Fault injection in the actual producer's final pointer update: neither
  // the reply nor its execution receipt may survive a failed publication.
  const failedRi={...ri,sequenceId:'seg-reply-failure'};
  let failedCalls=0;
  const beforeFault=await getWritableHistoryRehearsal(db,replyCv.id);
  await db.prepare("CREATE TRIGGER coast_runtime_reply_fail BEFORE UPDATE OF target_revision ON coast_history_freeze_rehearsal WHEN NEW.conversation_id='"+replyCv.id+"' BEGIN SELECT RAISE(ABORT,'runtime_reply_rollback'); END").run();
  try{
    const failed=await executeDurableReplyRun(db,failedRi,{maxMessages:2,toolBudget:0,tokenBudget:200},{
      newMessageId:()=> 'seg-reply-failed',
      invoke:async({messageId})=>{
        failedCalls++;
        return {variant:{id:messageId,content:'uncommitted',created_at:new Date().toISOString(),finish_reason:'stop'},receipt:{tool_calls:0,total_tokens:10,continue_requested:true}};
      }
    });
    assert.equal(failed.status,'failed');assert.equal(failed.saved,0);assert.equal(failedCalls,1);
    assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).target_revision,beforeFault.target_revision);
    assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).history_updated_at,beforeFault.history_updated_at);
    assert.deepEqual(await readSelectedProducerState(db,beforeFault),latest);
    const failedLedger=await sql('SELECT status,receipts_json FROM chat_reply_runs WHERE sequence_id=?',failedRi.sequenceId).first();
    assert.equal(failedLedger.status,'failed');assert.equal(failedLedger.receipts_json,'[]');
    assert.equal((await sql("SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=? AND message_id='seg-reply-failed'",beforeFault.target_id).first()).n,0);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM coast_history_inc_ops WHERE conversation_id=? AND base_revision=? AND published_revision IS NOT NULL",beforeFault.target_id,beforeFault.target_revision).first()).n,0);
  }finally{await db.prepare('DROP TRIGGER coast_runtime_reply_fail').run();}
  // A live claimed run excludes owner edits, rollback, and a second group.
  // Cancelling immediately after a confirmed step preserves that one step.
  const cancelRi={...ri,sequenceId:'seg-reply-cancel'},aborter=new AbortController();
  let cancelCalls=0;
  const cancelled=await executeDurableReplyRun(db,cancelRi,{maxMessages:2,toolBudget:0,tokenBudget:200},{
    signal:aborter.signal,newMessageId:()=> 'seg-reply-cancelled',
    invoke:async({messageId})=>{
      cancelCalls++;
      const active=await getWritableHistoryRehearsal(db,replyCv.id);
      assert.equal(await acquireReplyRun(db,{...ri,sequenceId:'seg-reply-competitor'},{maxMessages:2,toolBudget:0,tokenBudget:200}),false);
      const activeRevision=await selectedHistoryRevision(active);
      await assert.rejects(()=>writeSelectedHistoryTurn(db,active,{operation_id:'owner-during-reply',base_revision:activeRevision,kind:'append',turn_id:'owner-race',turn:normalizeState({turns:[{id:'owner-race',user:{variants:[{id:'owner-race-u',content:'race'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0]}),e=>e.type==='history_changed');
      await assert.rejects(()=>restoreLegacyHistoryRehearsal(db,{conversationId:replyCv.id,token:active.token,selectionEpoch:active.selection_epoch,expectedTargetRevision:active.target_revision}),/rollback_admission_conflict/);
      return {variant:{id:messageId,content:'confirmed before cancel',created_at:new Date().toISOString(),finish_reason:'stop'},receipt:{tool_calls:0,total_tokens:10,continue_requested:true}};
    },
    emit:event=>{if(event==='reply_committed')aborter.abort();}
  });
  assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.saved,1);assert.equal(cancelCalls,1);
  const afterCancel=await getWritableHistoryRehearsal(db,replyCv.id);
  const cancelState=await readSelectedProducerState(db,afterCancel);
  assert.deepEqual(cancelState.turns[0].assistant.variantsByUserVariant['0'].map(v=>v.id),['seg-reply-1','seg-reply-2','seg-reply-cancelled']);
  assert.equal(JSON.parse((await sql('SELECT receipts_json FROM chat_reply_runs WHERE sequence_id=?',cancelRi.sequenceId).first()).receipts_json).length,1);
  // The expired claimed provider request is settled without replaying it.
  const expiredRi={...ri,sequenceId:'seg-reply-expired'};
  assert.equal(await acquireReplyRun(db,expiredRi,{maxMessages:2,toolBudget:0,tokenBudget:200}),true);
  assert.equal(await reserveReplyStep(db,expiredRi,'seg-reply-expired-msg',0),true);
  assert.ok(await claimReplyStep(db,expiredRi,'seg-reply-expired-msg'));
  await sql('UPDATE chat_reply_runs SET updated_at=? WHERE sequence_id=?',1,expiredRi.sequenceId).run();
  await recoverStaleReplyRuns(db,Date.now(),replyCv.id);
  assert.equal((await sql('SELECT status FROM chat_reply_runs WHERE sequence_id=?',expiredRi.sequenceId).first()).status,'interrupted');
  assert.equal(await commitReplyStep(db,expiredRi,'seg-reply-expired-msg',{id:'seg-reply-expired-msg',content:'late reply',finish_reason:'stop'},{tool_calls:0,total_tokens:10,continue_requested:false}),null);
  assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).target_revision,afterCancel.target_revision);


  // Use the real claim/step/tool ledger and delivery producer in the isolated
  // selected window. Normal scheduler claims must remain disabled.
  const wakeNow=Date.parse('2026-10-05T12:00:00Z'),model='test/text';
  const wakeRev=await armDreamTide(db,replyCv.id,{dailyTime:'12:00',timeZone:'UTC',execution:{tokenBudget:100,outputLimit:50,toolBudget:3,readTurns:2,invitation:'synthetic',allowMessage:true}},model,wakeNow-60000);
  assert.ok(wakeRev);
  assert.equal(await claimDreamTide(db,replyCv.id,{now:wakeNow,currentModelId:model,busy:false}),null);
  const wake=await claimDreamTide(db,replyCv.id,{now:wakeNow,currentModelId:model,busy:false,segmentedDeliveryRehearsal:true});
  assert.ok(wake);
  assert.equal(await reserveDreamStep(db,wake,0,wakeNow),true);
  assert.equal(await recordDreamStep(db,wake,0,'completed',{},wakeNow),true);
  assert.equal(await reserveDreamTool(db,wake,0,0,'dream_send_message',wakeNow),true);
  const wakeBefore=await getWritableHistoryRehearsal(db,replyCv.id);
  await db.prepare("CREATE TRIGGER coast_runtime_wake_fail BEFORE UPDATE OF target_revision ON coast_history_freeze_rehearsal WHEN NEW.conversation_id='"+replyCv.id+"' BEGIN SELECT RAISE(ABORT,'runtime_wake_rollback'); END").run();
  try{
    await assert.rejects(()=>appendDreamMessage(db,wake,0,0,'wake text',wakeNow),/runtime_wake_rollback/);
    assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).target_revision,wakeBefore.target_revision);
    assert.equal((await sql("SELECT status FROM dream_tide_tool_events WHERE claim_id=? AND step_index=0 AND call_index=0",wake.claimId).first()).status,'claimed');
    assert.equal((await sql("SELECT COUNT(*) AS n FROM dream_tide_arrivals WHERE conversation_id=? AND kind='message'",replyCv.id).first()).n,0);
  }finally{await db.prepare('DROP TRIGGER coast_runtime_wake_fail').run();}
  const sent=await appendDreamMessage(db,wake,0,0,'wake text',wakeNow);
  assert.equal(sent.ok,true);
  assert.equal(await recordDreamTool(db,wake,0,0,{ok:true,record_id:sent.record_id},wakeNow),true);
  assert.equal(await recordDreamTool(db,wake,0,0,{ok:true,record_id:'different'},wakeNow),false);
  assert.equal((await appendDreamMessage(db,wake,0,0,'wake text',wakeNow)).ok,false);
  assert.equal(await recordDreamTool(db,{...wake,revision:'wrong-revision'},0,0,{ok:true,record_id:sent.record_id},wakeNow),false);
  assert.equal(await recordDreamTool(db,{...wake,conversationId:cv.id},0,0,{ok:true,record_id:sent.record_id},wakeNow),false);
  assert.equal(await recordDreamTool(db,{...wake,modelId:'wrong/model'},0,0,{ok:true,record_id:sent.record_id},wakeNow),false);
  const wakeAfter=await getWritableHistoryRehearsal(db,replyCv.id);
  const wakeState=await readSelectedProducerState(db,wakeAfter);
  assert.equal(wakeState.turns.at(-1).wake_activity_id,wake.claimId);
  const readback=await readDreamHistory(db,replyCv.id,{mode:'window',start:wakeState.turns.length-1,count:1,maxTurns:2});
  assert.equal(readback.turns[0].messages[0].id,sent.record_id);
  assert.equal(readback.turns[0].messages[0].content,'wake text');
  assert.equal(readback.turns[0].messages[0].wake_activity_id,wake.claimId);
  assert.equal(wakeState.turns.at(-1).assistant.variantsByUserVariant['0'][0].content,'wake text');
  assert.equal((await sql("SELECT COUNT(*) AS n FROM dream_tide_arrivals WHERE conversation_id=? AND message_id=?",replyCv.id,sent.record_id).first()).n,1);
  assert.equal(await settleDreamTide(db,wake,'completed',wakeNow),true);
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',replyCv.id).first()).state_json,replySource.raw);

  // Actual autonomous executor, with isolated injected provider responses.
  const nextWake=wakeNow+86400000;
  const nextWakeRevision=await armDreamTide(db,replyCv.id,{dailyTime:'12:00',timeZone:'UTC',execution:{tokenBudget:16000,outputLimit:400,toolBudget:3,readTurns:8,invitation:'synthetic executor',allowMessage:true,includeRecentChat:true}},model,nextWake-60000);
  assert.ok(nextWakeRevision);
  const dreamEnv={COAST_CHAT_DB:db,COAST_DREAM_TIDE_ENABLED:'true'};
  const prepareWake=async(_env,input)=>({modelId:model,payload:{model,messages:input.messages,tools:input.tools,max_tokens:input.settings.max_tokens}});
  let invocations=0;
  const invokeWake=async(_env,payload)=>{
    invocations++;
    assert.ok(JSON.stringify(payload.messages).includes('wake text'),'selected history reaches actual executor');
    if(invocations===1){
      assert.deepEqual(payload.tools.map(t=>t.function.name),['dream_send_message']);
      return {model,usage:{prompt_tokens:200,completion_tokens:20,total_tokens:220,cost:0},choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[{id:'runtime-send',type:'function',function:{name:'dream_send_message',arguments:JSON.stringify({body:'executor wake delivered'})}}]}}]};
    }
    assert.ok(payload.messages.some(m=>m.role==='tool'&&JSON.parse(m.content).ok===true));
    return {model,usage:{prompt_tokens:220,completion_tokens:5,total_tokens:225,cost:0},choices:[{finish_reason:'stop',message:{content:'finished'}}]};
  };
  const wakeOptions={currentModelId:model,busy:false,now:nextWake,clock:()=>nextWake,expectedRevision:nextWakeRevision,prepare:prepareWake,invoke:invokeWake,modelEntry:()=>({context_length:32000})};
  assert.equal((await executeDreamTide(dreamEnv,replyCv.id,wakeOptions)).status,'history_authority_unavailable');
  assert.equal(invocations,0);
  const executedWake=await executeDreamTide(dreamEnv,replyCv.id,{...wakeOptions,segmentedExecutionRehearsal:true});
  assert.equal(executedWake.status,'completed');assert.equal(invocations,2);
  assert.equal(executedWake.soil.reason,'segmented_soil_not_supported');
  assert.equal(executedWake.tool_calls,1);
  assert.equal((await sql('SELECT status FROM dream_tide_runs WHERE claim_id=?',executedWake.claimId).first()).status,'completed');
  const executorHistory=await readSelectedProducerState(db,await getWritableHistoryRehearsal(db,replyCv.id));
  assert.equal(executorHistory.turns.at(-1).assistant.variantsByUserVariant['0'][0].content,'executor wake delivered');
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',replyCv.id).first()).state_json,replySource.raw);

  // Actual single-run lease, isolated server-owned text publication.
  const singleSelection=await getWritableHistoryRehearsal(db,replyCv.id);
  const pendingTurn=normalizeState({turns:[{id:'single-turn',user:{variants:[{id:'single-user',content:'ordinary user'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  await writeSelectedHistoryTurn(db,singleSelection,{operation_id:'single-user-write',base_revision:await selectedHistoryRevision(singleSelection),kind:'append',turn_id:pendingTurn.id,turn:pendingTurn});
  assert.equal(await acquireSingleChatRun(db,replyCv.id),null);
  const singleIdentity={conversationId:replyCv.id,turnId:pendingTurn.id,userVariantId:'single-user',messageId:'single-assistant'};
  let singleCalls=0;
  const singleResult=await executeSelectedSingleTextRehearsal(db,singleIdentity,{invoke:async({messages})=>{
    singleCalls++;
    assert.equal(messages.at(-1).content,'ordinary user');
    const active=await getWritableHistoryRehearsal(db,replyCv.id);
    assert.equal(await acquireSingleChatRun(db,replyCv.id,Date.now(),{selected:active}),null);
    const activeRevision=await selectedHistoryRevision(active);
    await assert.rejects(()=>writeSelectedHistoryTurn(db,active,{operation_id:'single-race',base_revision:activeRevision,kind:'delete',turn_id:pendingTurn.id}),e=>e.type==='history_changed');
    return {content:'ordinary assistant',finish_reason:'stop',model_id:'test/text',usage:{prompt_tokens:20,completion_tokens:5,total_tokens:25}};
  }});
  assert.equal(singleResult.status,'completed');assert.equal(singleCalls,1);
  const singleAfter=await getWritableHistoryRehearsal(db,replyCv.id);
  assert.equal(await selectedHistoryRevision(singleAfter),singleResult.history_revision);
  assert.equal((await readSelectedProducerState(db,singleAfter)).turns.at(-1).assistant.variantsByUserVariant['0'][0].content,'ordinary assistant');
  assert.equal(await sql('SELECT claim_id FROM chat_single_runs WHERE conversation_id=?',replyCv.id).first(),null);
  await assert.rejects(()=>executeSelectedSingleTextRehearsal(db,singleIdentity,{invoke:async()=>{throw Error('must not invoke');}}),e=>e.type==='single_reply_branch_changed');
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',replyCv.id).first()).state_json,replySource.raw);
  // The ordinary producer must keep the pending user turn on any failure.
  const faultPending=normalizeState({turns:[{id:'single-fault-turn',user:{variants:[{id:'single-fault-user',content:'pending user'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  await writeSelectedHistoryTurn(db,singleAfter,{operation_id:'single-fault-user-write',base_revision:await selectedHistoryRevision(singleAfter),kind:'append',turn_id:faultPending.id,turn:faultPending});
  const faultIdentity={conversationId:replyCv.id,turnId:faultPending.id,userVariantId:'single-fault-user',messageId:'single-fault-assistant'};
  const faultBefore=await getWritableHistoryRehearsal(db,replyCv.id);
  const faultState=await readSelectedProducerState(db,faultBefore);
  const singleText={content:'only committed when safe',finish_reason:'stop',model_id:'test/text'};
  let faultInvocations=0;
  await db.prepare("CREATE TRIGGER coast_runtime_single_fail BEFORE UPDATE OF target_revision ON coast_history_freeze_rehearsal WHEN NEW.conversation_id='"+replyCv.id+"' BEGIN SELECT RAISE(ABORT,'runtime_single_rollback'); END").run();
  try{
    await assert.rejects(()=>executeSelectedSingleTextRehearsal(db,faultIdentity,{invoke:async()=>{faultInvocations++;return singleText;}}),/runtime_single_rollback/);
    assert.equal(faultInvocations,1);
    assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).target_revision,faultBefore.target_revision);
    assert.deepEqual(await readSelectedProducerState(db,faultBefore),faultState);
    assert.equal(await sql('SELECT claim_id FROM chat_single_runs WHERE conversation_id=?',replyCv.id).first(),null);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=? AND message_id=?',faultBefore.target_id,faultIdentity.messageId).first()).n,0);
  }finally{await db.prepare('DROP TRIGGER coast_runtime_single_fail').run();}
  const singleAbort=new AbortController();
  const abortedSingle=await executeSelectedSingleTextRehearsal(db,faultIdentity,{signal:singleAbort.signal,invoke:async()=>{singleAbort.abort();return singleText;}});
  assert.equal(abortedSingle.status,'cancelled');
  assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).target_revision,faultBefore.target_revision);
  assert.equal(await sql('SELECT claim_id FROM chat_single_runs WHERE conversation_id=?',replyCv.id).first(),null);
  // Recover an expired lease during provider work, then reject its late result.
  await assert.rejects(()=>executeSelectedSingleTextRehearsal(db,faultIdentity,{now:1,invoke:async()=>{
    await recoverSingleChatRuns(db,Date.now());
    return singleText;
  }}));
  assert.equal((await getWritableHistoryRehearsal(db,replyCv.id)).target_revision,faultBefore.target_revision);
  assert.deepEqual(await readSelectedProducerState(db,faultBefore),faultState);
  assert.equal(await sql('SELECT claim_id FROM chat_single_runs WHERE conversation_id=?',replyCv.id).first(),null);
  assert.equal((await sql('SELECT state_json FROM conversation_states WHERE conversation_id=?',replyCv.id).first()).state_json,replySource.raw);

  // Exercise real browser transport against the actual D1 HTTP router.
  let dropResponse=false,lastBody=null,posts=0;
  const clientFetch=async(url,options={})=>{
    const headers=new Headers(options.headers);headers.set('Origin','https://coast.test');
    const response=await routeChatApi(new Request(new URL(url,'https://coast.test'),{...options,headers}),{COAST_CHAT_DB:db,COAST_HISTORY_REHEARSAL_READ:'1',COAST_HISTORY_REHEARSAL_WRITE:'1'});
    if(options.method==='POST'){
      posts++;lastBody=options.body;
      if(dropResponse){dropResponse=false;await response.arrayBuffer();throw Error('synthetic network loss after commit');}
    }
    return response;
  };
  const localJournal=new Map();
  const browserStorage={get length(){return localJournal.size;},key:i=>[...localJournal.keys()][i]??null,getItem:k=>localJournal.get(k)??null,setItem:(k,v)=>localJournal.set(k,v),removeItem:k=>localJournal.delete(k)};
  const client=createSelectedHistoryClient(replyCv.id,{fetcher:clientFetch,storage:browserStorage});
  const clientPage=await client.page({limit:2});
  assert.equal(clientPage.write_contract.version,1);assert.equal(clientPage.write_contract.max_body_bytes,2*1024*1024);
  const clientTurn=normalizeState({turns:[{id:'client-turn',user:{variants:[{id:'client-u',content:'client original'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  const op=client.prepare(clientPage,{kind:'append',turnId:clientTurn.id,turn:clientTurn,operationId:'client-retry'});
  clientTurn.user.variants[0].content='not the original';
  dropResponse=true;
  await assert.rejects(()=>client.submit(op),/synthetic network loss/);
  const firstBody=lastBody;
  const afterRefresh=createSelectedHistoryClient(replyCv.id,{fetcher:clientFetch,storage:browserStorage});
  assert.equal(posts,1);
  const pending=await afterRefresh.pending();
  assert.equal(pending.length,1);assert.equal(pending[0].operationId,op.operationId);
  const recoveredOp=await afterRefresh.recover(pending[0].operationId);
  assert.equal(recoveredOp.body,firstBody);assert.equal(posts,1);
  const clientReceipt=await afterRefresh.submit(recoveredOp);
  assert.equal(clientReceipt.recovery_pending,false);assert.equal((await afterRefresh.pending()).length,0);
  assert.equal(lastBody,firstBody);assert.equal(posts,2);assert.equal(clientReceipt.replayed,true);
  const checkedPage=await client.page({revision:clientReceipt.history_revision,limit:2});
  const checkedTurn=await client.turn(checkedPage.turns.at(-1),checkedPage.history_revision);
  assert.equal(checkedTurn.user.variants[0].content,'client original');
  const stale=client.prepare(clientPage,{kind:'append',turnId:'stale-turn',turn:{...clientTurn,id:'stale-turn'},operationId:'stale-client'});
  await assert.rejects(()=>client.submit(stale),e=>e.type==='history_changed');
  assert.equal((await afterRefresh.pending()).length,1);
  const savedEntry=[...localJournal.entries()][0];
  localJournal.set(savedEntry[0],savedEntry[1].replace('not the original','changed contents'));
  const beforeCorrupt=posts;
  await assert.rejects(()=>afterRefresh.recover(stale.operationId),e=>e.type==='history_recovery_unavailable');
  assert.equal(posts,beforeCorrupt);
  localJournal.set(...savedEntry);
  const quotaClient=createSelectedHistoryClient(replyCv.id,{fetcher:clientFetch,storage:{getItem:()=>null,setItem:()=>{throw Error('quota');}}});
  const quotaOp=quotaClient.prepare(checkedPage,{kind:'delete',turnId:clientTurn.id,operationId:'quota-protection'});
  await assert.rejects(()=>quotaClient.submit(quotaOp),e=>e.type==='history_recovery_unavailable');
  assert.equal(posts,beforeCorrupt);

  const noWrite=await (await routeChatApi(new Request('https://coast.test/api/chat/history?view=page&conversation_id='+replyCv.id),{COAST_CHAT_DB:db,COAST_HISTORY_REHEARSAL_READ:'1'})).json();
  assert.equal(Object.hasOwn(noWrite,'write_contract'),false);
  assert.throws(()=>client.prepare(noWrite,{kind:'delete',turnId:clientTurn.id}),e=>e.type==='history_authority_unavailable');
  const legacyClient=createSelectedHistoryClient(cv.id,{fetcher:clientFetch});
  const legacyPage=await legacyClient.page();
  assert.throws(()=>legacyClient.prepare(legacyPage,{kind:'delete',turnId:'t-0'}),e=>e.type==='history_authority_unavailable');
  const refused=await clientFetch('/api/chat/history?operation=turn&conversation_id='+cv.id,{method:'POST',headers:{'Content-Type':'application/json','X-Coast-History-Authority':'d1-segmented-v1'},body:op.body});
  assert.equal(refused.status,409);

  // Search must inspect the selected head, not the frozen original JSON.
  const searchNew=await searchChatMessages(db,{q:'client original'});
  assert.ok(searchNew.results.some(x=>x.conversation_id===replyCv.id&&x.message_id==='client-u'));
  const locatedHit=searchNew.results.find(x=>x.conversation_id===replyCv.id&&x.message_id==='client-u');
  assert.equal(locatedHit.history_source,'d1-segmented-v1');
  const locatePage=await client.page({revision:locatedHit.history_revision,before:locatedHit.history_position+1,limit:1});
  assert.equal(locatePage.turns[0].turn_id,locatedHit.turn_id);
  assert.equal((await client.turn(locatePage.turns[0],locatePage.history_revision)).user.variants[0].id,locatedHit.message_id);
  const searchWake=await searchChatMessages(db,{q:'executor wake delivered'});
  assert.ok(searchWake.results.some(x=>x.conversation_id===replyCv.id&&x.role==='assistant'));
  const searchAssistant=await searchChatMessages(db,{q:'ordinary assistant'});
  assert.ok(searchAssistant.results.some(x=>x.message_id==='single-assistant'));
  const currentSearch=await getWritableHistoryRehearsal(db,replyCv.id);
  await writeSelectedHistoryTurn(db,currentSearch,{operation_id:'search-delete-client',base_revision:await selectedHistoryRevision(currentSearch),kind:'delete',turn_id:'client-turn'});
  const searchDeleted=await searchChatMessages(db,{q:'client original'});
  assert.ok(!searchDeleted.results.some(x=>x.conversation_id===replyCv.id&&x.message_id==='client-u'));

  // Actual archive export must see the current head, not frozen source bytes.
  const archiveSelection=await getWritableHistoryRehearsal(db,replyCv.id);
  const archive=await readArchiveChat(db,replyCv.id);
  const archiveState=JSON.parse(archive.history_json);
  assert.deepEqual(archiveState,await readSelectedProducerState(db,archiveSelection));
  assert.equal(archive.history_updated_at,archiveSelection.history_updated_at);
  assert.ok(archiveState.turns.some(t=>t.id==='single-turn'));
  assert.ok(!archiveState.turns.some(t=>t.id==='client-turn'));
  assert.notEqual(archive.history_json,replySource.raw);
  await assert.rejects(()=>readSelectedProducerState(db,archiveSelection,{maxBytes:1}),e=>e.type==='history_read_capacity');
  const archiveLease=await acquireSingleChatRun(db,replyCv.id,Date.now(),{selected:archiveSelection});
  assert.ok(archiveLease);
  await assert.rejects(()=>readArchiveChat(db,replyCv.id),e=>e.type==='archive_history_changed');
  await sql('DELETE FROM chat_single_runs WHERE conversation_id=? AND claim_id=?',replyCv.id,archiveLease.claimId).run();
  // An existing original with a now-deleted turn must not appear linked.
  await ensureChatAttachmentSchema(db);
  await sql('INSERT INTO chat_attachments(id,conversation_id,turn_id,kind,name,mime,size,data,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)','runtime-media-deleted',replyCv.id,'client-turn','file','runtime-source.txt','text/plain',1,new Uint8Array([65]),Date.now(),Date.now()).run();
  const mediaResult=await listMediaLibrary(db,{kind:'file',q:'runtime-source.txt'});
  const mediaItem=mediaResult.items.find(x=>x.id==='runtime-media-deleted');
  assert.equal(mediaItem.origin_status,'missing');assert.equal(mediaItem.message_id,null);

  // Real treasure writes follow the selected message identity, not old bytes.
  const collected=await saveTreasure(db,{kind:'text',conversation_id:replyCv.id,source_id:'single-assistant',notes:'runtime treasure'});
  assert.equal(collected.message_id,'single-assistant');
  assert.equal(collected.role,'assistant');
  assert.equal(collected.excerpt,'ordinary assistant');
  await assert.rejects(()=>resolveTreasureSource(db,{kind:'text',conversation_id:replyCv.id,source_id:'client-u'}),e=>e.type==='source_not_found');
  await assert.rejects(()=>saveTreasure(db,{kind:'file',conversation_id:replyCv.id,source_id:'runtime-media-deleted'}),e=>e.type==='source_not_found');
  await assert.rejects(()=>readSelectedProducerState(db,archiveSelection,{maxTurns:0}),e=>e.type==='history_read_capacity');

  // Actual cross-window context, snapshot and metadata consumers.
  const currentSelected=await getWritableHistoryRehearsal(db,replyCv.id);
  const latestMeta=await getConversation(db,replyCv.id);
  assert.equal(Date.parse(latestMeta.updated_at),currentSelected.history_updated_at);
  assert.equal(Date.parse((await listConversations(db)).find(c=>c.id===replyCv.id).updated_at),currentSelected.history_updated_at);
  assert.deepEqual(await readSnapshotConversation(db,replyCv.id),await readSelectedProducerState(db,currentSelected));
  const crossRead=await readCrossWindow(db,{mode:'manual',current_conversation_id:cv.id,messages:[{conversation_id:replyCv.id,message_id:'single-assistant'}]});
  assert.equal(crossRead.total_loaded_messages,1);
  assert.equal(crossRead.items[0].messages[0].content,'ordinary assistant');
  const crossWake=await searchCrossWindowMessages(db,{query:'executor wake delivered',currentConversationId:cv.id});
  assert.ok(crossWake.hits.some(x=>x.conversation_id===replyCv.id&&x.role==='assistant'));
  const crossSources=await listCrossWindowSources(db,{currentConversationId:cv.id});
  assert.ok(crossSources.sources.find(x=>x.conversation_id===replyCv.id).readable);
  const crossDeleted=await readCrossWindow(db,{mode:'manual',current_conversation_id:cv.id,messages:[{conversation_id:replyCv.id,message_id:'client-u'}]});
  assert.equal(crossDeleted.total_loaded_messages,0);
  // Automatic soil publication and its immutable snapshot share the
  // selected history guard. No external provider call is made.
  const soilBefore=await readSoil(db,replyCv.id);
  const soilOptions={automatic:true,expectedRevision:soilBefore.revision,expectedHistoryUpdatedAt:currentSelected.history_updated_at,snapshotBranch:{turn_id:'single-turn',assistant:{id:'single-assistant',model_id:'test/text'}}};
  await assert.rejects(()=>writeSoil(db,replyCv.id,{current_text:'not authorized'},soilOptions),e=>e.type==='history_authority_unavailable');
  const soilWritten=await writeSoil(db,replyCv.id,{current_text:'selected history soil',organized_through_turn_id:'single-turn'},{...soilOptions,historySelection:currentSelected});
  assert.equal(soilWritten.current_text,'selected history soil');
  assert.equal(soilWritten.source_assistant_id,'single-assistant');
  assert.ok((await listSoilSnapshots(db,replyCv.id)).snapshots.some(x=>x.assistant_message_id==='single-assistant'&&x.current_text==='selected history soil'));
  await assert.rejects(()=>writeSoil(db,replyCv.id,{current_text:'stale soil'},{...soilOptions,historySelection:currentSelected}),e=>e.type==='reply_sequence_soil_stale');

  // Selected legacy hearts are discovered even when frozen bytes did not
  // contain the favorite. Re-running migration never overwrites the record.
  const heartTurn=normalizeState({turns:[{id:'heart-turn',user:{variants:[{id:'heart-user',content:'heart user'}]},assistant:{variantsByUserVariant:{0:[{id:'heart-assistant',content:'heart original',favorite:true,finish_reason:'stop'}]}}}]}).turns[0];
  const heartBase=await getWritableHistoryRehearsal(db,replyCv.id);
  await writeSelectedHistoryTurn(db,heartBase,{operation_id:'heart-append',base_revision:await selectedHistoryRevision(heartBase),kind:'append',turn_id:heartTurn.id,turn:heartTurn});
  const hearts=await inspectLegacyHearts(db,{apply:true});
  assert.ok(hearts.inserted>=1);
  const heartRow=await sql('SELECT * FROM coast_vault_treasures WHERE conversation_id=? AND message_id=?',replyCv.id,'heart-assistant').first();
  assert.equal(heartRow.excerpt,'heart original');
  assert.equal((await inspectLegacyHearts(db,{apply:true})).inserted,0);
  // A restore plan prepared at one head cannot insert after the source changes.
  await sql('DELETE FROM coast_vault_treasures WHERE id=?',heartRow.id).run();
  const restoreId='vault_treasures:'+await digestBytes(new TextEncoder().encode(JSON.stringify([heartRow.id])));
  const vaultPlan=await prepareArchiveVault(db,{id:restoreId,dependencies:['chat/'+replyCv.id]},{kind:'vault_treasures',data:heartRow},{application_id:'com.elementeracoast.source'});
  assert.equal(vaultPlan.historyFenced,true);
  const heartHead=await getWritableHistoryRehearsal(db,replyCv.id);
  await writeSelectedHistoryTurn(db,heartHead,{operation_id:'heart-delete',base_revision:await selectedHistoryRevision(heartHead),kind:'delete',turn_id:heartTurn.id});
  assert.equal((await db.batch(vaultPlan.statements))[0].meta.changes,0);
  assert.equal((await inspectLegacyHearts(db,{apply:true})).inserted,0);
  assert.equal(await sql('SELECT id FROM coast_vault_treasures WHERE id=?',heartRow.id).first(),null);

  // Actual HTTP entry: the provider substitute is injected by the test
  // harness only, never from request JSON or deployment configuration.
  const httpTurn=normalizeState({turns:[{id:'http-single-turn',user:{variants:[{id:'http-single-u',content:'HTTP persisted question'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  const httpBase=await getWritableHistoryRehearsal(db,replyCv.id);
  const httpAppend=await writeSelectedHistoryTurn(db,httpBase,{operation_id:'http-single-user',base_revision:await selectedHistoryRevision(httpBase),kind:'append',turn_id:httpTurn.id,turn:httpTurn});
  const httpInput={conversation_id:replyCv.id,source_turn_id:httpTurn.id,user_variant_id:'http-single-u',message_id:'http-single-a',base_revision:httpAppend.history_revision,history_text_only:true,model:'test/text'};
  let httpCalls=0;
  const httpEnv={COAST_CHAT_DB:db,COAST_HISTORY_REHEARSAL_READ:'1',COAST_HISTORY_REHEARSAL_WRITE:'1',COAST_HISTORY_REHEARSAL_GENERATE:'1'};
  const callHttp=(input=httpInput,env=httpEnv,invoke=async({messages})=>{httpCalls++;assert.equal(messages.at(-1).content,'HTTP persisted question');return {content:'HTTP saved response',finish_reason:'stop',model_id:'test/text'};})=>routeChatApi(new Request('https://coast.test/api/chat',{method:'POST',headers:{Origin:'https://coast.test','Content-Type':'application/json'},body:JSON.stringify(input)}),env,{selectedTextInvoke:invoke});
  assert.equal((await callHttp(httpInput,{...httpEnv,COAST_HISTORY_REHEARSAL_GENERATE:'0'})).status,409);
  assert.equal((await callHttp({...httpInput,messages:[{role:'user',content:'forged'}]})).status,400);
  assert.equal(httpCalls,0);
  const httpReceipt=await (await callHttp()).json();
  assert.equal(httpReceipt.status,'completed');assert.equal(httpReceipt.replayed,false);assert.equal(httpCalls,1);
  const httpReplay=await (await callHttp()).json();
  assert.equal(httpReplay.replayed,true);assert.equal(httpReplay.history_revision,httpReceipt.history_revision);assert.equal(httpCalls,1);
  const httpState=await readSelectedProducerState(db,await getWritableHistoryRehearsal(db,replyCv.id));
  assert.equal(httpState.turns.at(-1).assistant.variantsByUserVariant['0'][0].content,'HTTP saved response');
  assert.equal((await callHttp({...httpInput,model:'test/other'})).status,409);
  assert.equal(httpCalls,1);

  // Browser generation journal: lost response -> read-only status check.
  const journalTurn=normalizeState({turns:[{id:'journal-generation-turn',user:{variants:[{id:'journal-generation-u',content:'journal question'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  const journalBase=await getWritableHistoryRehearsal(db,replyCv.id);
  await writeSelectedHistoryTurn(db,journalBase,{operation_id:'journal-generation-user',base_revision:await selectedHistoryRevision(journalBase),kind:'append',turn_id:journalTurn.id,turn:journalTurn});
  let generationPosts=0,dropGeneration=true,generationCalls=0;
  const generationFetch=async(url,options={})=>{
    const response=await routeChatApi(new Request(new URL(url,'https://coast.test'),{...options,headers:{...options.headers,Origin:'https://coast.test'}}),httpEnv,{selectedTextInvoke:async({messages})=>{
      generationCalls++;assert.equal(messages.at(-1).content,'journal question');return {content:'journal saved response',finish_reason:'stop',model_id:'test/text'};
    }});
    if(options.method==='POST'){generationPosts++;if(dropGeneration){dropGeneration=false;await response.arrayBuffer();throw Error('lost generation receipt');}}
    return response;
  };
  const generationClient=createSelectedHistoryClient(replyCv.id,{fetcher:generationFetch,storage:browserStorage});
  const generationPage=await generationClient.page();
  assert.equal(generationPage.write_contract.generation,'single-text-v1');
  const generationOp=generationClient.prepareGeneration(generationPage,{turnId:journalTurn.id,userVariantId:'journal-generation-u',messageId:'journal-generation-a',model:'test/text'});
  await assert.rejects(()=>generationClient.submitGeneration(generationOp),/lost generation receipt/);
  const reloadedGeneration=createSelectedHistoryClient(replyCv.id,{fetcher:generationFetch,storage:browserStorage});
  const pendingGeneration=(await reloadedGeneration.pending()).find(p=>p.kind==='generate');
  assert.equal(pendingGeneration.operationId,generationOp.operationId);
  const recoveredGeneration=await reloadedGeneration.recover(pendingGeneration.operationId);
  await assert.rejects(()=>reloadedGeneration.submitGeneration(recoveredGeneration),e=>e.type==='single_reply_attempt_unconfirmed');
  const generationStatus=await reloadedGeneration.inspectGeneration(recoveredGeneration);
  assert.equal(generationStatus.status,'completed');assert.equal(generationStatus.recovery_pending,false);
  assert.equal(generationPosts,1);assert.equal(generationCalls,1);
  assert.ok(!(await reloadedGeneration.pending()).some(p=>p.kind==='generate'));

  {
  // A provider failure leaves a durable uncertain attempt. Status checks
  // and repeating the original POST must never execute that attempt again.
  const failedTurn=normalizeState({turns:[{id:'http-failed-turn',user:{variants:[{id:'http-failed-u',content:'question retained after failure'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
  const failedBase=await getWritableHistoryRehearsal(db,replyCv.id);
  const failedAppend=await writeSelectedHistoryTurn(db,failedBase,{operation_id:'http-failed-user',base_revision:await selectedHistoryRevision(failedBase),kind:'append',turn_id:failedTurn.id,turn:failedTurn});
  const failedInput={...httpInput,source_turn_id:failedTurn.id,user_variant_id:'http-failed-u',message_id:'http-failed-a',base_revision:failedAppend.history_revision};
  let failedCalls=0;
  const failedInvoke=async()=>{failedCalls++;return {content:'incomplete reply',finish_reason:'length',model_id:'test/text'};};
  const staleInput={...failedInput,base_revision:httpReceipt.history_revision};
  assert.equal((await callHttp(staleInput,httpEnv,failedInvoke)).status,409);
  assert.equal(failedCalls,0);
  const statusQuery=async input=>routeChatApi(new Request('https://coast.test/api/chat/history?'+new URLSearchParams({operation:'single-status',conversation_id:input.conversation_id,message_id:input.message_id,request_sha:await digestBytes(new TextEncoder().encode(JSON.stringify(input)))})),httpEnv);
  assert.equal((await (await statusQuery(failedInput)).json()).status,'not_claimed');
  assert.equal((await callHttp(failedInput,httpEnv,failedInvoke)).status,409);
  assert.equal(failedCalls,1);
  assert.equal((await (await statusQuery(failedInput)).json()).status,'unconfirmed');
  assert.equal((await callHttp(failedInput,httpEnv,failedInvoke)).status,409);
  assert.equal(failedCalls,1);
  const afterFailed=await getWritableHistoryRehearsal(db,replyCv.id);
  assert.equal(await selectedHistoryRevision(afterFailed),failedAppend.history_revision);
  const afterFailedState=await readSelectedProducerState(db,afterFailed);
  assert.equal(afterFailedState.turns.at(-1).user.variants[0].content,'question retained after failure');
  assert.equal(afterFailedState.turns.at(-1).assistant.variantsByUserVariant['0'].length,0);
  assert.equal(await sql('SELECT claim_id FROM chat_single_runs WHERE conversation_id=?',replyCv.id).first(),null);
  assert.equal((await statusQuery({...failedInput,model:'test/wrong'})).status,409);

  const abandonHttp=async(input)=>routeChatApi(new Request('https://coast.test/api/chat/history?'+new URLSearchParams({operation:'single-abandon',conversation_id:input.conversation_id}),{method:'POST',headers:{Origin:'https://coast.test','Content-Type':'application/json'},body:JSON.stringify({message_id:input.message_id,request_sha:await digestBytes(new TextEncoder().encode(JSON.stringify(input)))})}),httpEnv);
  const activeLease=await acquireSingleChatRun(db,replyCv.id,Date.now(),{selected:afterFailed});
  assert.ok(activeLease);
  assert.equal((await abandonHttp(failedInput)).status,409);
  await sql('DELETE FROM chat_single_runs WHERE conversation_id=? AND claim_id=?',replyCv.id,activeLease.claimId).run();
  assert.equal((await (await abandonHttp(failedInput)).json()).status,'abandoned');
  assert.equal((await (await statusQuery(failedInput)).json()).status,'abandoned');
  assert.equal((await callHttp(failedInput,httpEnv,failedInvoke)).status,409);
  assert.equal(failedCalls,1);
  assert.equal((await abandonHttp(httpInput)).status,409);
  const nextInput={...failedInput,message_id:'http-failed-new-attempt'};
  const nextReceipt=await (await callHttp(nextInput,httpEnv,async()=>({content:'explicit new response',finish_reason:'stop',model_id:'test/text'}))).json();
  assert.equal(nextReceipt.status,'completed');
  }

  {
    // Actual V2 ZIP collector, verified history HTTP reader, and isolated
    // restore staging on D1. Other module coverage intentionally partial.
    const largeArchiveTurn=normalizeState({turns:[{id:'large-archive-turn',user:{variants:[{id:'large-archive-u',content:'海'.repeat(540000)}]},assistant:{variantsByUserVariant:{0:[{id:'large-archive-a',content:'large archive reply',finish_reason:'stop'}]}}}]}).turns[0];
    const largeArchiveBase=await getWritableHistoryRehearsal(db,replyCv.id);
    await writeSelectedHistoryTurn(db,largeArchiveBase,{operation_id:'large-archive-turn',base_revision:await selectedHistoryRevision(largeArchiveBase),kind:'append',turn_id:largeArchiveTurn.id,turn:largeArchiveTurn});
    await assert.rejects(()=>readArchiveChat(db,replyCv.id),e=>e.type==='history_read_capacity'||e.type==='archive_history_capacity');
    const archiveEnv={...httpEnv,COAST_HISTORY_REHEARSAL_ARCHIVE:'1'};
    const archiveFetch=async(path,options={})=>routeArchiveV2(new Request(new URL(path,'https://coast.test'),options),archiveEnv,{owner:true});
    const readHeader=async cid=>{const r=await archiveFetch('/api/archive/v2/records/chat/'+cid+'/segmented');assert.equal(r.status,200);return r.json();};
    const header=(await readHeader(replyCv.id)).segmented;
    const parts=[],sink={write:async b=>parts.push(b.slice()),close:async()=>{},abort:async()=>{parts.length=0;}};
    const empty=async()=>({items:[],next_cursor:null});
    const archived=await collectArchiveV2({sink,applicationId:'com.elementeracoast.source',transport:{
      capabilities:async()=>({manifest_modules:MODULES,record_modules:['chat'],detail_modules:{},segmented_archive_rehearsal:true}),
      recordPage:async()=>({items:[{id:replyCv.id}],next_cursor:null}),segmentedChat:readHeader,
      segmentedReader:cid=>createSegmentedHistoryReader(cid,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)}),
      chat:async()=>{throw Error('must not use legacy chat');},attachmentPage:empty,dogtalkPage:empty,validateManifest:validateArchiveManifest
    }});
    const opened=await openArchiveV2(new Blob(parts),validateArchiveManifest);
    assert.deepEqual(opened.manifest,archived);
    const session=await createArchiveSession(db);
    const verifyRequest=manifest=>archiveFetch('/api/archive/v2/sessions/'+session.id+'/segmented-verify/'+replyCv.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manifest})});
    assert.notEqual((await verifyRequest(archived)).status,200);

    for(const d of archived.objects){await registerArchiveObject(db,session.id,d);let i=0;for await(const chunk of opened.objectChunks(d))await putArchiveChunk(db,session.id,d.object_sha256,i++,chunk);}
    const verify=await archiveFetch('/api/archive/v2/sessions/'+session.id+'/segmented-verify/'+replyCv.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manifest:archived})});
    assert.equal(verify.status,200,await verify.clone().text());
    const report=await verify.json();assert.equal(report.content_verified,true);assert.equal(report.can_commit,false);assert.equal(report.turns,header.total_turns);assert.ok(report.bytes>1500000);
    const dependencyRequest=manifest=>archiveFetch('/api/archive/v2/sessions/'+session.id+'/segmented-dependencies/'+replyCv.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manifest})});
    const media=await encodeRecordObject({fixture:'detached file original'});
    const related=await encodeRecordObject({kind:'attachment',data:{id:'archive-dependency-file',conversation_id:replyCv.id,turn_id:null,kind:'file',name:'original.txt',mime:'text/plain',size:media.descriptor.size,created_at:1,updated_at:1}});
    const withRelated=structuredClone(archived);
    withRelated.objects.push(media.descriptor,related.descriptor);
    withRelated.records.push({module:'attachments',id:'archive-dependency-file',record_object:related.descriptor.object_sha256,media_objects:[media.descriptor.object_sha256],dependencies:['chat/'+replyCv.id]});
    withRelated.modules.find(m=>m.module==='attachments').count++;
    const upload=async value=>{await registerArchiveObject(db,session.id,value.descriptor);for(const [i,chunk] of value.chunks.entries())await putArchiveChunk(db,session.id,value.descriptor.object_sha256,i,chunk);};
    await upload(related);
    assert.notEqual((await dependencyRequest(withRelated)).status,200);
    await upload(media);
    const dep=await dependencyRequest(withRelated);
    assert.equal(dep.status,200,await dep.clone().text());
    const depReport=await dep.json();assert.equal(depReport.related_records,1);assert.equal(depReport.binary_bytes,media.descriptor.size);assert.equal(depReport.can_commit,false);
    // A genuine message-linked original must be present and belong to the
    // declared turn. Build its own byte-verified segmented root, not just a
    // detached file entry with a plausible conversation ID.
    const baseRoot=archived.records.find(r=>r.module==='chat');
    const rootBytes=[];for await(const b of opened.objectChunks(archived.objects.find(o=>o.object_sha256===baseRoot.record_object)))rootBytes.push(b);
    const baseValue=JSON.parse(await new Blob(rootBytes).text()).data;
    const linkedTurn=structuredClone(largeArchiveTurn);
    linkedTurn.user.variants[0].attachments=[{id:'archive-dependency-file',type:'file',name:'original.txt',mime:'text/plain',size:media.descriptor.size,storage_key:'chat-attachment:archive-dependency-file',created_at:new Date(1).toISOString()}];
    const linkedObject=await encodeRecordObject(linkedTurn);
    const linkedRootValue={...baseValue,total_turns:1,turns:[{position:0,turn_id:linkedTurn.id,byte_length:linkedObject.descriptor.size,sha256:await digestBytes(new TextEncoder().encode(JSON.stringify(linkedTurn))),object_sha256:linkedObject.descriptor.object_sha256}],ledger:{...baseValue.ledger,identities:baseValue.ledger.identities.filter(x=>x.turn_id===linkedTurn.id),retired_turns:[],legacy_receipts:[],published_operations:[],generation_attempts:[],generation_abandonments:[]}};
    delete linkedRootValue.dream_tide;
    const linkedRoot=await encodeRecordObject({kind:'chat_segmented_v1',data:linkedRootValue});
    const linkedMeta={id:'archive-dependency-file',conversation_id:replyCv.id,turn_id:linkedTurn.id,kind:'file',name:'original.txt',mime:'text/plain',size:media.descriptor.size,created_at:1,updated_at:1};
    const linkedRecord=await encodeRecordObject({kind:'attachment',data:linkedMeta});
    for(const o of [linkedObject,linkedRoot,linkedRecord])await upload(o);
    const linkedManifest=structuredClone(archived);
    linkedManifest.records=[{...baseRoot,record_object:linkedRoot.descriptor.object_sha256,media_objects:[linkedObject.descriptor.object_sha256]},{module:'attachments',id:linkedMeta.id,record_object:linkedRecord.descriptor.object_sha256,media_objects:[media.descriptor.object_sha256],dependencies:['chat/'+replyCv.id]}];
    linkedManifest.objects=[linkedRoot.descriptor,linkedObject.descriptor,linkedRecord.descriptor,media.descriptor];
    for(const module of linkedManifest.modules)module.count=['chat','attachments'].includes(module.module)?1:0;
    const linkedResult=await dependencyRequest(linkedManifest);assert.equal(linkedResult.status,200,await linkedResult.clone().text());assert.equal((await linkedResult.json()).referenced_originals_verified,true);
    const missingLinked=structuredClone(linkedManifest);missingLinked.records.pop();missingLinked.objects=missingLinked.objects.slice(0,2);missingLinked.modules.find(m=>m.module==='attachments').count=0;
    assert.notEqual((await dependencyRequest(missingLinked)).status,200);
    for(const bad of [{...linkedMeta,name:'different.txt'},{...linkedMeta,conversation_id:'wrong-conversation'},{...linkedMeta,turn_id:'wrong-turn'},{...linkedMeta,created_at:-1}]){
      const wrong=await encodeRecordObject({kind:'attachment',data:bad});await upload(wrong);
      const manifest=structuredClone(linkedManifest);manifest.records[1].record_object=wrong.descriptor.object_sha256;manifest.objects[2]=wrong.descriptor;
      assert.notEqual((await dependencyRequest(manifest)).status,200);
    }
    const unlinked=structuredClone(linkedManifest);unlinked.records[1].dependencies=[];
    assert.notEqual((await dependencyRequest(unlinked)).status,200);
    const changed=structuredClone(archived);
    changed.records.find(r=>r.module==='chat').media_objects.reverse();
    assert.equal((await verifyRequest(changed)).status,409);
    assert.equal((await readHeader(replyCv.id)).segmented.history_revision,header.history_revision);
    const step=async(manifest=archived)=>archiveFetch('/api/archive/v2/sessions/'+session.id+'/segmented-verify/'+replyCv.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manifest,step:true})});
    const firstStep=await step();assert.equal(firstStep.status,200,await firstStep.clone().text());const progress=await firstStep.json();
    assert.equal(progress.checked_turns,1);
    assert.equal(progress.content_verified,header.total_turns===1);
    assert.equal((await step(changed)).status,409);
    let stepReport=progress;
    while(!stepReport.content_verified){const next=await step();assert.equal(next.status,200,await next.clone().text());const result=await next.json();assert.equal(result.checked_turns,stepReport.checked_turns+1);stepReport=result;}
    assert.equal(stepReport.bytes,report.bytes);assert.equal(stepReport.messages,report.messages);assert.equal(stepReport.can_commit,false);
    assert.equal((await (await step()).json()).checked_turns,header.total_turns);
    const rebuild=()=>archiveFetch('/api/archive/v2/sessions/'+session.id+'/segmented-rebuild/'+replyCv.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manifest:archived})});
    let rebuilt=null;
    for(let i=0;i<header.total_turns;i++){
      const response=await rebuild();assert.equal(response.status,200,await response.clone().text());
      const next=await response.json();assert.equal(next.checked_turns,i+1);assert.equal(next.can_commit,false);
      if(rebuilt)assert.equal(next.target_id,rebuilt.target_id);
      rebuilt=next;
    }
    assert.equal(rebuilt.verified_turns,1);
    while(!rebuilt.isolated_restored){
      const response=await rebuild();assert.equal(response.status,200,await response.clone().text());
      const next=await response.json();assert.equal(next.target_id,rebuilt.target_id);
      assert.equal(next.checked_turns,header.total_turns);assert.equal(next.verified_turns,rebuilt.verified_turns+1);
      rebuilt=next;
    }
    assert.equal(rebuilt.isolated_restored,true);
    assert.equal(rebuilt.identity_ledger_verified,true);
    assert.ok(header.ledger.identities.some(x=>x.message_id==='client-u'));
    assert.ok(header.ledger.retired_turns.some(x=>x.turn_id==='client-turn'));
    assert.ok(header.ledger.generation_abandonments.some(x=>x.message_id==='http-failed-a'&&typeof x.selection_epoch==='string'&&!Object.hasOwn(x,'token')));
    assert.ok(header.ledger.published_operations.some(x=>x.kind==='delete'&&x.turn_id==='client-turn'));
    const retiredIdentity=await sql('SELECT turn_id,role FROM coast_history_inc_message_ids WHERE conversation_id=? AND message_id=?',rebuilt.target_id,'client-u').first();
    assert.deepEqual(retiredIdentity,{turn_id:'client-turn',role:'user'});
    assert.equal(await sql('SELECT turn_id FROM coast_history_inc_turns WHERE conversation_id=? AND turn_id=?',rebuilt.target_id,'client-turn').first(),null);
    assert.ok(await sql('SELECT turn_id FROM coast_history_inc_retired_turns WHERE conversation_id=? AND turn_id=?',rebuilt.target_id,'client-turn').first());
    const restoreHead=await sql('SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',rebuilt.target_id).first();
    const resurrect=normalizeState({turns:[{id:'client-turn',user:{variants:[{id:'never-used-new-id',content:'must not revive old turn'}]},assistant:{variantsByUserVariant:{0:[]}}}]}).turns[0];
    const resurrectOp=await describeIncrementalOperation({operationId:'restore-resurrection-test',baseRevision:restoreHead.revision,kind:'append',turnId:resurrect.id,turn:resurrect});
    await stageIncrementalManifest(db,rebuilt.target_id,resurrectOp);
    await stageIncrementalPart(db,rebuilt.target_id,resurrectOp.operationId,0,new TextEncoder().encode(JSON.stringify(resurrect)));
    await assert.rejects(()=>publishIncrementalOperation(db,rebuilt.target_id,resurrectOp.operationId),/incremental_publish_conflict/);
    assert.equal((await sql('SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',rebuilt.target_id).first()).revision,restoreHead.revision);
    assert.equal(rebuilt.verified_turns,header.total_turns);
    assert.equal((await (await rebuild()).json()).target_id,rebuilt.target_id);
    assert.equal(await sql('SELECT id FROM conversations WHERE id=?',rebuilt.target_id).first(),null);
    const isolated=await sql('SELECT revision,next_position FROM coast_history_inc_heads WHERE conversation_id=?',rebuilt.target_id).first();
    assert.equal(isolated.next_position,header.total_turns);
    const isolatedLarge=await sql('SELECT o.byte_length,o.sha256 FROM coast_history_inc_turns t JOIN coast_history_inc_ops o ON o.conversation_id=t.conversation_id AND o.op_id=t.op_id WHERE t.conversation_id=? AND t.turn_id=?',rebuilt.target_id,largeArchiveTurn.id).first();
    assert.ok(isolatedLarge.byte_length>1500000);
    assert.equal(isolatedLarge.sha256,await digestBytes(new TextEncoder().encode(JSON.stringify(largeArchiveTurn))));
    assert.equal((await readHeader(replyCv.id)).segmented.history_revision,header.history_revision);
    // Mixed archive cannot be published as a partial plain window.
    const publicationEnv={...archiveEnv,COAST_HISTORY_REHEARSAL_PUBLISH:'1'};
    const publishPath=id=>'/api/archive/v2/sessions/'+id+'/segmented-publish/'+replyCv.id;
    const publish=(sid,manifest,confirm=false)=>routeArchiveV2(new Request('https://coast.test'+publishPath(sid),{method:'POST',headers:{Origin:'https://coast.test','Content-Type':'application/json'},body:JSON.stringify({manifest,confirm})}),publicationEnv,{owner:true});
    assert.equal((await publish(session.id,archived,true)).status,409);
    // Publish an attachment-bearing archive whose original ID already
    // exists in a live window with different bytes. Neither may overwrite
    // the other; the original message and its history digest stay intact.
    await ensureChatAttachmentSchema(db);
    await sql('INSERT INTO chat_attachments(id,conversation_id,turn_id,kind,name,mime,size,data,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',linkedMeta.id,replyCv.id,null,'file','live-original.txt','text/plain',1,new Uint8Array([65]),1,1).run();
    // Ordinary manually saved speech keeps its original source assistant ID
    // but gets a separate immutable playback key in each restored window.
    await ensureVoiceSchema(db);
    const voiceOriginal=await encodeRecordObject({fixture:'archived voice bytes'});
    const voiceMeta={id:'voice-runtime-archive-collision',conversation_id:replyCv.id,turn_id:linkedTurn.id,message_id:linkedTurn.assistant.variantsByUserVariant['0'][0].id,source:'manual',model_label:null,voice_id:'fixture-voice',text:'archived voice text',audio_bytes:voiceOriginal.descriptor.size,created_at:1};
    const voiceRecord=await encodeRecordObject({kind:'voice',data:voiceMeta});
    await sql('INSERT INTO coast_voice_clips(id,conversation_id,turn_id,message_id,source,model_label,voice_id,text,audio_bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',voiceMeta.id,replyCv.id,voiceMeta.turn_id,voiceMeta.message_id,'manual',null,'fixture-voice','live voice text',1,1).run();
    await sql('INSERT INTO coast_voice_chunks(clip_id,chunk_index,body_b64) VALUES(?,?,?)',voiceMeta.id,0,'QQ==').run();
    linkedManifest.records.push({module:'voice',id:voiceMeta.id,record_object:voiceRecord.descriptor.object_sha256,media_objects:[voiceOriginal.descriptor.object_sha256],dependencies:['chat/'+replyCv.id]});
    linkedManifest.objects.push(voiceRecord.descriptor,voiceOriginal.descriptor);
    linkedManifest.modules.find(m=>m.module==='voice').count=1;
    linkedManifest.modules.find(m=>m.module==='voice').coverage='complete';
    await validateArchiveManifest(linkedManifest);
    const historySoil={conversation_id:replyCv.id,turn_id:linkedTurn.id,assistant_message_id:voiceMeta.message_id,current_text:'historical soil only',afterthoughts_json:'[]',revision:1,model_label:'fixture',display_author:'fixture',created_at:1};
    const privateBase={owner:'owner',visibility:'private_to_owner_and_model_partner',room_scope:'conversation',scope_key:'conversation:'+replyCv.id,conversation_id:replyCv.id,body:'private archived text',true_core:'core',self_note:'note',model_partner_hint:'hint',not_to_misunderstand:'not instruction',weather:'sun',read_mode:'keep_private',readable_by_model_partner:1,auto_recall:0,memory_weight:'low',not_instruction:1,not_preference:1,not_memory_seed:1,not_pocket:1,created_at:1};
    const privateParent={...privateBase,id:'archive-fixture-private',type:'owner_mystic_dogtalk',status:'saved',source:'fixture',updated_at:1,archived_at:null,last_read_at:null};
    const privateSnapshot={...privateBase,id:'archive-fixture-snapshot',dogtalk_id:privateParent.id,source_type:'turn',source_id:linkedTurn.id};
    const currentSoil={conversation_id:replyCv.id,current_text:'archived current soil, do not inject',hand_seeds_json:'[]',do_not_repeat:'',pocket_candidates_json:'[]',afterthoughts_json:'[]',memory_candidates_json:'[]',seed_candidates_json:'[]',user_portrait_candidate_json:'null',self_portrait_candidate_json:'null',manual_locked:0,auto_refresh_enabled:1,organized_through_turn_id:linkedTurn.id,source_assistant_id:voiceMeta.message_id,tool_call_ids_json:'[]',revision:2,created_at:1,updated_at:2,actor:'owner',surface:'fixture',model_label:null,model_nickname:null,symbol:'',display_author:'fixture',source_conversation_id:replyCv.id,source_turn_id:linkedTurn.id,tool_call_id:null};
    const relatedFixtures=[['thinking_soil',currentSoil],['thinking_soil_history',historySoil],['dogtalk_records',privateParent],['dogtalk_snapshots',privateSnapshot]];
    const relatedObjects=[];
    for(const [module,data] of relatedFixtures){
      const recordId=await relatedRecordId(module,replyCv.id,data);
      const obj=await encodeRecordObject({kind:module,data});relatedObjects.push(obj);linkedManifest.objects.push(obj.descriptor);
      linkedManifest.records.push({module,id:recordId,record_object:obj.descriptor.object_sha256,media_objects:[],dependencies:['chat/'+replyCv.id,...(module==='dogtalk_snapshots'?['dogtalk_records/'+privateParent.id]:[])]});
      const declaration=linkedManifest.modules.find(m=>m.module===module);declaration.count=1;declaration.coverage='complete';
    }
    await validateArchiveManifest(linkedManifest);
    const linkedSession=await createArchiveSession(db);
    for(const o of [linkedObject,linkedRoot,linkedRecord,media,voiceRecord,voiceOriginal,...relatedObjects]){
      await registerArchiveObject(db,linkedSession.id,o.descriptor);
      for(const [i,chunk] of o.chunks.entries())await putArchiveChunk(db,linkedSession.id,o.descriptor.object_sha256,i,chunk);
    }
    const linkedStep=(sid,manifest,cid,action,confirm=false)=>routeArchiveV2(new Request('https://coast.test/api/archive/v2/sessions/'+sid+'/'+action+'/'+cid,{method:'POST',headers:{Origin:'https://coast.test','Content-Type':'application/json'},body:JSON.stringify({manifest,step:true,confirm})}),publicationEnv,{owner:true});
    const checkedLinked=await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-verify');assert.equal(checkedLinked.status,200,await checkedLinked.clone().text());
    const builtLinked=await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-rebuild');assert.equal(builtLinked.status,200,await builtLinked.clone().text());assert.equal((await builtLinked.json()).isolated_restored,true);
    const previewLinked=await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-publish');assert.equal(previewLinked.status,200,await previewLinked.clone().text());const previewMedia=await previewLinked.json();assert.equal(previewMedia.attachments,1);assert.equal(previewMedia.voices,1);assert.equal(previewMedia.related,4);
    const beforeLinked=(await listConversations(db)).length;
    await db.prepare("CREATE TRIGGER coast_runtime_archive_attachment_fault BEFORE INSERT ON coast_history_archive_attachment_chunks BEGIN SELECT RAISE(ABORT,'runtime_attachment_publication_fault'); END").run();
    try{
      assert.notEqual((await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-publish',true)).status,200);
      assert.equal((await listConversations(db)).length,beforeLinked);
      assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_archive_attachments').first()).n,0);
      assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_archive_voices').first()).n,0);
    }finally{await db.prepare('DROP TRIGGER coast_runtime_archive_attachment_fault').run();}
    await db.prepare("CREATE TRIGGER coast_runtime_archive_related_fault BEFORE INSERT ON coast_history_archive_related WHEN NEW.module='thinking_soil_history' BEGIN SELECT RAISE(ABORT,'runtime_related_publication_fault'); END").run();
    try{
      assert.notEqual((await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-publish',true)).status,200);
      assert.equal((await listConversations(db)).length,beforeLinked);
      for(const table of ['coast_history_archive_attachments','coast_history_archive_voices','coast_history_archive_related'])assert.equal((await sql('SELECT COUNT(*) AS n FROM '+table).first()).n,0);
    }finally{await db.prepare('DROP TRIGGER coast_runtime_archive_related_fault').run();}
    const committedLinked=await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-publish',true);assert.equal(committedLinked.status,200,await committedLinked.clone().text());
    const attachmentWindow=(await committedLinked.json()).conversation_id;
    assert.notEqual(attachmentWindow,replyCv.id);
    assert.equal((await (await linkedStep(linkedSession.id,linkedManifest,replyCv.id,'segmented-publish',true)).json()).conversation_id,attachmentWindow);
    await cancelArchiveSession(db,linkedSession.id);
    const expectedOriginal=new Uint8Array(await new Blob(media.chunks).arrayBuffer());
    const readAttachment=(cid,id)=>routeChatApi(new Request('https://coast.test/api/chat/attachments/'+encodeURIComponent(id)+'?conversation_id='+encodeURIComponent(cid)),archiveEnv);
    const archivedFile=await readAttachment(attachmentWindow,linkedMeta.id);assert.equal(archivedFile.status,200,await archivedFile.clone().text());assert.deepEqual(new Uint8Array(await archivedFile.arrayBuffer()),expectedOriginal);
    const liveFile=await getChatAttachmentRecord(db,replyCv.id,linkedMeta.id);assert.equal(liveFile.name,'live-original.txt');assert.equal(liveFile.size,1);
    assert.equal((await readAttachment(attachmentWindow,'missing-archive-original')).status,404);
    await assert.rejects(()=>deleteChatAttachment(db,attachmentWindow,linkedMeta.id),e=>e.type==='archive_window_read_only');
    await assert.rejects(()=>sql('UPDATE coast_history_archive_attachment_chunks SET data=? WHERE conversation_id=?',new Uint8Array([0]),attachmentWindow).run(),/archive_window_read_only/);
    await assert.rejects(()=>sql('DELETE FROM coast_history_archive_attachments WHERE conversation_id=?',attachmentWindow).run(),/archive_window_read_only/);
    const linkedReader=createSegmentedHistoryReader(attachmentWindow,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)});
    const linkedPage=await linkedReader.page();assert.equal(linkedPage.write_contract,undefined);assert.deepEqual(await linkedReader.turn(linkedPage.turns[0],linkedPage.history_revision),linkedTurn);
    const inventory=await listArchiveAttachments(db,{limit:100});
    const sameOriginal=inventory.items.filter(r=>r.id===linkedMeta.id||r.original_id===linkedMeta.id);
    assert.equal(sameOriginal.length,2);assert.equal(new Set(sameOriginal.map(r=>r.id)).size,2);
    const linkedHeader=(await readHeader(attachmentWindow)).segmented;
    assert.equal(linkedHeader.archive_attachment_records.length,1);assert.equal(linkedHeader.archive_voice_records.length,1);
    assert.equal(linkedHeader.archive_related_records.length,4);
    const restoredRelated=await archivedRelatedDirectory(db,attachmentWindow);assert.deepEqual(restoredRelated,linkedHeader.archive_related_records);
    const relatedKey=restoredRelated.find(k=>k.startsWith('thinking_soil_history/')),relatedId=relatedKey.split('/')[1];
    const readRelated=await readArchivedRelated(db,attachmentWindow,'thinking_soil_history',relatedId);
    assert.equal(readRelated.data.current_text,historySoil.current_text);assert.equal(readRelated.data.assistant_message_id,voiceMeta.message_id);
    const relatedPath='/api/archive/v2/records/chat/'+attachmentWindow+'/related';
    const directoryResponse=await archiveFetch(relatedPath);assert.equal(directoryResponse.status,200,await directoryResponse.clone().text());assert.deepEqual((await directoryResponse.json()).records,restoredRelated);
    const relatedResponse=await archiveFetch(relatedPath+'/thinking_soil_history/'+encodeURIComponent(relatedId));assert.equal(relatedResponse.status,200,await relatedResponse.clone().text());assert.deepEqual((await relatedResponse.json()).data,readRelated.data);
    const currentKey=restoredRelated.find(k=>k.startsWith('thinking_soil/'));
    const restoredCurrent=await readArchivedRelated(db,attachmentWindow,'thinking_soil',currentKey.split('/')[1]);
    assert.equal(restoredCurrent.data.current_text,currentSoil.current_text);assert.equal(restoredCurrent.data.auto_refresh_enabled,1);assert.equal(restoredCurrent.data.source_conversation_id,replyCv.id);
    const deniedRelated=await routeArchiveV2(new Request('https://coast.test'+relatedPath),archiveEnv,null);assert.equal(deniedRelated.status,401);
    await assert.rejects(()=>readArchivedRelated(db,replyCv.id,'thinking_soil_history',relatedId));
    await assert.rejects(()=>readSoil(db,attachmentWindow),e=>e.type==='archive_window_read_only');
    await assert.rejects(()=>writeSoil(db,attachmentWindow,{current_text:'do not write'}),e=>e.type==='archive_window_read_only');
    await assert.rejects(()=>dogtalkScope(db,{room_scope:'conversation',conversation_id:attachmentWindow}),e=>e.type==='archive_window_read_only');
    assert.equal((await sql('SELECT COUNT(*) AS n FROM conversation_soils WHERE conversation_id=?',attachmentWindow).first()).n,0);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM conversation_soil_snapshots WHERE conversation_id=?',attachmentWindow).first()).n,0);
    await assert.rejects(()=>sql('UPDATE coast_history_archive_related SET payload_json=? WHERE conversation_id=?','{}',attachmentWindow).run(),/archive_window_read_only/);
    const voiceList=await listVoiceClips(db,attachmentWindow);assert.equal(voiceList.length,1);
    const voiceAlias=voiceList[0].id;assert.notEqual(voiceAlias,voiceMeta.id);assert.equal(voiceList[0].original_id,voiceMeta.id);assert.equal(voiceList[0].message_id,voiceMeta.message_id);
    const expectedVoice=new Uint8Array(await new Blob(voiceOriginal.chunks).arrayBuffer());
    assert.deepEqual(await voiceClipAudio(db,voiceAlias),expectedVoice);assert.deepEqual(await voiceClipAudio(db,voiceMeta.id),new Uint8Array([65]));
    const voicePlayback=await routeVoiceApi(new Request('https://coast.test/api/voice/clips/'+voiceAlias+'/audio'),archiveEnv,{owner:true});assert.equal(voicePlayback.status,200,await voicePlayback.clone().text());assert.deepEqual(new Uint8Array(await voicePlayback.arrayBuffer()),expectedVoice);
    await assert.rejects(()=>sql('UPDATE coast_history_archive_voice_chunks SET data=? WHERE conversation_id=?',new Uint8Array([0]),attachmentWindow).run(),/archive_window_read_only/);
    const voiceInventory=(await archiveRecordPage(db,'voice',{limit:100})).items;
    assert.ok(voiceInventory.some(r=>r.id===voiceMeta.id&&r.conversation_id===replyCv.id));assert.ok(voiceInventory.some(r=>r.id===voiceAlias&&r.conversation_id===attachmentWindow));
    const linkedZipParts=[],linkedSink={write:async b=>linkedZipParts.push(b.slice()),close:async()=>{},abort:async()=>{linkedZipParts.length=0;}};
    const attachmentTransport={
      capabilities:async()=>({manifest_modules:MODULES,record_modules:['chat','voice'],detail_modules:{},segmented_archive_rehearsal:true}),
      recordPage:async module=>({items:module==='voice'?voiceInventory.filter(r=>r.conversation_id===attachmentWindow):[{id:attachmentWindow}],next_cursor:null}),segmentedChat:readHeader,
      segmentedReader:cid=>createSegmentedHistoryReader(cid,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)}),
      chat:async()=>{throw Error('must not use legacy chat');},
      attachmentPage:async()=>({items:sameOriginal.filter(r=>r.conversation_id===attachmentWindow),next_cursor:null}),
      attachment:async(cid,id)=>readArchiveAttachment(db,cid,id),attachmentChunk:async(cid,id,d,i)=>(await readArchiveAttachment(db,cid,id)).chunks[i],
      voice:id=>readArchiveVoice(db,id),voiceChunk:async(id,d,i)=>(await readArchiveVoice(db,id)).chunks[i],
      segmentedRelated:(cid,module,rid)=>readArchivedRelated(db,cid,module,rid),
      dogtalkPage:empty,validateManifest:validateArchiveManifest
    };
    const missingSink={write:async()=>{},close:async()=>{},abort:async()=>{}};
    await assert.rejects(()=>collectArchiveV2({sink:missingSink,applicationId:archived.application_id,transport:{...attachmentTransport,attachmentPage:empty}}),/attachment directory incomplete/);
    await assert.rejects(()=>collectArchiveV2({sink:missingSink,applicationId:archived.application_id,transport:{...attachmentTransport,recordPage:async module=>module==='voice'?empty():attachmentTransport.recordPage(module)}}),/voice directory incomplete/);
    const linkedExport=await collectArchiveV2({sink:linkedSink,applicationId:archived.application_id,transport:attachmentTransport});
    const linkedZip=await openArchiveV2(new Blob(linkedZipParts),validateArchiveManifest);
    assert.deepEqual(linkedZip.manifest,linkedExport);
    assert.equal(linkedExport.records.find(r=>r.module==='attachments').id,linkedHeader.archive_attachment_records[0]);
    assert.equal(linkedExport.records.find(r=>r.module==='attachments').media_objects[0],media.descriptor.object_sha256);
    assert.equal(linkedExport.records.find(r=>r.module==='voice').id,voiceAlias);assert.equal(linkedExport.records.find(r=>r.module==='voice').media_objects[0],voiceOriginal.descriptor.object_sha256);
    const linkedAgainSession=await createArchiveSession(db);
    for(const d of linkedExport.objects){await registerArchiveObject(db,linkedAgainSession.id,d);let i=0;for await(const chunk of linkedZip.objectChunks(d))await putArchiveChunk(db,linkedAgainSession.id,d.object_sha256,i++,chunk);}
    for(const action of ['segmented-verify','segmented-rebuild']){
      const response=await linkedStep(linkedAgainSession.id,linkedExport,attachmentWindow,action);assert.equal(response.status,200,await response.clone().text());
    }
    const linkedAgain=await linkedStep(linkedAgainSession.id,linkedExport,attachmentWindow,'segmented-publish',true);assert.equal(linkedAgain.status,200,await linkedAgain.clone().text());
    const linkedAgainId=(await linkedAgain.json()).conversation_id;assert.notEqual(linkedAgainId,attachmentWindow);
    const relatedAgain=await archivedRelatedDirectory(db,linkedAgainId);assert.equal(relatedAgain.length,4);assert.notDeepEqual(relatedAgain,restoredRelated);
    const snapshotKey=relatedAgain.find(k=>k.startsWith('dogtalk_snapshots/'));
    const snapshot=await readArchivedRelated(db,linkedAgainId,'dogtalk_snapshots',snapshotKey.split('/')[1]);
    assert.equal(snapshot.data.id,privateSnapshot.id);assert.equal(snapshot.data.dogtalk_id,privateParent.id);assert.equal(snapshot.data.source_id,linkedTurn.id);
    assert.ok(snapshot.dependencies.includes(relatedAgain.find(k=>k.startsWith('dogtalk_records/'))));
    assert.equal(snapshot.data.scope_key,'conversation:'+linkedAgainId);
    const againSoil=await readArchivedRelated(db,linkedAgainId,'thinking_soil_history',relatedAgain.find(k=>k.startsWith('thinking_soil_history/')).split('/')[1]);
    assert.equal(againSoil.data.current_text,historySoil.current_text);
    await cancelArchiveSession(db,linkedAgainSession.id);
    const linkedAgainFile=await readAttachment(linkedAgainId,linkedMeta.id);assert.equal(linkedAgainFile.status,200,await linkedAgainFile.clone().text());assert.deepEqual(new Uint8Array(await linkedAgainFile.arrayBuffer()),expectedOriginal);
    assert.notDeepEqual((await readHeader(linkedAgainId)).segmented.archive_attachment_records,linkedHeader.archive_attachment_records);
    const againVoices=await listVoiceClips(db,linkedAgainId);assert.equal(againVoices.length,1);assert.notEqual(againVoices[0].id,voiceAlias);assert.equal(againVoices[0].original_id,voiceMeta.id);assert.deepEqual(await voiceClipAudio(db,againVoices[0].id),expectedVoice);
    assert.equal((await getChatAttachmentRecord(db,replyCv.id,linkedMeta.id)).name,'live-original.txt');
    // Historical wake publication uses an actual previously delivered turn
    // and its terminal receipt. No rows are inserted into the live scheduler.
    const wakeTurnMeta=baseValue.turns.find(t=>t.turn_id.startsWith('turn_dream_'));
    assert.ok(wakeTurnMeta&&baseValue.dream_tide);
    const wakeTurnDescriptor=archived.objects.find(o=>o.object_sha256===wakeTurnMeta.object_sha256);
    const wakeTurnParts=[];for await(const chunk of opened.objectChunks(wakeTurnDescriptor))wakeTurnParts.push(chunk);
    const wakeTurn=JSON.parse(await new Blob(wakeTurnParts).text());
    const wakeEvidence=structuredClone(baseValue.dream_tide);
    const sourceWakeRun=wakeEvidence.runs.find(r=>r.claim_id===wakeTurn.wake_activity_id);
    assert.ok(sourceWakeRun);
    // Exercise the note/reply presentation and export paths too.
    if(!wakeEvidence.notes.some(n=>n.claim_id===sourceWakeRun.claim_id))wakeEvidence.notes.push({claim_id:sourceWakeRun.claim_id,conversation_id:replyCv.id,model_id:sourceWakeRun.model_id,body:'historical note fixture',created_at:sourceWakeRun.updated_at});
    wakeEvidence.replies.push({id:'archive-wake-reply-fixture',claim_id:sourceWakeRun.claim_id,conversation_id:replyCv.id,body:'historical note reply',created_at:sourceWakeRun.updated_at});
    // Detached originals belong to the same terminal activity but were not
    // sent in its retained chat turn. Their IDs must still be independently
    // verifiable and survive publication without reviving any tool grant.
    const wakeStep=wakeEvidence.steps.find(s=>s.claim_id===sourceWakeRun.claim_id);
    assert.ok(wakeStep);
    const freeIndex=()=>{for(let i=0;i<=1024;i++)if(!wakeEvidence.tools.some(e=>e.claim_id===sourceWakeRun.claim_id&&e.step_index===wakeStep.step_index&&e.call_index===i))return i;throw Error('fixture has no free index');};
    const makeHistoricalMedia=(tool,prefix)=>{
      const call_index=freeIndex(),id=prefix+sourceWakeRun.claim_id+'_'+wakeStep.step_index+'_'+call_index;
      wakeEvidence.tools.push({claim_id:sourceWakeRun.claim_id,step_index:wakeStep.step_index,call_index,tool_name:tool,status:'completed',receipt_json:JSON.stringify({ok:true,record_id:id}),started_at:sourceWakeRun.started_at,finished_at:sourceWakeRun.updated_at});
      return id;
    };
    const wakeImageId=makeHistoricalMedia('image_generate','att_dream_'),wakeVoiceId=makeHistoricalMedia('voice_create','voice_dream_');
    const wakePng=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII='),c=>c.charCodeAt(0));
    const wakeImageObject={descriptor:await describeObject(wakePng.length,[await digestBytes(wakePng)]),chunks:[wakePng]};
    const wakeImageRecord=await encodeRecordObject({kind:'attachment',data:{id:wakeImageId,conversation_id:replyCv.id,turn_id:null,kind:'image',name:'wake.png',mime:'image/png',size:wakePng.length,created_at:sourceWakeRun.updated_at,updated_at:sourceWakeRun.updated_at}});
    const wakeVoiceMeta={...voiceMeta,id:wakeVoiceId,turn_id:null,message_id:null,source:'dream_tide',model_label:sourceWakeRun.model_id,created_at:sourceWakeRun.updated_at};
    const wakeVoiceRecord=await encodeRecordObject({kind:'voice',data:wakeVoiceMeta});
    validateDreamArchive(wakeEvidence,replyCv.id);validateArchivedDreamTurn(wakeEvidence,replyCv.id,wakeTurn);
    const wrongWake=structuredClone(wakeEvidence);
    wrongWake.tools=wrongWake.tools.filter(e=>!(e.claim_id===wakeTurn.wake_activity_id&&e.tool_name==='dream_send_message'&&wakeTurn.id==='turn_dream_'+e.claim_id+'_'+e.step_index+'_'+e.call_index));
    assert.throws(()=>validateArchivedDreamTurn(wrongWake,replyCv.id,wakeTurn),/identity mismatch/);
    const runningWake=structuredClone(wakeEvidence);runningWake.runs[0].status='running';assert.throws(()=>validateDreamArchive(runningWake,replyCv.id),/invalid historical wake run/);
    const wakeRootValue={...baseValue,total_turns:1,turns:[{...wakeTurnMeta,position:0}],dream_tide:wakeEvidence,ledger:{...baseValue.ledger,identities:baseValue.ledger.identities.filter(x=>x.turn_id===wakeTurn.id),retired_turns:[],legacy_receipts:[],published_operations:[],generation_attempts:[],generation_abandonments:[]}};
    const wakeRoot=await encodeRecordObject({kind:'chat_segmented_v1',data:wakeRootValue}),wakeManifest=structuredClone(archived);
    wakeManifest.records=[{...baseRoot,record_object:wakeRoot.descriptor.object_sha256,media_objects:[wakeTurnDescriptor.object_sha256]}];
    wakeManifest.records.push({module:'attachments',id:wakeImageId,record_object:wakeImageRecord.descriptor.object_sha256,media_objects:[wakeImageObject.descriptor.object_sha256],dependencies:['chat/'+replyCv.id]},{module:'voice',id:wakeVoiceId,record_object:wakeVoiceRecord.descriptor.object_sha256,media_objects:[voiceOriginal.descriptor.object_sha256],dependencies:['chat/'+replyCv.id]});
    wakeManifest.objects=[wakeRoot.descriptor,wakeTurnDescriptor,wakeImageRecord.descriptor,wakeImageObject.descriptor,wakeVoiceRecord.descriptor,voiceOriginal.descriptor];
    for(const m of wakeManifest.modules){m.count=['chat','attachments','voice'].includes(m.module)?1:0;if(['chat','attachments','voice','dogtalk_records','dogtalk_snapshots','thinking_soil','thinking_soil_history'].includes(m.module))m.coverage='partial';}
    await validateArchiveManifest(wakeManifest);
    const wakeSession=await createArchiveSession(db);
    for(const item of [{descriptor:wakeTurnDescriptor,chunks:wakeTurnParts},wakeRoot,wakeImageRecord,wakeImageObject,wakeVoiceRecord,voiceOriginal]){
      await registerArchiveObject(db,wakeSession.id,item.descriptor);
      for(const [i,chunk] of item.chunks.entries())await putArchiveChunk(db,wakeSession.id,item.descriptor.object_sha256,i,chunk);
    }
    for(const action of ['segmented-verify','segmented-rebuild']){
      const result=await linkedStep(wakeSession.id,wakeManifest,replyCv.id,action);assert.equal(result.status,200,await result.clone().text());
    }
    const wakePreview=await linkedStep(wakeSession.id,wakeManifest,replyCv.id,'segmented-publish');assert.equal(wakePreview.status,200,await wakePreview.clone().text());
    const wakePreviewData=await wakePreview.json();assert.equal(wakePreviewData.attachments,1);assert.equal(wakePreviewData.voices,1);assert.equal(wakePreviewData.wake.authorization_restored,false);assert.equal(wakePreviewData.wake.runs,wakeEvidence.runs.length);
    const wakePublish=await linkedStep(wakeSession.id,wakeManifest,replyCv.id,'segmented-publish',true);assert.equal(wakePublish.status,200,await wakePublish.clone().text());
    const wakeWindow=(await wakePublish.json()).conversation_id;assert.notEqual(wakeWindow,replyCv.id);
    await cancelArchiveSession(db,wakeSession.id);
    const expectedWake=rebaseDreamArchive(wakeEvidence,replyCv.id,wakeWindow);
    assert.deepEqual(await readPublishedDreamEvidence(db,wakeWindow),expectedWake);
    assert.equal(await readDreamArchive(db,wakeWindow),null);
    assert.equal(await readDreamSettings(db,wakeWindow),null);
    assert.equal(await armDreamTide(db,wakeWindow,wakeEvidence.settings.config,wakeEvidence.settings.modelId,Date.now()),null);
    assert.equal(await claimDreamTide(db,wakeWindow,{now:Date.now(),currentModelId:wakeEvidence.settings.modelId,busy:false,segmentedDeliveryRehearsal:true}),null);
    for(const table of ['dream_tide_arms','dream_tide_runs','dream_tide_notes','dream_tide_replies','dream_tide_arrivals'])assert.equal((await sql('SELECT COUNT(*) AS n FROM '+table+' WHERE conversation_id=?',wakeWindow).first()).n,0);
    const evidencePath='/api/archive/v2/records/chat/'+wakeWindow+'/wake-evidence';
    const wakeResponse=await archiveFetch(evidencePath);assert.equal(wakeResponse.status,200,await wakeResponse.clone().text());assert.deepEqual((await wakeResponse.json()).dream_tide,expectedWake);
    assert.equal((await routeArchiveV2(new Request('https://coast.test'+evidencePath),archiveEnv,null)).status,401);
    const wakeReader=createSegmentedHistoryReader(wakeWindow,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)});
    const wakePage=await wakeReader.page();assert.equal(wakePage.write_contract,undefined);assert.deepEqual(await wakeReader.turn(wakePage.turns[0],wakePage.history_revision),wakeTurn);
    const restoredWakeImage=await readArchiveAttachment(db,wakeWindow,wakeImageId);
    assert.equal(restoredWakeImage.descriptor.object_sha256,wakeImageObject.descriptor.object_sha256);
    const restoredWakeVoices=await listVoiceClips(db,wakeWindow);assert.equal(restoredWakeVoices.length,1);assert.equal(restoredWakeVoices[0].original_id,wakeVoiceId);
    assert.deepEqual(await voiceClipAudio(db,restoredWakeVoices[0].id),expectedVoice);
    const wakeAttachmentInventory=(await listArchiveAttachments(db,{limit:100})).items.filter(r=>r.conversation_id===wakeWindow);
    const wakeVoiceInventory=(await archiveRecordPage(db,'voice',{limit:100})).items.filter(r=>r.conversation_id===wakeWindow);
    const wakeParts=[],wakeSink={write:async b=>wakeParts.push(b.slice()),close:async()=>{},abort:async()=>{wakeParts.length=0;}};
    const wakeExport=await collectArchiveV2({sink:wakeSink,applicationId:archived.application_id,transport:{
      capabilities:async()=>({manifest_modules:MODULES,record_modules:['chat','voice'],detail_modules:{thinking_soil:'thinking_soil',thinking_soil_history:'thinking_soil_history'},segmented_archive_rehearsal:true}),
      recordPage:async module=>({items:module==='chat'?[{id:wakeWindow}]:module==='voice'?wakeVoiceInventory:[],next_cursor:null}),detailPage:empty,segmentedChat:readHeader,
      segmentedReader:cid=>createSegmentedHistoryReader(cid,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)}),
      chat:async()=>{throw Error('must not use legacy chat');},attachmentPage:async()=>({items:wakeAttachmentInventory,next_cursor:null}),
      attachment:(cid,id)=>readArchiveAttachment(db,cid,id),attachmentChunk:async(cid,id,d,i)=>(await readArchiveAttachment(db,cid,id)).chunks[i],
      voice:id=>readArchiveVoice(db,id),voiceChunk:async(id,d,i)=>(await readArchiveVoice(db,id)).chunks[i],dogtalkPage:empty,validateManifest:validateArchiveManifest
    }});
    const wakeZip=await openArchiveV2(new Blob(wakeParts),validateArchiveManifest);
    assert.deepEqual(wakeZip.manifest,wakeExport);
    const wakeAgainSession=await createArchiveSession(db);
    for(const d of wakeExport.objects){await registerArchiveObject(db,wakeAgainSession.id,d);let i=0;for await(const chunk of wakeZip.objectChunks(d))await putArchiveChunk(db,wakeAgainSession.id,d.object_sha256,i++,chunk);}
    for(const action of ['segmented-verify','segmented-rebuild']){
      const response=await linkedStep(wakeAgainSession.id,wakeExport,wakeWindow,action);assert.equal(response.status,200,await response.clone().text());
    }
    const wakeAgain=await linkedStep(wakeAgainSession.id,wakeExport,wakeWindow,'segmented-publish',true);assert.equal(wakeAgain.status,200,await wakeAgain.clone().text());
    const wakeAgainId=(await wakeAgain.json()).conversation_id;assert.notEqual(wakeAgainId,wakeWindow);
    await cancelArchiveSession(db,wakeAgainSession.id);
    assert.deepEqual(await readPublishedDreamEvidence(db,wakeAgainId),rebaseDreamArchive(expectedWake,wakeWindow,wakeAgainId));
    assert.equal(await readDreamArchive(db,wakeAgainId),null);
    assert.equal(await readDreamSettings(db,wakeAgainId),null);
    assert.equal((await readArchiveAttachment(db,wakeAgainId,wakeImageId)).descriptor.object_sha256,wakeImageObject.descriptor.object_sha256);
    const secondWakeVoices=await listVoiceClips(db,wakeAgainId);assert.equal(secondWakeVoices[0].original_id,wakeVoiceId);assert.deepEqual(await voiceClipAudio(db,secondWakeVoices[0].id),expectedVoice);
    assert.equal((await readHeader(replyCv.id)).segmented.history_revision,header.history_revision);
    // Separate, deliberately plain synthetic archive derived from the real
    // long-turn object. No original window or user record is modified.
    const rootRecord=archived.records.find(r=>r.module==='chat');
    const rootDescriptor=archived.objects.find(o=>o.object_sha256===rootRecord.record_object);
    const rootData=[];for await(const chunk of opened.objectChunks(rootDescriptor))rootData.push(chunk);
    const rootValue=JSON.parse(await new Blob(rootData).text()).data;
    const last=rootValue.turns.find(t=>t.turn_id===largeArchiveTurn.id);
    const plain={...rootValue,total_turns:1,turns:[{...last,position:0}],ledger:{...rootValue.ledger,identities:rootValue.ledger.identities.filter(x=>x.turn_id===last.turn_id),retired_turns:[],legacy_receipts:[{operation_id:'archived-evidence-only',request_sha:header.history_revision,base_revision:header.history_revision,revision:header.history_revision}],published_operations:[],generation_attempts:[],generation_abandonments:[]}};
    delete plain.dream_tide;
    const plainRoot=await encodeRecordObject({kind:'chat_segmented_v1',data:plain}),plainManifest=structuredClone(archived);
    plainManifest.records=[{...rootRecord,record_object:plainRoot.descriptor.object_sha256,media_objects:[last.object_sha256]}];
    plainManifest.objects=[plainRoot.descriptor,archived.objects.find(o=>o.object_sha256===last.object_sha256)];
    for(const module of plainManifest.modules)module.count=module.module==='chat'?1:0;
    const plainSession=await createArchiveSession(db);
    await registerArchiveObject(db,plainSession.id,plainRoot.descriptor);
    for(const [i,chunk] of plainRoot.chunks.entries())await putArchiveChunk(db,plainSession.id,plainRoot.descriptor.object_sha256,i,chunk);
    const lastObject=plainManifest.objects[1];await registerArchiveObject(db,plainSession.id,lastObject);
    let partIndex=0;for await(const chunk of opened.objectChunks(lastObject))await putArchiveChunk(db,plainSession.id,lastObject.object_sha256,partIndex++,chunk);
    const plainStep=action=>archiveFetch('/api/archive/v2/sessions/'+plainSession.id+'/'+action+'/'+replyCv.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manifest:plainManifest,step:true})});
    const plainCheck=await plainStep('segmented-verify');assert.equal(plainCheck.status,200,await plainCheck.clone().text());
    const plainRebuild=await plainStep('segmented-rebuild');assert.equal(plainRebuild.status,200,await plainRebuild.clone().text());assert.equal((await plainRebuild.json()).isolated_restored,true);
    const preview=await publish(plainSession.id,plainManifest);assert.equal(preview.status,200,await preview.clone().text());assert.equal((await preview.json()).committed,false);
    const beforePublishCount=(await listConversations(db)).length;
    await db.prepare("CREATE TRIGGER coast_runtime_archive_publish_fail BEFORE INSERT ON coast_history_freeze_rehearsal WHEN NEW.migration_id LIKE 'archive-publication-%' BEGIN SELECT RAISE(ABORT,'runtime_archive_publication_fault'); END").run();
    try{
      assert.notEqual((await publish(plainSession.id,plainManifest,true)).status,200);
      assert.equal((await listConversations(db)).length,beforePublishCount);
      assert.equal(await sql('SELECT publication_id FROM coast_history_archive_publications WHERE session_id=?',plainSession.id).first(),null);
    }finally{await db.prepare('DROP TRIGGER coast_runtime_archive_publish_fail').run();}
    // Direct invocation in disposable D1 exposes the actual SQL error, without changing production error redaction.
    const publishedInfo=await publishSegmentedArchiveWindow(db,plainSession.id,plainManifest,replyCv.id,true),publishedId=publishedInfo.conversation_id;
    assert.notEqual(publishedId,attachmentWindow);assert.equal((await getConversation(db,publishedId)).source_window_id,replyCv.id);assert.equal((await getConversation(db,attachmentWindow)).source_window_id,replyCv.id);assert.notEqual(publishedId,replyCv.id);
    assert.equal((await (await publish(plainSession.id,plainManifest,true)).json()).conversation_id,publishedId);
    await cancelArchiveSession(db,plainSession.id);
    assert.ok((await listConversations(db)).some(c=>c.id===publishedId));
    const publishedReader=createSegmentedHistoryReader(publishedId,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)});
    const publishedPage=await publishedReader.page();assert.equal(publishedPage.total_turns,1);assert.equal(publishedPage.write_contract,undefined);
    assert.deepEqual(await publishedReader.turn(publishedPage.turns[0],publishedPage.history_revision),largeArchiveTurn);
    await assert.rejects(()=>readConversationState(db,publishedId),e=>e.type==='history_authority_unavailable');
    const publishedSelection=await getWritableHistoryRehearsal(db,publishedId);
    await assert.rejects(()=>sql('UPDATE coast_history_freeze_rehearsal SET read_side=? WHERE conversation_id=?','legacy',publishedId).run(),/archive_window_read_only/);
    await assert.rejects(()=>sql('DELETE FROM coast_history_archive_publications WHERE conversation_id=?',publishedId).run(),/archive_window_read_only/);
    await assert.rejects(()=>sql('UPDATE coast_history_inc_heads SET revision=? WHERE conversation_id=?','corrupt',publishedSelection.target_id).run(),/archive_window_read_only/);
    await assert.rejects(()=>readArchiveChat(db,publishedId),e=>e.type==='archive_history_unavailable');
    // Re-export uses source evidence, not the reconstruction's synthetic ops.
    const republishedHeader=(await readHeader(publishedId)).segmented;
    assert.equal(republishedHeader.conversation.id,publishedId);
    assert.equal(republishedHeader.conversation.source,'archive_segmented');
    assert.equal(republishedHeader.conversation.source_window_id,replyCv.id);
    assert.deepEqual(republishedHeader.ledger,plain.ledger);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_receipts WHERE conversation_id=?',publishedId).first()).n,0);
    const reexportParts=[],reexportSink={write:async b=>reexportParts.push(b.slice()),close:async()=>{},abort:async()=>{reexportParts.length=0;}};
    const reexported=await collectArchiveV2({sink:reexportSink,applicationId:archived.application_id,transport:{
      capabilities:async()=>({manifest_modules:MODULES,record_modules:['chat'],detail_modules:{},segmented_archive_rehearsal:true}),
      recordPage:async()=>({items:[{id:publishedId}],next_cursor:null}),segmentedChat:readHeader,
      segmentedReader:cid=>createSegmentedHistoryReader(cid,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)}),
      chat:async()=>{throw Error('must not use legacy chat');},attachmentPage:empty,dogtalkPage:empty,validateManifest:validateArchiveManifest
    }});
    const reexportZip=await openArchiveV2(new Blob(reexportParts),validateArchiveManifest);
    assert.deepEqual(reexportZip.manifest,reexported);
    const reexportRecord=reexported.records.find(r=>r.module==='chat');
    assert.equal(reexportRecord.id,publishedId);
    assert.deepEqual(reexportRecord.media_objects,plainManifest.records[0].media_objects);
    const reexportSession=await createArchiveSession(db);
    for(const d of reexported.objects){await registerArchiveObject(db,reexportSession.id,d);let i=0;for await(const chunk of reexportZip.objectChunks(d))await putArchiveChunk(db,reexportSession.id,d.object_sha256,i++,chunk);}
    const reexportStep=action=>routeArchiveV2(new Request('https://coast.test/api/archive/v2/sessions/'+reexportSession.id+'/'+action+'/'+publishedId,{method:'POST',headers:{Origin:'https://coast.test','Content-Type':'application/json'},body:JSON.stringify({manifest:reexported,step:true,confirm:true})}),publicationEnv,{owner:true});
    const recheck=await reexportStep('segmented-verify');assert.equal(recheck.status,200,await recheck.clone().text());assert.equal((await recheck.json()).content_verified,true);
    const rerebuild=await reexportStep('segmented-rebuild');assert.equal(rerebuild.status,200,await rerebuild.clone().text());assert.equal((await rerebuild.json()).isolated_restored,true);
    const republish=await reexportStep('segmented-publish');assert.equal(republish.status,200,await republish.clone().text());
    const republishedId=(await republish.json()).conversation_id;assert.notEqual(republishedId,publishedId);assert.notEqual(republishedId,replyCv.id);
    await cancelArchiveSession(db,reexportSession.id);
    const republishedAgain=(await readHeader(republishedId)).segmented;
    assert.deepEqual(republishedAgain.ledger,plain.ledger);
    assert.equal(republishedAgain.conversation.source_window_id,publishedId);
    const rereader=createSegmentedHistoryReader(republishedId,{fetcher:(path,opts)=>routeChatApi(new Request(new URL(path,'https://coast.test'),opts),archiveEnv)});
    const repage=await rereader.page();assert.equal(repage.write_contract,undefined);
    assert.deepEqual(await rereader.turn(repage.turns[0],repage.history_revision),largeArchiveTurn);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_receipts WHERE conversation_id=?',republishedId).first()).n,0);
    await assert.rejects(()=>writeSelectedHistoryTurn(db,publishedSelection,{operation_id:'cannot-write'}),e=>e.type==='history_authority_unavailable');
    assert.equal((await readHeader(replyCv.id)).segmented.history_revision,header.history_revision);
    await cancelArchiveSession(db,session.id);
    for(const table of ['heads','ops','parts','turns','message_ids','retired_turns'])assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_inc_'+table+' WHERE conversation_id=?',rebuilt.target_id).first()).n,0);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_archive_segmented_checks WHERE session_id=?',session.id).first()).n,0);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_archive_segmented_ids WHERE session_id=?',session.id).first()).n,0);
  }

  // Exercise the actual legacy-authority turn operation, not the isolated
  // incremental prototype. Two operations share a revision; only one may win.
  const race=await createConversation(db,'Synthetic write race','main');
  const opTurn=id=>({id,user:{active:0,variants:[{id:id+'-u',content:'synthetic '+id}]},assistant:{activeByUserVariant:{0:0},variantsByUserVariant:{0:[{id:id+'-a',content:'reply',finish_reason:'stop'}]}}});
  const operation=(id,revision)=>({operation_id:id+'-op',base_revision:revision,kind:'append',turn_id:id,turn:opTurn(id)});
  const start=(await readConversationState(db,race.id,{withRevision:true})).revision;
  const candidates=['runtime-race-a','runtime-race-b'].map(id=>operation(id,start));
  const results=await Promise.allSettled(candidates.map(op=>writeHistoryTurnOperation(db,race.id,op)));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const loser=results.find(r=>r.status==='rejected');assert.equal(loser.reason.type,'history_changed');
  const winnerIndex=results.findIndex(r=>r.status==='fulfilled'),winner=results[winnerIndex].value;
  const raceSaved=await readConversationState(db,race.id,{withRevision:true});
  assert.equal(raceSaved.revision,winner.history_revision);
  assert.deepEqual(raceSaved.state.turns.map(t=>t.id),[candidates[winnerIndex].turn_id]);
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_receipts WHERE conversation_id=?',race.id).first()).n,1);
  const same=operation('runtime-same',raceSaved.revision);
  const duplicates=await Promise.all([writeHistoryTurnOperation(db,race.id,same),writeHistoryTurnOperation(db,race.id,same)]);
  assert.equal(duplicates[0].history_revision,duplicates[1].history_revision);
  assert.equal(duplicates.filter(x=>!x.replayed).length,1);
  const beforeFailure=await sql('SELECT state_json,updated_at FROM conversation_states WHERE conversation_id=?',race.id).first();
  const beforeWindow=await sql('SELECT updated_at FROM conversations WHERE id=?',race.id).first();
  const failure=operation('runtime-fail',duplicates[0].history_revision);
  // Force failure in the last statement, after both receipt and state writes.
  await db.prepare("CREATE TRIGGER coast_runtime_fail_turn BEFORE UPDATE ON conversations WHEN EXISTS(SELECT 1 FROM coast_history_write_receipts WHERE conversation_id=NEW.id AND operation_id='runtime-fail-op') BEGIN SELECT RAISE(ABORT,'runtime_turn_rollback'); END").run();
  try{
    await assert.rejects(()=>writeHistoryTurnOperation(db,race.id,failure),/runtime_turn_rollback/);
    assert.deepEqual(await sql('SELECT state_json,updated_at FROM conversation_states WHERE conversation_id=?',race.id).first(),beforeFailure);
    assert.deepEqual(await sql('SELECT updated_at FROM conversations WHERE id=?',race.id).first(),beforeWindow);
    assert.equal(await sql('SELECT operation_id FROM coast_history_write_receipts WHERE conversation_id=? AND operation_id=?',race.id,failure.operation_id).first(),null);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_identities WHERE conversation_id=? AND turn_id=?',race.id,'runtime-fail').first()).n,0);
  }finally{await db.prepare('DROP TRIGGER coast_runtime_fail_turn').run();}
  const retried=await writeHistoryTurnOperation(db,race.id,failure);
  assert.equal(retried.replayed,false);
  const finalState=await readConversationState(db,race.id,{withRevision:true});
  assert.equal(finalState.revision,retried.history_revision);
  assert.deepEqual(finalState.state.turns.map(t=>t.id),[candidates[winnerIndex].turn_id,'runtime-same','runtime-fail']);
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_receipts WHERE conversation_id=?',race.id).first()).n,3);


  // Retired identities are never reintroduced through a fresh operation,
  // even when an earlier successful receipt remains replayable.
  const retired='runtime-same';
  const removed=await writeHistoryTurnOperation(db,race.id,{operation_id:'runtime-delete-op',base_revision:finalState.revision,kind:'delete',turn_id:retired});
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_write_identities WHERE conversation_id=? AND turn_id=?',race.id,retired).first()).n,2);
  const afterRemove=await readConversationState(db,race.id,{withRevision:true});
  assert.equal(afterRemove.revision,removed.history_revision);
  const resurrect={...operation(retired,removed.history_revision),operation_id:'runtime-resurrect-op'};
  await assert.rejects(()=>writeHistoryTurnOperation(db,race.id,resurrect),e=>e.type==='history_identity_conflict');
  const moved=operation('runtime-moved',removed.history_revision);
  moved.turn.user.variants[0].id=retired+'-u';
  await assert.rejects(()=>writeHistoryTurnOperation(db,race.id,moved),e=>e.type==='history_identity_conflict');
  const replayOld=await writeHistoryTurnOperation(db,race.id,same);
  assert.equal(replayOld.replayed,true);assert.equal(replayOld.history_revision,duplicates[0].history_revision);
  assert.equal((await readConversationState(db,race.id,{withRevision:true})).revision,removed.history_revision);
  // Removing only an assistant variant also retires its identity.
  const keep=afterRemove.state.turns.find(t=>t.id==='runtime-fail');
  const edited={...keep,assistant:{...keep.assistant,variantsByUserVariant:{0:[]}}};
  const edit=await writeHistoryTurnOperation(db,race.id,{operation_id:'runtime-edit-op',base_revision:removed.history_revision,kind:'replace',turn_id:keep.id,turn:edited});
  await assert.rejects(()=>writeHistoryTurnOperation(db,race.id,{operation_id:'runtime-revive-variant-op',base_revision:edit.history_revision,kind:'replace',turn_id:keep.id,turn:keep}),e=>e.type==='history_identity_conflict');
  assert.equal((await readConversationState(db,race.id,{withRevision:true})).revision,edit.history_revision);


  // A segmented commit and its business ledger must succeed together.
  const txId='runtime-segmented-tx',txHead=await beginIncrementalRehearsal(db,txId);
  await db.prepare("CREATE TABLE coast_runtime_segment_ledger(id TEXT PRIMARY KEY,status TEXT NOT NULL,revision TEXT)").run();
  await sql("INSERT INTO coast_runtime_segment_ledger(id,status) VALUES(?,?)",txId,'claimed').run();
  const txTurn=opTurn('runtime-segmented-turn');
  const txManifest=await describeIncrementalOperation({operationId:'segment-tx-op',baseRevision:txHead.revision,kind:'append',turnId:txTurn.id,turn:txTurn});
  await stageIncrementalManifest(db,txId,txManifest);
  await stageIncrementalPart(db,txId,txManifest.operationId,0,new TextEncoder().encode(JSON.stringify(txTurn)));
  const options=(requiredStatus,effectStatus)=>({
    admissionSql:"EXISTS(SELECT 1 FROM coast_runtime_segment_ledger WHERE id=? AND status=?)",
    admissionArgs:[txId,requiredStatus],
    effects:({revision,gateSql,gateArgs})=>[{
      statement:sql("UPDATE coast_runtime_segment_ledger SET status='delivered',revision=? WHERE id=? AND status=? AND "+gateSql,revision,txId,effectStatus,...gateArgs),
      expectedChanges:1
    }]
  });
  await assert.rejects(()=>publishIncrementalOperation(db,txId,txManifest.operationId,options('revoked','claimed')),/incremental_publish_conflict/);
  assert.equal((await sql('SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',txId).first()).revision,txHead.revision);
  await assert.rejects(()=>publishIncrementalOperation(db,txId,txManifest.operationId,options('claimed','revoked')),/NOT NULL|constraint/i);
  assert.equal((await sql('SELECT revision FROM coast_history_inc_heads WHERE conversation_id=?',txId).first()).revision,txHead.revision);
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_inc_turns WHERE conversation_id=?',txId).first()).n,0);
  assert.equal((await sql('SELECT COUNT(*) AS n FROM coast_history_inc_message_ids WHERE conversation_id=?',txId).first()).n,0);
  assert.equal((await sql('SELECT published_revision FROM coast_history_inc_ops WHERE conversation_id=? AND op_id=?',txId,txManifest.operationId).first()).published_revision,null);
  assert.equal((await sql('SELECT status FROM coast_runtime_segment_ledger WHERE id=?',txId).first()).status,'claimed');
  const txReceipt=await publishIncrementalOperation(db,txId,txManifest.operationId,options('claimed','claimed'));
  assert.deepEqual(await sql('SELECT status,revision FROM coast_runtime_segment_ledger WHERE id=?',txId).first(),{status:'delivered',revision:txReceipt.revision});
  const txReplay=await publishIncrementalOperation(db,txId,txManifest.operationId,{effects:()=>{throw Error('replay_must_not_execute_effects');}});
  assert.deepEqual(txReplay,txReceipt);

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
  console.log('D1 runtime history rehearsal passed: migration, freeze, batch rollback, read selection, concurrent turn writes, receipt rollback, large BLOB transport');
}finally{await mf.dispose();}
