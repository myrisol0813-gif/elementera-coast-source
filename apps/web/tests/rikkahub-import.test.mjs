import assert from 'node:assert/strict';
import fs from 'node:fs';
import { activeBranch, appendTurn, normalizeState } from '../elementera-mcp/deploy-pages/public/features/chat-state.js';
import { contextMessages } from '../elementera-mcp/deploy-pages/public/features/chat/chat-context.js';
import { APP_CACHE_NAME, APP_CACHE_VERSION } from '../scripts/cache-versions.mjs';

const importedTurns = Array.from({ length: 192 }, (_, index) => ({
  id: `rikka-turn-${index}`,
  user: {
    active: 0,
    variants: [{
      id: `rikka-user-${index}`,
      content: `旧问题 ${index}`,
      created_at: '2026-08-01T00:00:00Z',
      message_source: 'rikkahub',
    }],
  },
  assistant: {
    activeByUserVariant: { 0: 0 },
    variantsByUserVariant: { 0: [{
      id: `rikka-assistant-${index}`,
      content: `旧回复 ${index}`,
      created_at: '2026-08-01T00:00:10Z',
      model_id: 'old-model',
      message_source: 'rikkahub',
    }] },
  },
}));

let state = normalizeState({ turns: importedTurns });
assert.equal(state.turns.length, 192, 'RikkaHub 最大窗口不能再被旧的 100-turn 上限截断');
assert.equal(activeBranch(state.turns[0]).user.message_source, 'rikkahub');
assert.equal(activeBranch(state.turns[0]).assistant.message_source, 'rikkahub');

const appended = appendTurn(state, '回到海岸后的新问题', {
  message_source: 'owner_web',
  display_author: '屋主',
});
state = appended.state;
assert.equal(state.turns.length, 193);
assert.equal(state.turns[0].id, 'rikka-turn-0');

const context = contextMessages(state, appended.turn.id, { recentTurns: 8 });
assert.equal(context.length, 15, 'RikkaHub 当前窗口只应递入最近约 8 轮，而不是整个 192-turn 档案');
assert.deepEqual(
  context.slice(0, 2).map(({ role, content }) => ({ role, content })),
  [
    { role: 'user', content: '旧问题 185' },
    { role: 'assistant', content: '旧回复 185' },
  ],
  'RikkaHub 旧消息应在自己的窗口里作为最近上下文继续使用',
);
assert.deepEqual(
  context.at(-1),
  { role: 'user', content: '回到海岸后的新问题', turn_id: appended.turn.id },
  '当前新消息必须位于上下文末尾',
);
assert.equal(context.some(({ content }) => content === '旧问题 184'), false, '更早的 RikkaHub 档案不能越过最近上下文窗口');

const openContext = contextMessages(state, appended.turn.id, { recentTurns: 500 });
assert.equal(openContext.length, 385, 'PWA 不得在 recentTurns 之前另设 20-message 客户端上限');
assert.deepEqual(
  openContext.slice(0, 2).map(({ role, content }) => ({ role, content })),
  [
    { role: 'user', content: '旧问题 0' },
    { role: 'assistant', content: '旧回复 0' },
  ],
  '足够大的 recentTurns 应允许当前窗口已有历史完整进入后端裁剪阶段',
);

const schema = fs.readFileSync(new URL('../functions/chat-schema.js', import.meta.url), 'utf8');
const store = fs.readFileSync(new URL('../functions/chat-store.js', import.meta.url), 'utf8');
const importer = fs.readFileSync(new URL('../functions/rikkahub-import-store.js', import.meta.url), 'utf8');
const conversations = fs.readFileSync(new URL('../elementera-mcp/deploy-pages/public/features/chat/chat-conversations.js', import.meta.url), 'utf8');
const render = fs.readFileSync(new URL('../elementera-mcp/deploy-pages/public/features/chat/chat-render.js', import.meta.url), 'utf8');
const index = fs.readFileSync(new URL('../elementera-mcp/deploy-pages/index.html', import.meta.url), 'utf8');
const serviceWorker = fs.readFileSync(new URL('../elementera-mcp/deploy-pages/service-worker.js', import.meta.url), 'utf8');
const cacheVersions = fs.readFileSync(new URL('../scripts/cache-versions.mjs', import.meta.url), 'utf8');

assert.match(schema, /source TEXT NOT NULL DEFAULT 'coast'/);
assert.match(schema, /source_window_id TEXT/);
assert.match(schema, /idx_conversations_source_window/);
assert.match(store, /MESSAGE_SOURCES = new Set\(\['owner_web', 'official_mcp', 'rikkahub'\]\)/);
assert.match(store, /c\.source != 'rikkahub'/, '跨窗口活动消息不能读取 RikkaHub 档案');
assert.match(importer, /INSERT INTO conversation_states/, '导入正文必须写 canonical history');
assert.match(importer, /await db.batch\(writes\)/, '整窗原子提交');
assert.doesNotMatch(importer, /history_json/, 'RikkaHub 不应再拥有平行 history owner');
assert.doesNotMatch(importer, /CREATE TABLE IF NOT EXISTS rikkahub_imports/, 'RikkaHub 不应再拥有平行 conversation owner');
assert.match(conversations, /requestJson\(`\$\{API\.history\}\?conversation_id=/, '打开 RikkaHub 仍应走普通 history');
assert.doesNotMatch(conversations, /fetchRikkaHubHistory/);
assert.doesNotMatch(render, /rikkahubArchives/);
assert.ok(index.includes(`/public/styles/rikkahub.css?v=${APP_CACHE_VERSION}`), '主 PWA 必须实际加载 RikkaHub 样式');
assert.ok(serviceWorker.includes(APP_CACHE_NAME), '主 PWA cache name 必须来自统一版本源');
assert.ok(serviceWorker.includes(`/public/styles/rikkahub.css?v=${APP_CACHE_VERSION}`), '离线壳必须缓存 RikkaHub 样式');
assert.match(serviceWorker, /\/public\/features\/chat\/chat-rikkahub\.js/, '离线壳必须缓存 RikkaHub import helper');
assert.match(cacheVersions, /'\/public\/styles\/rikkahub\.css': APP_CACHE_VERSION/, 'cache 单一来源必须登记 RikkaHub 样式');

console.log('rikkahub-import: ok');
const {D1Database}=await import('./d1-helper.mjs');
const {importRikkaHubConversation}=await import('../functions/rikkahub-import-store.js');
const {listConversations,readConversationState,deleteConversation}=await import('../functions/chat-store.js');
const {createChatPartition,listChatPartitions}=await import('../functions/chat-partitions.js');
const db=new D1Database(), part=await createChatPartition(db,'旧信');
const payload={source_window_id:'fixture-1',title:'旧信',partition_id:part.id,messages:[{id:'u1',role:'user',content:'原文',created_at:'2026-08-01T00:00:00Z'}]};
const imported=await importRikkaHubConversation(db,payload);
assert.equal(imported.status,'imported');
assert.equal((await listChatPartitions(db)).memberships[0].conversation_id,imported.conversation_id);
assert.equal((await importRikkaHubConversation(db,{...payload,messages:[{...payload.messages[0],content:'覆盖'}]})).status,'skipped');
assert.equal((await readConversationState(db,imported.conversation_id)).turns[0].user.variants[0].content,'原文');
const longText='长'.repeat(20000), precise='2026-08-01T00:00:00.123456+08:00';
const longImport=await importRikkaHubConversation(db,{...payload,source_window_id:'long',messages:[{...payload.messages[0],content:longText,created_at:precise}]});
const longSaved=(await readConversationState(db,longImport.conversation_id)).turns[0].user.variants[0];
assert.equal(longSaved.content,longText);assert.equal(longSaved.created_at,precise);
await deleteConversation(db,longImport.conversation_id);
await assert.rejects(importRikkaHubConversation(db,{...payload,source_window_id:'oversize',messages:[{...payload.messages[0],content:'长'.repeat(610000)}]}),e=>e.type==='history_capacity'&&e.status===413);
await assert.rejects(importRikkaHubConversation(db,{...payload,source_window_id:'missing-attachment',messages:[{...payload.messages[0],attachments:[{id:'missing'}]}]}),e=>e.type==='rikkahub_attachment_missing');
assert.equal((await listConversations(db)).length,1);
await deleteConversation(db,imported.conversation_id);
assert.equal((await importRikkaHubConversation(db,payload)).reason,'source_deleted');
assert.equal((await listConversations(db)).length,0);
console.log('rikkahub atomic import: ok');

const {inspectRikkaHubConversation,resolveRikkaHubTimes}=await import('../elementera-mcp/deploy-pages/public/features/chat/chat-rikkahub.js');
assert.deepEqual(inspectRikkaHubConversation(payload),[]);
assert.deepEqual(inspectRikkaHubConversation({...payload,messages:[{...payload.messages[0],content:'x'.repeat(20000)}]}),[]);
const floating={...payload,messages:[{...payload.messages[0],created_at:'2026-08-01T00:00:00.123456'}]};
assert.ok(inspectRikkaHubConversation(floating).some(x=>x.includes('时间')));
const resolved=resolveRikkaHubTimes(floating,'+08:00');
assert.equal(resolved.messages[0].created_at,'2026-08-01T00:00:00.123456+08:00');
assert.deepEqual(inspectRikkaHubConversation(resolved),[]);
assert.equal(resolveRikkaHubTimes(floating,'invalid'),floating);
assert.ok(inspectRikkaHubConversation({...payload,messages:[{...payload.messages[0],created_at:'unknown'}]}).some(x=>x.includes('时间')));

const {listArchiveAttachments,readArchiveAttachment}=await import('../functions/coast-archive-v2-media.js');
const {readArchiveChat}=await import('../functions/coast-archive-v2-records.js');
const {migrateLegacyRikkaAttachments}=await import('../functions/rikkahub-import-store.js');
const withMedia=await importRikkaHubConversation(db,{...payload,source_window_id:'with-media',messages:[{...payload.messages[0],attachments:[{id:'image1'}]}],attachments:[{id:'image1',name:'fixture.png',mime_type:'image/png',byte_length:3,data_base64:'AQID'}]});
const mediaState=(await readConversationState(db,withMedia.conversation_id)).turns[0].user.variants[0];
const ref=mediaState.attachments[0];assert.equal(ref.size,3);assert.equal(ref.storage_key,'chat-attachment:'+ref.id);
assert.ok((await listArchiveAttachments(db)).items.some(a=>a.id===ref.id));
assert.deepEqual([...((await readArchiveAttachment(db,withMedia.conversation_id,ref.id)).chunks[0])],[1,2,3]);
assert.ok(JSON.parse((await readArchiveChat(db,withMedia.conversation_id)).history_json).turns[0].user.variants[0].attachments.some(a=>a.id===ref.id));
const legacy=await importRikkaHubConversation(db,{...payload,source_window_id:'legacy-media'});
await db.prepare('INSERT INTO rikkahub_import_attachments (id,conversation_id,message_id,filename,mime_type,byte_length,created_at) VALUES (?,?,?,?,?,?,?)').bind('old-original',legacy.conversation_id,'u1','legacy.png','image/png',3,123).run();
await db.prepare('INSERT INTO rikkahub_import_attachment_chunks (attachment_id,chunk_index,data_base64) VALUES (?,?,?)').bind('old-original',0,'AQID').run();
await migrateLegacyRikkaAttachments(db,legacy.conversation_id);
assert.equal((await readConversationState(db,legacy.conversation_id)).turns[0].user.variants[0].attachments[0].id,'old-original');
assert.deepEqual([...((await readArchiveAttachment(db,legacy.conversation_id,'old-original')).chunks[0])],[1,2,3]);
await migrateLegacyRikkaAttachments(db,legacy.conversation_id);
