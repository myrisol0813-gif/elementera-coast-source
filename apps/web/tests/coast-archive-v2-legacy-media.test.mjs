import test from 'node:test';
import assert from 'node:assert/strict';
import {D1Database} from './d1-helper.mjs';
import {importRikkaHubConversation} from '../functions/rikkahub-import-store.js';
import {readArchiveChat} from '../functions/coast-archive-v2-records.js';
import {listArchiveAttachments,readArchiveAttachment,prepareArchiveAttachment} from '../functions/coast-archive-v2-media.js';
import {createConversation} from '../functions/chat-store.js';
import {digestBytes} from '../functions/coast-archive-v2-chunks.js';

test('legacy large-window V2 export projects links and originals without migrating the live window',async()=>{
 const db=new D1Database(),target=new D1Database();
 const c=await importRikkaHubConversation(db,{source_window_id:'large-legacy',title:'fixture',messages:[{id:'u1',role:'user',content:'x'.repeat(965000),created_at:'2026-01-01T00:00:00Z'}]});
 const cid=c.conversation_id;
 // Use a synthetic receipt token beyond JS safe integer range.
 const initial=await db.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').bind(cid).first();
 const raw=initial.state_json.replace('"version":4','"version":4,"fixture_precision":900719925474099312345');
 await db.prepare('UPDATE conversation_states SET state_json=? WHERE conversation_id=?').bind(raw,cid).run();
 const sizes=[1894316,680081,237474,2827915], originals=new Map();
 for(let i=0;i<sizes.length;i++){
  const id='legacy-'+i,bytes=new Uint8Array(sizes[i]);bytes.fill(i+1);bytes[bytes.length-1]=255;
  originals.set(id,bytes);
  await db.prepare('INSERT INTO rikkahub_import_attachments (id,conversation_id,message_id,filename,mime_type,byte_length,sha256,created_at) VALUES (?,?,?,?,?,?,?,?)').bind(id,cid,'u1',id+'.jpg','image/jpeg',bytes.length,await digestBytes(bytes),123).run();
  const encoded=Buffer.from(bytes).toString('base64');
  for(let j=0;j<encoded.length;j+=524288)await db.prepare('INSERT INTO rikkahub_import_attachment_chunks VALUES (?,?,?)').bind(id,j/524288,encoded.slice(j,j+524288)).run();
 }
 const archive=await readArchiveChat(db,cid);
 assert.ok(archive.history_json.includes('900719925474099312345'));
 const turn=JSON.parse(archive.history_json).turns[0];
 assert.deepEqual(turn.user.variants[0].attachments.map(a=>a.id).sort(),[...originals.keys()]);
 const listed=[];let cursor='';
 do{const page=await listArchiveAttachments(db,{cursor,limit:50});listed.push(...page.items);cursor=page.next_cursor;}while(cursor);
 assert.equal(listed.length,4);
 const restored=await createConversation(target,'isolated','main');
 for(const item of listed){
  assert.equal(item.turn_id,turn.id);
  const a=await readArchiveAttachment(db,cid,item.id);
  assert.deepEqual(Buffer.concat(a.chunks.map(x=>Buffer.from(x))),Buffer.from(originals.get(item.id)));
  const statements=await prepareArchiveAttachment(target,{...a.metadata,conversation_id:restored.id,turn_id:null},a.descriptor,(async function*(){yield* a.chunks;})(),{conversationIds:new Set([restored.id])});
  await target.batch(statements);
  const readback=await readArchiveAttachment(target,restored.id,item.id);
  assert.equal(readback.descriptor.object_sha256,a.descriptor.object_sha256);
 }
 assert.equal((await db.prepare('SELECT state_json FROM conversation_states WHERE conversation_id=?').bind(cid).first()).state_json,raw);
 assert.equal((await db.prepare('SELECT count(*) AS n FROM rikkahub_import_attachments WHERE conversation_id=?').bind(cid).first()).n,4);
 assert.equal((await db.prepare('SELECT count(*) AS n FROM chat_attachments WHERE conversation_id=?').bind(cid).first()).n,0);
 await db.prepare('DELETE FROM rikkahub_import_attachment_chunks WHERE attachment_id=? AND chunk_index=1').bind('legacy-0').run();
 await assert.rejects(readArchiveAttachment(db,cid,'legacy-0'),e=>e.type==='archive_legacy_attachment_invalid');
});
