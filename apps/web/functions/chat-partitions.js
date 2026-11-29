import { ChatStoreError, ensureChatSchema, getConversation } from './chat-store.js';
import { json, methodNotAllowed, readJson, sameOrigin } from './http.js';

const OWNER = 'owner';
const ROOT = '/api/chat/partitions';
const LEGACY_ID = 'legacy-rikkahub';
const MIGRATION = 'chat-partitions-v1';
const ready = new WeakMap();
const stmt = (db, sql, ...args) => db.prepare(sql).bind(...args);
function fail(type, message, status = 400) { throw new ChatStoreError(type, message, status); }
function id(value) {
  if (typeof value !== 'string' || !/^[\w:.-]{1,160}$/.test(value)) fail('invalid_partition_id', '分区或窗口 ID 无效。');
  return value;
}
function name(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\r\n\t]/.test(value)) {
    fail('invalid_partition_name', '分区名称须为 1–80 个字符，不含换行或制表符。');
  }
  return value.trim();
}
async function init(db) {
  await ensureChatSchema(db);
  await stmt(db, `CREATE TABLE IF NOT EXISTS chat_partitions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL
  )`).run();
  await stmt(db, `CREATE TABLE IF NOT EXISTS chat_partition_memberships (
    conversation_id TEXT PRIMARY KEY, partition_id TEXT NOT NULL
  )`).run();
  await stmt(db, 'CREATE INDEX IF NOT EXISTS idx_chat_partition_members ON chat_partition_memberships(partition_id)').run();
  // Migration is transactional and one-shot. Moving a window to main or deleting
  // the legacy partition must never cause the old source-based grouping to return.
  await db.batch([
    stmt(db, `INSERT OR IGNORE INTO chat_partitions (id,user_id,name,created_at)
      SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE id=?)
      AND EXISTS (SELECT 1 FROM conversations WHERE user_id=? AND room_type='main' AND conversation_kind='chat' AND source='rikkahub' AND deleted_at IS NULL)`,
      LEGACY_ID, OWNER, 'RikkaHub', Date.now(), MIGRATION, OWNER),
    stmt(db, `INSERT OR IGNORE INTO chat_partition_memberships (conversation_id,partition_id)
      SELECT id,? FROM conversations WHERE user_id=? AND room_type='main' AND conversation_kind='chat' AND source='rikkahub' AND deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM schema_migrations WHERE id=?)
      AND EXISTS (SELECT 1 FROM chat_partitions WHERE id=? AND user_id=?)`, LEGACY_ID, OWNER, MIGRATION, LEGACY_ID, OWNER),
    stmt(db, 'INSERT OR IGNORE INTO schema_migrations (id,applied_at) VALUES (?,?)', MIGRATION, Date.now()),
  ]);
}
export async function ensureChatPartitions(db) {
  if (!ready.has(db)) ready.set(db, init(db));
  try { await ready.get(db); } catch (error) { ready.delete(db); throw error; }
}
export async function listChatPartitions(db) {
  await ensureChatPartitions(db);
  // Both result sets are read together; no title/source lookup is involved.
  const partitions = (await stmt(db, 'SELECT id,name,created_at FROM chat_partitions WHERE user_id=? ORDER BY created_at,id', OWNER).all()).results || [];
  const memberships = (await stmt(db, `SELECT m.conversation_id,m.partition_id FROM chat_partition_memberships m
    JOIN chat_partitions p ON p.id=m.partition_id JOIN conversations c ON c.id=m.conversation_id
    WHERE p.user_id=? AND c.user_id=? AND c.deleted_at IS NULL AND c.room_type='main' AND c.conversation_kind='chat'`, OWNER, OWNER).all()).results || [];
  return { partitions, memberships };
}
export async function createChatPartition(db, value) {
  await ensureChatPartitions(db);
  const partition = { id: crypto.randomUUID(), name: name(value), created_at: Date.now() };
  await stmt(db, 'INSERT INTO chat_partitions (id,user_id,name,created_at) VALUES (?,?,?,?)', partition.id, OWNER, partition.name, partition.created_at).run();
  return partition;
}
export async function renameChatPartition(db, partitionId, value) {
  await ensureChatPartitions(db);
  const key = id(partitionId), label = name(value);
  const result = await stmt(db, 'UPDATE chat_partitions SET name=? WHERE id=? AND user_id=?', label, key, OWNER).run();
  if (!result.meta?.changes) fail('partition_not_found', '分区不存在。', 404);
  return { id: key, name: label };
}
export async function deleteChatPartition(db, partitionId) {
  await ensureChatPartitions(db);
  const key = id(partitionId);
  const results = await db.batch([
    stmt(db, `DELETE FROM chat_partition_memberships WHERE partition_id=? AND EXISTS (SELECT 1 FROM chat_partitions WHERE id=? AND user_id=?)`, key, key, OWNER),
    stmt(db, 'DELETE FROM chat_partitions WHERE id=? AND user_id=?', key, OWNER),
  ]);
  if (!results[1].meta?.changes) fail('partition_not_found', '分区不存在。', 404);
  return { id: key, moved_to_main: Number(results[0].meta?.changes || 0) };
}
export async function moveChatPartition(db, conversationId, partitionId) {
  await ensureChatPartitions(db);
  const key = id(conversationId);
  const conversation = await getConversation(db, key);
  if (conversation.room_type !== 'main') fail('partition_room_type', '副聊天室不属于普通聊天分区。');
  if (partitionId === null) {
    await stmt(db, 'DELETE FROM chat_partition_memberships WHERE conversation_id=?', key).run();
    return { conversation_id: key, partition_id: null };
  }
  const target = id(partitionId);
  const {ensureChatProjects}=await import('./chat-projects.js');
  await ensureChatProjects(db);
  if(await stmt(db,'SELECT 1 AS found FROM chat_project_memberships WHERE conversation_id=?',key).first())fail('partition_project_member','请先将窗口移出项目。',409);
  const result = await stmt(db, `INSERT INTO chat_partition_memberships (conversation_id,partition_id)
    SELECT c.id,p.id FROM conversations c JOIN chat_partitions p ON p.id=?
    WHERE c.id=? AND c.user_id=? AND p.user_id=? AND c.deleted_at IS NULL AND c.room_type='main' AND c.conversation_kind='chat' AND NOT EXISTS (SELECT 1 FROM chat_project_memberships WHERE conversation_id=c.id)
    ON CONFLICT(conversation_id) DO UPDATE SET partition_id=excluded.partition_id`, target, key, OWNER, OWNER).run();
  if (!result.meta?.changes) fail('partition_move_conflict', '窗口或目标分区已不存在，请刷新后重试。', 409);
  return { conversation_id: key, partition_id: target };
}
export function isChatPartitionPath(path) { return path === ROOT || path.startsWith(ROOT + '/'); }
async function payload(request) {
  let value;
  try { value = await readJson(request, 16 * 1024); } catch { fail('invalid_partition_request', '分区请求不是有效 JSON 或超过 16 KiB。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_partition_request', '分区请求须为对象。');
  return value;
}
export async function routeChatPartitions(request, db, path) {
  const suffix = path.slice(ROOT.length);
  if (request.method !== 'GET' && !sameOrigin(request)) fail('forbidden', 'Forbidden.', 403);
  if (!suffix) {
    if (request.method === 'GET') return json({ ok: true, ...await listChatPartitions(db) });
    if (request.method === 'POST') return json({ ok: true, partition: await createChatPartition(db, (await payload(request)).name) }, 201);
    return methodNotAllowed('GET, POST');
  }
  if (suffix === '/membership') {
    if (request.method !== 'PUT') return methodNotAllowed('PUT');
    const value = await payload(request);
    return json({ ok: true, membership: await moveChatPartition(db, value.conversation_id, value.partition_id) });
  }
  const key = id(decodeURIComponent(suffix.slice(1)));
  if (request.method === 'PATCH') return json({ ok: true, partition: await renameChatPartition(db, key, (await payload(request)).name) });
  if (request.method === 'DELETE') return json({ ok: true, ...await deleteChatPartition(db, key) });
  return methodNotAllowed('PATCH, DELETE');
}
