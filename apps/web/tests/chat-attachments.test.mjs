import {recoverImageTasks,protectImageHistory,IMAGE_RECOVERY_MS} from '../functions/image-task-recovery.js';
import { attachImageTool } from '../functions/chat-image-tool.js';
import { performFormalChatWithTools,performFormalChatStream } from '../functions/models/model-formal-chat-core.js';
import { D1Database } from './d1-helper.mjs';
import { createConversation, readConversationState, writeConversationState, writeProfile } from '../functions/chat-store.js';
import {
  applyChatAttachmentsToMessages,
  attachmentDeskReceipt,
  attachmentReceiptOnFailure,
  deleteChatAttachment,
  getChatAttachmentRecord,
  listChatAttachmentMetadata,
  uploadChatAttachment,
  saveGeneratedImageOriginal,
  runManualImageGeneration,
} from '../functions/chat-attachments.js';
import assert from 'node:assert/strict';

const original = [
  { role: 'system', content: 'system' },
  { role: 'user', content: '帮我看一下' },
];
const resolved = {
  attachments: [
    { id: 'att-image', type: 'image', name: 'cat.png' },
    { id: 'att-text', type: 'file', name: 'notes.md' },
    { id: 'att-pdf', type: 'file', name: 'book.pdf' },
  ],
  delivered: [
    { id: 'att-image', name: 'cat.png', type: 'image', mode: 'vision' },
    { id: 'att-text', name: 'notes.md', type: 'file', mode: 'text' },
  ],
  not_delivered: [
    { id: 'att-pdf', name: 'book.pdf', reason: 'file_type_unsupported' },
  ],
  vision: { supported: true, images_delivered: 1 },
  text_blocks: ['【文件：notes.md】\nhello coast'],
  image_parts: [{
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,aGVsbG8=' },
  }],
};

const messages = applyChatAttachmentsToMessages(original, resolved);
assert.equal(original[1].content, '帮我看一下', 'attachment delivery does not mutate assembled context');
assert.equal(Array.isArray(messages[1].content), true);
assert.equal(messages[1].content[0].type, 'text');
assert.match(messages[1].content[0].text, /【文件：notes\.md】/);
assert.match(messages[1].content[0].text, /book\.pdf 未递给模型：file_type_unsupported/);
assert.equal(messages[1].content[1].type, 'image_url');

const receipt = attachmentDeskReceipt(resolved);
assert.equal(receipt.uploaded, 3);
assert.equal(receipt.delivered_to_model, 2);
assert.equal(receipt.vision.images_delivered, 1);
assert.equal(receipt.not_delivered[0].reason, 'file_type_unsupported');
const rejected = attachmentReceiptOnFailure(receipt, { type: 'context_window_estimate_exceeded', details: { continuation: false } });
assert.equal(rejected.uploaded, 3);
assert.equal(rejected.delivered_to_model, 0);
assert.equal(rejected.delivered.length, 0);
assert.equal(rejected.not_delivered.length, 3);
assert.equal(rejected.vision.images_delivered, 0);
assert.equal(receipt.delivered_to_model, 2, 'original receipt stays intact');
assert.equal(attachmentReceiptOnFailure(receipt, { type: 'context_window_estimate_exceeded', details: { continuation: true } }), receipt,
  'a stopped continuation does not erase attachments delivered in the first request');

const fileOnly = applyChatAttachmentsToMessages(
  [{ role: 'user', content: '总结' }],
  {
    attachments: [{ id: 'att-text', type: 'file', name: 'notes.md' }],
    delivered: [{ id: 'att-text', name: 'notes.md', type: 'file', mode: 'text' }],
    not_delivered: [],
    vision: { supported: false, images_delivered: 0 },
    text_blocks: ['【文件：notes.md】\nhello'],
    image_parts: [],
  },
);
assert.equal(typeof fileOnly[0].content, 'string');
assert.match(fileOnly[0].content, /hello/);

console.log('chat-attachments: ok');


const db = new D1Database();
const conversation = await createConversation(db, '附件测试', 'main');
const largeBytes = new Uint8Array(3_200_123);
for (let index = 0; index < largeBytes.length; index += 65537) largeBytes[index] = index % 251;
const uploaded = await uploadChatAttachment(db, conversation.id, {
  name: 'large.bin',
  type: 'application/octet-stream',
  size: largeBytes.length,
  async arrayBuffer() { return largeBytes.buffer.slice(0); },
});
assert.equal(uploaded.size, largeBytes.length);
const chunkRows = db.database.prepare('SELECT chunk_index, length(data) AS bytes FROM chat_attachment_chunks WHERE attachment_id = ? ORDER BY chunk_index').all(uploaded.id);
assert.equal(chunkRows.length, 3, 'files larger than a D1 row are stored in bounded chunks');
assert.ok(chunkRows.every((row) => row.bytes <= 1_500_000));
const restored = await getChatAttachmentRecord(db, conversation.id, uploaded.id);
const restoredBytes = new Uint8Array(restored.data);
assert.equal(restoredBytes.length, largeBytes.length);
for (let index = 0; index < largeBytes.length; index += 65537) assert.equal(restoredBytes[index], largeBytes[index]);
await deleteChatAttachment(db, conversation.id, uploaded.id);
assert.equal(db.database.prepare('SELECT count(*) AS count FROM chat_attachment_chunks WHERE attachment_id = ?').get(uploaded.id).count, 0);
assert.equal(db.database.prepare('SELECT count(*) AS count FROM chat_attachments WHERE id = ?').get(uploaded.id).count, 0);

console.log('chat-attachments-storage: ok');


await assert.rejects(
  () => listChatAttachmentMetadata(db, conversation.id, Array.from({ length: 13 }, (_, index) => `att-${index + 1}`)),
  (error) => error?.type === 'too_many_attachments'
    && error?.status === 400
    && error?.message === '每轮最多 12 个附件。',
);

const generatedTurn='generated-turn-fixture', generatedMessage='generated-assistant-fixture';
await writeConversationState(db,conversation.id,{turns:[{id:generatedTurn,user:{variants:[{id:'generated-user-fixture',content:'draw'}]}}]});
const generatedPng=Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0]);
const savedImage=await saveGeneratedImageOriginal(db,{conversationId:conversation.id,turnId:generatedTurn,messageId:generatedMessage,generated:{bytes:generatedPng,mime:'image/png',provider:'openrouter',requested_model:'fixture/image:free',reported_model:'fixture/image:free',cost_usd:0,prompt:'draw a wolf'},visionSupported:true});
const savedOriginal=await getChatAttachmentRecord(db,conversation.id,savedImage.attachment.id);
assert.equal(savedOriginal.turn_id,generatedTurn);
assert.equal(savedOriginal.integrity,'sha256_verified');
assert.deepEqual(new Uint8Array(savedOriginal.data),generatedPng);
assert.equal(savedImage.readback.receipt.status,'prepared');
assert.equal(savedImage.attachment.image_generation.message_id,generatedMessage);
assert.equal(savedImage.attachment.image_generation.cost_usd,0);
await writeConversationState(db,conversation.id,{turns:[{id:generatedTurn,user:{variants:[{id:'generated-user-fixture',content:'draw'}]},assistant:{variantsByUserVariant:{0:[{id:generatedMessage,content:'',attachments:[savedImage.attachment]}]}}}]});
const persistedImage=(await readConversationState(db,conversation.id)).turns[0].assistant.variantsByUserVariant['0'][0].attachments[0];
assert.deepEqual(persistedImage,savedImage.attachment);
await assert.rejects(()=>saveGeneratedImageOriginal(db,{conversationId:conversation.id,turnId:'missing-turn',messageId:generatedMessage,generated:{}}),e=>e.type==='generated_source_invalid');

const jobDb=new D1Database();
const jobChat=await createConversation(jobDb,'图像任务','main');
await writeConversationState(jobDb,jobChat.id,{turns:[{id:'job-turn',user:{variants:[{id:'job-user',content:'draw'}]}}]});
const jobEnv={COAST_CHAT_DB:jobDb,OPENROUTER_API_KEY:'test-key'};
const mockDiscover=async(_,key)=>{assert.equal(key,'test-key');return [{id:'fixture/paid'},{id:'fixture/image:free'}]};
const jobInput={conversation_id:jobChat.id,turn_id:'job-turn',user_variant_id:'job-user',message_id:'job-assistant',prompt:'draw a wolf'};
let jobCalls=0;
const mockGenerate=async(config,input)=>{jobCalls++;assert.equal(config.allowPaid,true);assert.equal(config.model,'fixture/paid');assert.equal(input.prompt,'draw a wolf');const pending=(await readConversationState(jobDb,jobChat.id)).turns[0].assistant.variantsByUserVariant['0'][0];assert.equal(pending.finish_reason,'image_pending');return {bytes:generatedPng,mime:'image/png',provider:'openrouter',requested_model:config.model,reported_model:config.model,cost_usd:0.025,prompt:input.prompt}};
await assert.rejects(()=>runManualImageGeneration(jobEnv,jobInput,{generate:mockGenerate,discover:mockDiscover}),e=>e.type==='image_not_configured');
await writeProfile(jobDb,{current_image_model:'fixture/missing',model_box:{image:['fixture/missing']}});
await assert.rejects(()=>runManualImageGeneration(jobEnv,jobInput,{generate:mockGenerate,discover:mockDiscover}),e=>e.type==='image_model_unavailable');
await writeProfile(jobDb,{current_image_model:'fixture/paid',model_box:{image:['fixture/paid']}});
const jobResult=await runManualImageGeneration(jobEnv,jobInput,{generate:mockGenerate,discover:mockDiscover});
assert.match(jobResult.history.history_revision,/^[a-f0-9]{64}$/);
assert.equal(jobResult.history.turns[0].assistant.variantsByUserVariant['0'][0].content,'');
assert.equal(jobResult.history.turns[0].assistant.variantsByUserVariant['0'][0].finish_reason,'stop');
assert.deepEqual(jobResult.history.turns[0].assistant.variantsByUserVariant['0'][0].attachments,[jobResult.attachment]);
assert.deepEqual(new Uint8Array((await getChatAttachmentRecord(jobDb,jobChat.id,jobResult.attachment.id)).data),generatedPng);
assert.equal(jobResult.readback.status,'vision_unknown');
assert.equal(jobResult.attachment.image_generation.cost_usd,0.025);
await assert.rejects(()=>runManualImageGeneration(jobEnv,jobInput,{generate:mockGenerate,discover:mockDiscover}),e=>e.type==='image_already_reserved');
assert.equal(jobCalls,1);
await assert.rejects(()=>runManualImageGeneration(jobEnv,{...jobInput,message_id:'job-failed'},{discover:mockDiscover,generate:async()=>{throw Error('private upstream error')}}),e=>e.type==='image_generation_failed');
assert.equal((await readConversationState(jobDb,jobChat.id)).turns[0].assistant.variantsByUserVariant['0'][1].finish_reason,'image_failed');
assert.equal(jobDb.database.prepare('SELECT count(*) AS n FROM chat_attachments').get().n,1);

const toolChat=await createConversation(jobDb,'自主绘图','main');
const toolHistory={turns:[{id:'tool-turn',user:{variants:[{id:'tool-user',content:'draw'}]},assistant:{variantsByUserVariant:{0:[{id:'tool-assistant',content:'',finish_reason:'image_tool_ready'}]}}}]};
await writeConversationState(jobDb,toolChat.id,toolHistory);
const toolArgs={conversationId:toolChat.id,turnId:'tool-turn',messageId:'tool-assistant',roomType:'main',chatModel:'openai/gpt-fixture',enabled:true};
const fakeBase={tools:[{type:'function',function:{name:'fixture_tool',parameters:{type:'object',properties:{}}}}],executeTool:async()=>({ok:true})};
const visionCatalog={groups:{openai_chat:[{id:'openai/gpt-fixture',architecture:{input_modalities:['text','image']}}]}};
let imageCalls=0;
const deps={catalog:async()=>visionCatalog,discover:mockDiscover,generate:async(c,p)=>{imageCalls++;return {bytes:generatedPng,mime:'image/png',provider:'openrouter',requested_model:c.model,prompt:p.prompt,cost_usd:0.025}}};
const tool=await attachImageTool(jobEnv,fakeBase,toolArgs,deps);
assert.equal(tool.tools.at(-1).function.name,'image_generate');
const denied=await attachImageTool(jobEnv,fakeBase,{...toolArgs,enabled:false},deps);
assert.equal(denied,fakeBase);
const originalFetch=globalThis.fetch;
let requests=[];
try{
  globalThis.fetch=async(url,options={})=>{
    if(String(url).includes('/models?'))return new Response(JSON.stringify({data:[{id:'openai/gpt-fixture',name:'GPT fixture',architecture:{input_modalities:['text','image'],output_modalities:['text']},supported_parameters:['tools','tool_choice']}]}));
    const p=JSON.parse(options.body);requests.push(p);
    if(requests.length===1)return new Response(JSON.stringify({model:'openai/gpt-fixture',choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'img-call',type:'function',function:{name:'image_generate',arguments:JSON.stringify({prompt:'a wolf'})}}]}}]}));
    assert.equal(p.messages.at(-2).role,'tool');
    assert.doesNotMatch(p.messages.at(-2).content,/base64|data:image/);
    assert.equal(p.messages.at(-1).role,'user');
    assert.equal(p.messages.at(-1).content[1].image_url.url,'data:image/png;base64,'+btoa(String.fromCharCode(...generatedPng)));
    return new Response(JSON.stringify({model:'openai/gpt-fixture',choices:[{finish_reason:'stop',message:{role:'assistant',content:''}}]}));
  };
  const result=await performFormalChatWithTools(jobEnv,{model:'openai/gpt-fixture',messages:[{role:'user',content:'draw'}],tools:tool.tools},{executeTool:tool.executeTool,takePrivateContinuation:tool.takePrivateContinuation,hasGeneratedImage:tool.hasGeneratedImage});
  assert.equal(result.message.content,'');
  assert.equal(result.tool_results[0].result.status,'saved');
  assert.doesNotMatch(JSON.stringify(result),/data:image|base64/);
  assert.equal(requests.length,2);
}finally{globalThis.fetch=originalFetch;}
assert.equal(imageCalls,1);
assert.equal((await tool.executeTool({function:{name:'image_generate',arguments:'{"prompt":"again"}'}})).ok,false);
assert.equal(tool.takePrivateContinuation().length,0);
const afterImage=(await readConversationState(jobDb,toolChat.id)).turns[0].assistant.variantsByUserVariant['0'][0];
assert.equal(afterImage.finish_reason,'image_saved');
assert.equal(afterImage.attachments.length,1);
const oldClient=structuredClone(toolHistory);
oldClient.turns[0].assistant.variantsByUserVariant[0][0].finish_reason='stop';
oldClient.turns[0].assistant.variantsByUserVariant[0][0].content='Here is your picture.';
const merged=await writeConversationState(jobDb,toolChat.id,oldClient);
assert.deepEqual(merged.turns[0].assistant.variantsByUserVariant['0'][0].attachments,afterImage.attachments);
assert.equal(merged.turns[0].assistant.variantsByUserVariant['0'][0].content,'Here is your picture.');

const leaseClock=Date.parse('2026-11-26T00:00:00Z');
const leaseState={turns:[{id:'lease-turn',user:{variants:[{id:'lease-user'}]},assistant:{variantsByUserVariant:{'0':[
  {id:'pending',content:'',created_at:new Date(leaseClock).toISOString(),finish_reason:'image_pending'},
  {id:'ready',content:'connecting',created_at:new Date(leaseClock).toISOString(),finish_reason:'image_tool_ready'},
  {id:'saved',content:'',created_at:new Date(leaseClock).toISOString(),finish_reason:'image_saved',attachments:[{id:'original',image_generation:{message_id:'saved'}}]}
]}}}]};
assert.equal(recoverImageTasks(leaseState,leaseClock+IMAGE_RECOVERY_MS-1),false);
assert.equal(protectImageHistory(leaseState,{turns:[]}), 'image_pending');
assert.equal(recoverImageTasks(leaseState,leaseClock+IMAGE_RECOVERY_MS),true);
assert.deepEqual(leaseState.turns[0].assistant.variantsByUserVariant['0'].map(v=>v.finish_reason),['image_failed','cancelled','image_saved_interrupted']);
assert.equal(leaseState.turns[0].assistant.variantsByUserVariant['0'][2].attachments[0].id,'original');
assert.equal(recoverImageTasks(leaseState,leaseClock+2*IMAGE_RECOVERY_MS),false);
assert.equal(protectImageHistory(leaseState,{turns:[]}), 'image_history_changed');
assert.equal(protectImageHistory(leaseState,{turns:[]},{allowDelete:true}),null);
const staleImageHistory=structuredClone(leaseState);
staleImageHistory.turns[0].assistant.variantsByUserVariant['0'][2].attachments=[];
staleImageHistory.turns[0].assistant.variantsByUserVariant['0'][2].finish_reason='image_tool_ready';
assert.equal(protectImageHistory(leaseState,staleImageHistory),null);
assert.equal(staleImageHistory.turns[0].assistant.variantsByUserVariant['0'][2].attachments[0].id,'original');
assert.equal(staleImageHistory.turns[0].assistant.variantsByUserVariant['0'][2].finish_reason,'image_saved_interrupted');
const deletionRevision=await readConversationState(jobDb,toolChat.id);
await assert.rejects(()=>writeConversationState(jobDb,toolChat.id,{turns:[]}),e=>e.type==='image_history_changed');
await assert.rejects(()=>writeConversationState(jobDb,toolChat.id,{turns:[]},{deleteRevision:'wrong'}),e=>e.type==='image_history_changed');
assert.equal((await writeConversationState(jobDb,toolChat.id,{turns:[]},{deleteRevision:deletionRevision.updated_at})).turns.length,0);

for(const vision of [true,false,null]){
  const c=await createConversation(jobDb,'流式绘图','main');
  const h={turns:[{id:'sse-turn',user:{variants:[{id:'sse-user',content:'draw'}]},assistant:{variantsByUserVariant:{0:[{id:'sse-assistant',content:'',finish_reason:'image_tool_ready'}]}}}]};
  await writeConversationState(jobDb,c.id,h);
  const tool=await attachImageTool(jobEnv,fakeBase,{...toolArgs,conversationId:c.id,turnId:'sse-turn',messageId:'sse-assistant',expectedImageModel:'fixture/paid'},{...deps,catalog:async()=>({groups:{openai_chat:[{id:'openai/gpt-fixture',architecture:vision===null?{}:{input_modalities:vision?['text','image']:['text']}}]}})});
  const sse=(...chunks)=>new Response(chunks.map(v=>'data: '+JSON.stringify(v)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  let rounds=0;const events=[];
  try{
    globalThis.fetch=async(url,options={})=>{
      const p=JSON.parse(options.body);rounds++;
      if(rounds===1)return sse({model:'openai/gpt-fixture',choices:[{delta:{tool_calls:[{index:0,id:'img-sse',type:'function',function:{name:'image_generate',arguments:'{"prompt":"wolf"}'}}]},finish_reason:'tool_calls'}]});
      const output=p.messages.find(m=>m.role==='tool');
      assert.doesNotMatch(output.content,/data:image|base64/);
      assert.equal(JSON.parse(output.content).readback.status,vision===true?'prepared':vision===false?'model_no_vision':'vision_unknown');
      if(vision===true){
        assert.equal(p.messages.at(-1).content[1].image_url.url,'data:image/png;base64,'+btoa(String.fromCharCode(...generatedPng)));
        // Exercise a genuine continuation failure after the image has already been saved.
        return new Response('{"error":{"message":"fixture continuation failure"}}',{status:502});
      }
      assert.equal(p.messages.at(-1).role,'tool');
      assert.doesNotMatch(JSON.stringify(p.messages),/data:image|base64/);
      return sse({model:'openai/gpt-fixture',choices:[{delta:{},finish_reason:'stop'}]});
    };
    const consume=async()=>{for await(const event of performFormalChatStream(jobEnv,{model:'openai/gpt-fixture',messages:[{role:'user',content:'draw'}],tools:tool.tools},{executeTool:tool.executeTool,takePrivateContinuation:tool.takePrivateContinuation,hasGeneratedImage:tool.hasGeneratedImage}))events.push(event);};
    if(vision===true)await assert.rejects(consume);else await consume();
  }finally{globalThis.fetch=originalFetch;}
  assert.equal(rounds,2);
  assert.equal(events.find(e=>e.event==='tool').data.result.status,'saved');
  assert.doesNotMatch(JSON.stringify(events),/data:image|base64/);
  const saved=(await readConversationState(jobDb,c.id)).turns[0].assistant.variantsByUserVariant['0'][0];
  assert.equal(saved.attachments.length,1);
  assert.deepEqual(new Uint8Array((await getChatAttachmentRecord(jobDb,c.id,saved.attachments[0].id)).data),generatedPng);
}


{
  const {privateMediaResponse}=await import('../functions/private-media-response.js');
  const svg=new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  for(const mime of ['image/svg+xml','text/html','image/png','image/jpeg','image/webp']){
    const response=privateMediaResponse(svg,{mime,name:'测试.svg'});
    assert.equal(response.headers.get('Content-Type'),'application/octet-stream');
    assert.match(response.headers.get('Content-Disposition'),/^attachment;/);
    assert.match(response.headers.get('Content-Disposition'),/filename\*=UTF-8''/);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    assert.equal(response.headers.get('X-Content-Type-Options'),'nosniff');
    assert.equal(response.headers.get('Cross-Origin-Resource-Policy'),'same-origin');
    assert.match(response.headers.get('Content-Security-Policy'),/sandbox/);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()),svg);
  }
  const png=Uint8Array.from([137,80,78,71,13,10,26,10,0]);
  const response=privateMediaResponse(png,{mime:'image/png',name:'图.png'});
  assert.equal(response.headers.get('Content-Type'),'image/png');
  assert.match(response.headers.get('Content-Disposition'),/^inline;/);
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),png);
  assert.match(privateMediaResponse(png,{mime:'image/png',allowInline:false}).headers.get('Content-Disposition'),/^attachment;/);
  const {renderMessageAttachments}=await import('../elementera-mcp/deploy-pages/public/features/chat/chat-attachments.js');
  const card=renderMessageAttachments([{id:'svg',type:'image',mime:'image/svg+xml',name:'test.svg'}],'fixture');
  assert.ok(card.includes('download'));
  assert.ok(!card.includes('<img'));
}


{
  const faultDb=new D1Database();
  const cv=await createConversation(faultDb,'attachment integrity fixture','main');
  const payload=Uint8Array.from([1,2,3,4,5,6]);
  const file={name:'fixture.bin',type:'application/octet-stream',size:payload.length,arrayBuffer:async()=>payload.slice().buffer};
  const upload=()=>uploadChatAttachment(faultDb,cv.id,file);
  const missing=await upload();
  faultDb.database.prepare('DELETE FROM chat_attachment_chunks WHERE attachment_id=?').run(missing.id);
  await assert.rejects(()=>getChatAttachmentRecord(faultDb,cv.id,missing.id),e=>e.type==='attachment_read_failed');
  const shifted=await upload();
  faultDb.database.prepare('UPDATE chat_attachment_chunks SET chunk_index=1 WHERE attachment_id=?').run(shifted.id);
  await assert.rejects(()=>getChatAttachmentRecord(faultDb,cv.id,shifted.id),e=>e.type==='attachment_read_failed');
  const short=await upload();
  faultDb.database.prepare('UPDATE chat_attachment_chunks SET data=? WHERE attachment_id=?').run(payload.slice(0,3),short.id);
  await assert.rejects(()=>getChatAttachmentRecord(faultDb,cv.id,short.id),e=>e.type==='attachment_read_failed');
  const legacy=await upload();
  faultDb.database.prepare('DELETE FROM chat_attachment_integrity WHERE attachment_id=?').run(legacy.id);
  faultDb.database.prepare('DELETE FROM chat_attachment_chunks WHERE attachment_id=?').run(legacy.id);
  faultDb.database.prepare('UPDATE chat_attachments SET data=? WHERE id=?').run(payload,legacy.id);
  const legacyRow=await getChatAttachmentRecord(faultDb,cv.id,legacy.id);
  assert.deepEqual(new Uint8Array(legacyRow.data),payload);
  assert.equal(legacyRow.integrity,'legacy_length_checked');
  faultDb.database.prepare('UPDATE chat_attachments SET data=? WHERE id=?').run(payload.slice(0,1),legacy.id);
  await assert.rejects(()=>getChatAttachmentRecord(faultDb,cv.id,legacy.id),e=>e.type==='attachment_read_failed');
  const count=()=>faultDb.database.prepare('SELECT count(*) AS n FROM chat_attachments').get().n;
  const before=count();
  const batch=faultDb.batch.bind(faultDb);
  let injected=false;
  faultDb.batch=async statements=>{
    if(!injected&&statements[0]?.sql.includes('INSERT INTO chat_attachments')){
      injected=true;
      return batch([...statements,faultDb.prepare('INSERT INTO missing_fixture_table VALUES (1)').bind()]);
    }
    return batch(statements);
  };
  await assert.rejects(upload,e=>e.type==='attachment_save_failed');
  assert.equal(injected,true);
  assert.equal(count(),before,'failed batch rolls back attachment metadata');
  faultDb.batch=async statements=>{
    const result=await batch(statements);
    if(statements[0]?.sql.includes('INSERT INTO chat_attachments')){
      const id=statements[0].params[0];
      faultDb.database.prepare('UPDATE chat_attachment_chunks SET data=? WHERE attachment_id=?').run(Uint8Array.from([6,5,4,3,2,1]),id);
    }
    return result;
  };
  await assert.rejects(upload,e=>e.type==='attachment_save_failed');
  assert.equal(count(),before,'same-length corruption is detected at upload readback');
  faultDb.batch=batch;
  const good=await upload();
  const goodRow=await getChatAttachmentRecord(faultDb,cv.id,good.id);
  assert.deepEqual(new Uint8Array(goodRow.data),payload);
  assert.equal(goodRow.integrity,'sha256_verified');
  const fingerprint=faultDb.database.prepare('SELECT sha256,byte_length FROM chat_attachment_integrity WHERE attachment_id=?').get(good.id);
  assert.match(fingerprint.sha256,/^[a-f0-9]{64}$/);
  assert.equal(fingerprint.byte_length,payload.length);
  faultDb.database.prepare('UPDATE chat_attachment_chunks SET data=? WHERE attachment_id=?').run(Uint8Array.from([6,5,4,3,2,1]),good.id);
  await assert.rejects(()=>getChatAttachmentRecord(faultDb,cv.id,good.id),e=>e.type==='attachment_read_failed');
  await deleteChatAttachment(faultDb,cv.id,good.id);
  assert.equal(faultDb.database.prepare('SELECT count(*) AS n FROM chat_attachment_integrity WHERE attachment_id=?').get(good.id).n,0);
}

{
  const {bindChatAttachmentsToTurn}=await import('../functions/chat-attachments.js');
  const stateDb=new D1Database();
  const cv=await createConversation(stateDb,'publication fixture','main');
  const original=Uint8Array.from([7,8,9,10]);
  const file={name:'pending.bin',type:'application/octet-stream',size:original.length,arrayBuffer:async()=>original.slice().buffer};
  const batch=stateDb.batch.bind(stateDb);
  let checked=false;
  stateDb.batch=async statements=>{
    const result=await batch(statements);
    if(!checked&&statements[0]?.sql.includes('INSERT INTO chat_attachments')){
      checked=true;
      const id=statements[0].params[0];
      const row=stateDb.database.prepare('SELECT state FROM chat_attachment_integrity WHERE attachment_id=?').get(id);
      assert.equal(row.state,'staging');
      await assert.rejects(()=>getChatAttachmentRecord(stateDb,cv.id,id),e=>e.type==='attachment_not_ready');
      await assert.rejects(()=>listChatAttachmentMetadata(stateDb,cv.id,[id]),e=>e.type==='attachment_not_ready');
      await assert.rejects(()=>bindChatAttachmentsToTurn(stateDb,cv.id,'not-published',[id]),e=>e.type==='attachment_not_ready');
    }
    return result;
  };
  const a=await uploadChatAttachment(stateDb,cv.id,file);
  assert.equal(checked,true);
  assert.equal(stateDb.database.prepare('SELECT state FROM chat_attachment_integrity WHERE attachment_id=?').get(a.id).state,'ready');
  stateDb.batch=batch;
  const b=await uploadChatAttachment(stateDb,cv.id,file);
  stateDb.database.prepare("UPDATE chat_attachment_integrity SET state='failed' WHERE attachment_id=?").run(b.id);
  await assert.rejects(()=>getChatAttachmentRecord(stateDb,cv.id,b.id),e=>e.type==='attachment_not_ready');
  await assert.rejects(()=>bindChatAttachmentsToTurn(stateDb,cv.id,'turn-a',[a.id,b.id]),e=>e.type==='attachment_not_ready');
  assert.equal((await getChatAttachmentRecord(stateDb,cv.id,a.id)).turn_id,null);
  stateDb.database.prepare("UPDATE chat_attachment_integrity SET state='ready' WHERE attachment_id=?").run(b.id);
  await bindChatAttachmentsToTurn(stateDb,cv.id,'turn-a',[a.id,b.id]);
  assert.equal((await getChatAttachmentRecord(stateDb,cv.id,a.id)).turn_id,'turn-a');
  assert.equal((await getChatAttachmentRecord(stateDb,cv.id,b.id)).turn_id,'turn-a');
  await assert.rejects(()=>bindChatAttachmentsToTurn(stateDb,cv.id,'turn-b',[a.id]),e=>e.type==='attachment_already_sent');
  await assert.rejects(()=>deleteChatAttachment(stateDb,cv.id,a.id),e=>e.type==='attachment_already_sent');
}

{
  const {routeChatApi}=await import('../functions/chat-router.js');
  const uploadDb=new D1Database(), cv=await createConversation(uploadDb,'bounded upload fixture','main');
  const url='https://coast.test/api/chat/attachments';
  const send=(body,headers={})=>routeChatApi(new Request(url,{method:'POST',headers:{Origin:'https://coast.test',...headers},body,...(body instanceof ReadableStream?{duplex:'half'}:{})}),{COAST_CHAT_DB:uploadDb});
  const form=()=>{const f=new FormData();f.set('conversation_id',cv.id);f.set('file',new Blob(['fixture'],{type:'text/plain'}),'fixture.txt');return f;};
  const extra=form();extra.append('file',new Blob(['other']),'other.txt');
  assert.equal((await send(extra)).status,400);
  const unknown=form();unknown.append('extra','unexpected');
  assert.equal((await send(unknown)).status,400);
  const duplicate=form();duplicate.append('conversation_id',cv.id);
  assert.equal((await send(duplicate)).status,400);
  let cancelled=false;
  const over=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(10*1024*1024+1));},cancel(){cancelled=true;}});
  const rejected=await send(over,{'Content-Type':'multipart/form-data; boundary=fixture'});
  assert.equal(rejected.status,413);
  assert.equal(cancelled,true);
  const good=await send(form());
  assert.equal(good.status,201);
  const id=(await good.json()).attachment.id;
  assert.equal(new TextDecoder().decode((await getChatAttachmentRecord(uploadDb,cv.id,id)).data),'fixture');
  assert.equal(uploadDb.database.prepare('SELECT count(*) AS n FROM chat_attachments').get().n,1);
}
