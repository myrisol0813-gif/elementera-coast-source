import test from 'node:test';
import assert from 'node:assert/strict';
import { D1Database } from './d1-helper.mjs';
import { routeArchiveV2 } from '../functions/coast-archive-v2-api.js';
import { routeApi } from '../functions/api-router.js';
import { describeObject,digestBytes,ARCHIVE_CHUNK_BYTES } from '../functions/coast-archive-v2-chunks.js';
import { verifyStagedArchiveObject } from '../functions/coast-archive-v2-stage.js';
const origin='https://coast.test';
test('owner API stages, resumes, validates and cancels objects without live writes',async()=>{
 const db=new D1Database(),env={COAST_CHAT_DB:db},owner={v:2};
 const call=(path,method='GET',body)=>routeApi(new Request(origin+'/api/archive/v2'+path,{method,headers:{Origin:origin},...(body===undefined?{}:{body})}),env,owner);
 assert.equal((await routeArchiveV2(new Request(origin+'/api/archive/v2/sessions'),env,null)).status,401);
 assert.equal((await routeApi(new Request(origin+'/api/archive/v2/sessions',{method:'POST',headers:{Origin:'https://other.test'}}),env,owner)).status,403);
 const create=await call('/sessions','POST');assert.equal(create.status,201);const id=(await create.json()).session.id;
 const first=new Uint8Array(ARCHIVE_CHUNK_BYTES).fill(9),last=new Uint8Array([1,2,3]);
 const descriptor=await describeObject(first.length+last.length,[await digestBytes(first),await digestBytes(last)]);
 const base='/sessions/'+id+'/objects',item=base+'/'+descriptor.object_sha256;
 assert.equal((await call(base,'POST',JSON.stringify(descriptor))).status,200);
 assert.equal((await call(item+'/chunks/1','PUT',new Uint8Array([1,2,4]))).status,400);
 assert.equal((await call(item+'/chunks/0','PUT',first)).status,200);
 assert.deepEqual((await (await call(item)).json()).received,[0]);
 await assert.rejects(()=>verifyStagedArchiveObject(db,id,descriptor.object_sha256));
 assert.equal((await (await call(item+'/chunks/0','PUT',first)).json()).existing,true);
 assert.equal((await call(item+'/chunks/1','PUT',last)).status,200);
 assert.equal((await (await call(item)).json()).complete,true);
 assert.equal((await verifyStagedArchiveObject(db,id,descriptor.object_sha256)).size,descriptor.size);
 assert.equal((await call('/sessions/'+id,'DELETE')).status,200);
 assert.equal((await call(item)).status,404);
 assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_archive_chunks').get().n,0);
});

test('archive failure reports only fixed operation and safe reason, never database contents or record identity',async()=>{
 const db={prepare(){throw Error('D1_ERROR: no such column: private_column_secret');}};
 const env={COAST_CHAT_DB:db},owner={v:2};
 const response=await routeArchiveV2(new Request(origin+'/api/archive/v2/records/chat/private-record-id'),env,owner);
 assert.equal(response.status,500);
 const error=(await response.json()).error;
 assert.equal(error.stage,'records:chat:detail');
 assert.equal(error.reason,'schema_column');
 assert.match(error.message,/records:chat:detail/);
 assert.match(error.reference,/^[a-f0-9]{8}$/);
 assert.doesNotMatch(JSON.stringify(error),/private_column_secret|private-record-id/);
});

test('creating a session reaps expired staging bytes but preserves active sessions',async()=>{
 const db=new D1Database(),env={COAST_CHAT_DB:db},owner={v:2};
 const call=(path,method='GET',body)=>routeApi(new Request(origin+'/api/archive/v2'+path,{method,headers:{Origin:origin},...(body===undefined?{}:{body})}),env,owner);
 const expired=(await (await call('/sessions','POST')).json()).session.id;
 const active=(await (await call('/sessions','POST')).json()).session.id;
 const bytes=new Uint8Array([4,5,6]),descriptor=await describeObject(bytes.length,[await digestBytes(bytes)]);
 for(const sid of [expired,active]){
   const base='/sessions/'+sid+'/objects';
   assert.equal((await call(base,'POST',JSON.stringify(descriptor))).status,200);
   assert.equal((await call(base+'/'+descriptor.object_sha256+'/chunks/0','PUT',bytes)).status,200);
 }
 await db.prepare('UPDATE coast_archive_sessions SET expires_at=? WHERE id=?').bind(1,expired).run();
 assert.equal((await call('/sessions','POST')).status,201);
 assert.equal((await call('/sessions/'+expired+'/objects/'+descriptor.object_sha256)).status,404);
 assert.equal((await call('/sessions/'+active+'/objects/'+descriptor.object_sha256)).status,200);
 assert.equal(db.database.prepare('SELECT COUNT(*) AS n FROM coast_archive_chunks').get().n,1);
});

test('restore capacity reports known limits before any cloud staging',async()=>{
 const {MODULES,encodeRecordObject}=await import('../functions/coast-archive-v2-manifest.js');
 const db=new D1Database(),env={COAST_CHAT_DB:db},owner={v:3};
 const root=await encodeRecordObject({kind:'chat',data:{fixture:true}});
 const child=await encodeRecordObject({kind:'attachment',data:{fixture:true}});
 const records=[{module:'chat',id:'fixture',record_object:root.descriptor.object_sha256,media_objects:[],dependencies:[]}];
 for(let i=0;i<80;i++)records.push({module:'attachments',id:'fixture-'+i,record_object:child.descriptor.object_sha256,media_objects:[],dependencies:['chat/fixture']});
 const manifest={format:'elementera-coast-archive',version:2,workspace:'backend',application_id:'com.elementeracoast.source',exported_at:'2026-01-01T00:00:00Z',modules:MODULES.map(module=>({module,coverage:records.some(r=>r.module===module)?'partial':'unavailable',count:records.filter(r=>r.module===module).length})),records,objects:[root.descriptor,child.descriptor]};
 const call=()=>routeApi(new Request(origin+'/api/archive/v2/restore-capacity',{method:'POST',headers:{Origin:origin},body:JSON.stringify({manifest,kind:'chat',id:'fixture'})}),env,owner);
 const blocked=await call();assert.equal(blocked.status,200);const report=await blocked.json();
 assert.equal(report.records,81);assert.equal(report.within_known_limits,false);assert.deepEqual(report.blockers,[{code:'group_records',actual:81,maximum:80}]);
 records.pop();manifest.modules.find(m=>m.module==='attachments').count--;
 const accepted=await (await call()).json();assert.equal(accepted.within_known_limits,true);assert.equal(accepted.byte_verification_pending,true);assert.equal(accepted.statement_budget_pending,true);
 assert.equal(db.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='coast_archive_sessions'").get().n,0);
});

test('staged verification resumes by manifest and never publishes live records',async()=>{
 const {MODULES,encodeRecordObject}=await import('../functions/coast-archive-v2-manifest.js');
 const {createArchiveSession,registerArchiveObject,putArchiveChunk,cancelArchiveSession}=await import('../functions/coast-archive-v2-stage.js');
 const {archiveVerificationStatus,verifyArchiveObjectBatch}=await import('../functions/coast-archive-v2-verification.js');
 const db=new D1Database(),session=await createArchiveSession(db);
 const a=await encodeRecordObject({kind:'chat',data:{fixture:'a'}}),b=await encodeRecordObject({kind:'attachment',data:{fixture:'b'}});
 const records=[{module:'chat',id:'fixture',record_object:a.descriptor.object_sha256,media_objects:[],dependencies:[]},{module:'attachments',id:'fixture-b',record_object:b.descriptor.object_sha256,media_objects:[],dependencies:['chat/fixture']}];
 const manifest={format:'elementera-coast-archive',version:2,workspace:'backend',application_id:'com.elementeracoast.source',exported_at:'2026-01-01T00:00:00Z',modules:MODULES.map(module=>({module,coverage:records.some(r=>r.module===module)?'partial':'unavailable',count:records.filter(r=>r.module===module).length})),records,objects:[a.descriptor,b.descriptor]};
 for(const o of [a,b]){await registerArchiveObject(db,session.id,o.descriptor);for(let i=0;i<o.chunks.length;i++)await putArchiveChunk(db,session.id,o.descriptor.object_sha256,i,o.chunks[i]);}
 const ah=a.descriptor.object_sha256,bh=b.descriptor.object_sha256;
 const first=await archiveVerificationStatus(db,session.id,manifest);assert.equal(first.verified_objects,0);
 const one=await verifyArchiveObjectBatch(db,session.id,manifest,[ah]);assert.equal(one.verified_objects,1);assert.deepEqual(one.pending_objects,[bh]);
 assert.equal((await archiveVerificationStatus(db,session.id,manifest)).verified_objects,1);
 const changed={...manifest,exported_at:'2026-01-02T00:00:00Z'};
 assert.equal((await archiveVerificationStatus(db,session.id,changed)).verified_objects,0);
 await assert.rejects(()=>verifyArchiveObjectBatch(db,session.id,manifest,[ah,ah]),/invalid verification batch/);
 const done=await verifyArchiveObjectBatch(db,session.id,manifest,[bh]);assert.equal(done.all_objects_verified,true);assert.equal(done.publication_pending,true);
 const corrupt=a.chunks[0].slice();corrupt[0]^=1;
 await db.prepare('UPDATE coast_archive_chunks SET data=? WHERE session_id=? AND object_hash=? AND chunk_index=0').bind(corrupt,session.id,ah).run();
 await assert.rejects(()=>verifyArchiveObjectBatch(db,session.id,manifest,[ah]));
 assert.equal((await archiveVerificationStatus(db,session.id,manifest)).all_objects_verified,false);
 assert.equal(db.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
 await cancelArchiveSession(db,session.id);
 assert.equal(db.database.prepare('SELECT count(*) AS n FROM coast_archive_verified_objects').get().n,0);
});

test('reopening the same selected manifest resumes exact staging without publishing',async()=>{
 const {MODULES,encodeRecordObject}=await import('../functions/coast-archive-v2-manifest.js');
 const {registerArchiveObject,putArchiveChunk,archiveObjectStatus,acquireArchiveSession,cancelArchiveSession}=await import('../functions/coast-archive-v2-stage.js');
 const {verifyArchiveObjectBatch,archiveVerificationStatus}=await import('../functions/coast-archive-v2-verification.js');
 const db=new D1Database(),env={COAST_CHAT_DB:db},owner={v:3};
 const obj=await encodeRecordObject({kind:'chat',data:{fixture:'resume'}});
 const manifest={format:'elementera-coast-archive',version:2,workspace:'backend',application_id:'com.elementeracoast.source',exported_at:'2026-01-01T00:00:00Z',modules:MODULES.map(module=>({module,coverage:module==='chat'?'partial':'unavailable',count:module==='chat'?1:0})),records:[{module:'chat',id:'fixture',record_object:obj.descriptor.object_sha256,media_objects:[],dependencies:[]}],objects:[obj.descriptor]};
 const acquire=async m=>routeApi(new Request(origin+'/api/archive/v2/sessions/acquire',{method:'POST',headers:{Origin:origin},body:JSON.stringify({manifest:m})}),env,owner);
 const firstResponse=await acquire(manifest);assert.equal(firstResponse.status,201);
 const first=(await firstResponse.json()).session;assert.equal(first.resumed,false);
 await registerArchiveObject(db,first.id,obj.descriptor);
 await putArchiveChunk(db,first.id,obj.descriptor.object_sha256,0,obj.chunks[0]);
 await verifyArchiveObjectBatch(db,first.id,manifest,[obj.descriptor.object_sha256]);
 const reopened=await acquire({...manifest});assert.equal(reopened.status,200);
 const second=(await reopened.json()).session;assert.equal(second.id,first.id);assert.equal(second.resumed,true);
 assert.equal((await archiveObjectStatus(db,second.id,obj.descriptor.object_sha256)).complete,true);
 assert.equal((await archiveVerificationStatus(db,second.id,manifest)).all_objects_verified,true);
 const changed={...manifest,exported_at:'2026-01-02T00:00:00Z'};
 const distinct=await acquireArchiveSession(db,changed);assert.notEqual(distinct.id,first.id);
 await cancelArchiveSession(db,distinct.id);
 const afterCancel=await acquireArchiveSession(db,changed);assert.notEqual(afterCancel.id,distinct.id);
 await db.prepare('UPDATE coast_archive_sessions SET expires_at=1 WHERE id=?').bind(first.id).run();
 const expired=await acquireArchiveSession(db,manifest);assert.notEqual(expired.id,first.id);
 assert.equal(db.database.prepare('SELECT count(*) AS n FROM coast_archive_resume_keys').get().n,2);
 assert.equal(db.database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='conversation_states'").get().n,0);
});
