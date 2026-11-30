import { API, requestJson } from '../../core/api.js';
import { sanitizeId } from '../../core/dom.js';
import { activeMessages, createState, flatMessagesToState, normalizeState } from '../chat-state.js';
import { fetchRikkaHubAttachments } from './chat-rikkahub.js';

export function createChatConversations({
  runtime,
  storage,
  dogtalk,
  toast,
  ui,
  roomTypeLabels,
  setComposerReady,
  setStatus,
  setHistory,
  renderConversationList,
  renderMessages,
  closeMenu,
  voice,
  refreshTreasureIndex,
  browseSegmentedHistory,
}) {
  async function fetchConversations() {
    const data = await requestJson(API.conversations);
    try {
      const catalog = await requestJson('/api/chat/projects');
      if (!Array.isArray(catalog.projects) || !Array.isArray(catalog.memberships)) throw new Error('项目服务尚不可用');
      runtime.projectCatalog = catalog;
      runtime.projectError = false;
    } catch { runtime.projectError = true; }
    try {
      const catalog = await requestJson('/api/chat/partitions');
      if (!Array.isArray(catalog.partitions) || !Array.isArray(catalog.memberships)) throw new Error('分区服务尚不可用');
      runtime.partitionCatalog = catalog;
      runtime.partitionError = false;
    } catch {
      runtime.partitionError = true; // Do not make chat history depend on the navigation catalog.
    }
    const seen = new Set();
    runtime.conversations = (Array.isArray(data.conversations) ? data.conversations : [])
      .filter((conversation) => conversation?.id && conversation.source !== 'sticker_library' && !seen.has(conversation.id) && seen.add(conversation.id))
      .map((conversation) => ({
        ...conversation,
        source: conversation.source || 'coast',
        source_window_id: conversation.source_window_id || '',
      }));
  }

  async function migrateLocalConversations() {
    const local = Array.isArray(storage.migrationConversations) ? storage.migrationConversations : [];
    if (!storage.migrationPending || !local.length) return new Map();

    const migrationTargets = runtime.conversations.filter((conversation) => conversation.source !== 'rikkahub');
    const serverStates = new Map();
    for (const conversation of migrationTargets) {
      const data = await requestJson(`${API.history}?conversation_id=${encodeURIComponent(conversation.id)}`);
      serverStates.set(conversation.id, normalizeState(data.history || {}));
    }

    const mappedIds = new Map();
    const claimedServerIds = new Set();
    const signature = (state) => JSON.stringify(activeMessages(state).map(({ role, content }) => ({ role, content })));
    for (const item of local) {
      const localState = item.state?.turns
        ? normalizeState(item.state)
        : flatMessagesToState(item.messages || []);
      let conversation = migrationTargets.find((entry) => entry.id === item.id);
      if (!conversation) {
        const sameTitle = migrationTargets.filter((entry) => entry.title === item.title && !claimedServerIds.has(entry.id));
        conversation = sameTitle.find((entry) => signature(serverStates.get(entry.id)) === signature(localState))
          || sameTitle.find((entry) => !(serverStates.get(entry.id)?.turns.length))
          || await createConversation(item.title || '新聊天');
        if (!serverStates.has(conversation.id)) {
          const loaded=await requestJson(`${API.history}?conversation_id=${encodeURIComponent(conversation.id)}`);
          serverStates.set(conversation.id,normalizeState(loaded.history||{}));
        }
      }
      claimedServerIds.add(conversation.id);
      mappedIds.set(item.id, conversation.id);

      const serverState = serverStates.get(conversation.id) || createState();
      if (localState.turns.length && !serverState.turns.length) {
        await requestJson(`${API.history}?conversation_id=${encodeURIComponent(conversation.id)}`, {
          method: 'PUT',
          body: JSON.stringify(localState),
          ...(serverState.history_revision?{headers:{'X-Coast-Base-Revision':serverState.history_revision}}:{}),
        });
        serverStates.set(conversation.id, localState);
      }
    }
    return mappedIds;
  }

  async function createConversation(title = '新聊天', roomType = 'main') {
    const type = roomTypeLabels[roomType] ? roomType : 'main';
    const data = await requestJson(API.conversations, { method: 'POST', body: JSON.stringify({ title, room_type: type }) });
    const conversation = {
      ...data.conversation,
      source: data.conversation?.source || 'coast',
      source_window_id: data.conversation?.source_window_id || '',
    };
    runtime.conversations = [conversation, ...runtime.conversations.filter((item) => item.id !== conversation.id)];
    runtime.histories.set(conversation.id, createState());
    runtime.rikkahubAttachments.delete(conversation.id);
    return conversation;
  }

  async function loadConversation(value) {
    const conversationId = sanitizeId(value, 'conversation');
    const loadRevision = runtime.loadRevision = (runtime.loadRevision || 0) + 1;
    runtime.searchPreview?.clear(); // Reopening a room returns to the persisted branch.
    if (runtime.deletedIds.has(conversationId)) return false;
    const conversation = runtime.conversations.find((item) => item.id === conversationId) || null;
    setComposerReady(false, '正在载入聊天记录…');
    runtime.currentId = conversationId;
    if (ui.input && runtime.composerDrafts) ui.input.value = runtime.composerDrafts.read(conversationId);
    storage.setCurrentConversation(conversationId);
    renderConversationList();
    setStatus('正在载入聊天记录…', 'loading');
    let cached=runtime.histories.get(conversationId)||createState();
    if(!runtime.saveChains.has(conversationId)&&runtime.generation?.conversationId!==conversationId&&runtime.pendingComposerSend!==conversationId&&runtime.finalizingConversationId!==conversationId&&!runtime.historyConflicts?.has(conversationId)){
      try{
        const pending=runtime.historyRecovery?.list(conversationId)||[];
        if(pending.length){
          runtime.historyConflicts?.set(conversationId,{durable:true});
          cached=normalizeState(pending[0].entry.history);
          runtime.histories.set(conversationId,cached);
        }
      }catch{
        runtime.historyConflicts?.set(conversationId,{durable:false,unreadable:true});
      }
    }
    const hasTask = () => runtime.generation?.conversationId === conversationId || runtime.pendingComposerSend === conversationId || runtime.finalizingConversationId === conversationId || runtime.saveChains.has(conversationId) || runtime.historyConflicts?.has(conversationId);
    const cachedOnly = hasTask();
    runtime.desk?.onConversationChanged(cached, conversationId);
    if (conversation?.source !== 'rikkahub') runtime.rikkahubAttachments.delete(conversationId);
    if (!runtime.histories.has(conversationId)) runtime.histories.set(conversationId, cached);
    renderMessages(conversationId);
    try {
      const [data, attachments] = await Promise.all([
        cachedOnly ? Promise.resolve({ history: cached }) : requestJson(`${API.history}?conversation_id=${encodeURIComponent(conversationId)}`),
        conversation?.source === 'rikkahub'
          ? fetchRikkaHubAttachments(conversationId)
          : Promise.resolve(new Map()),
      ]);
      if (runtime.loadRevision !== loadRevision || runtime.currentId !== conversationId) return false;
      if(!cachedOnly&&!hasTask()){
        runtime.segmentedWindows?.delete(conversationId);
        setHistory(conversationId,data.history||{});
      }
      if(runtime.segmentedWindows?.has(conversationId)){
        setComposerReady(false,'分段历史须通过历史浏览读取。');
        setStatus('分段历史窗口，普通生成尚未开放。','error');
        return false;
      }
      runtime.rikkahubAttachments.set(conversationId, attachments);
      setStatus('');
      renderMessages(conversationId);
      setComposerReady(true);
      void refreshTreasureIndex?.(conversationId).catch(() => {
        // Optional heart index does not block history or model input.
      });
      void voice?.load(conversationId);
      runtime.memory?.onConversationChanged(conversationId)?.catch((error) => console.warn('[memory:conversation]', error));
      runtime.desk?.onConversationChanged(runtime.histories.get(conversationId) || {}, conversationId);
      dogtalk?.mountComposer(ui.dogtalk, {
        room_scope: 'conversation',
        conversation_id: conversationId,
      });
      return true;
    } catch (error) {
      if (runtime.loadRevision !== loadRevision || runtime.currentId !== conversationId) return false;
      if(error?.type==='history_authority_unavailable'){
        runtime.segmentedWindows?.add(conversationId);
        if(!hasTask())runtime.histories.delete(conversationId);
        renderMessages(conversationId);
        setComposerReady(false,'分段历史 · 请使用历史浏览');
        setStatus('此窗口采用分段历史。普通聊天暂不可写；已保存记录可通过历史浏览查看。','error');
        if(browseSegmentedHistory)await browseSegmentedHistory(conversationId,conversation?.title);
        return false;
      }
      setComposerReady(false, '聊天记录载入失败');
      setStatus(`聊天记录载入失败：${error.message}`, 'error');
      return false;
    }
  }

  function saveHistory(conversationId, value, {deleteRevision=null}={}) {
    if (runtime.deletedIds.has(conversationId)) return Promise.resolve();
    if(runtime.segmentedWindows?.has(conversationId))return Promise.reject(Object.assign(new Error('分段窗口不可提交完整历史。'),{type:'history_authority_unavailable',status:409}));
    if(value?.read_only===true||value?.complete===false)return Promise.reject(Object.assign(new Error('只读分页历史不能保存为完整记录。'),{type:'history_partial',status:409}));
    const snapshot = normalizeState(value);
    runtime.histories.set(conversationId, snapshot);
    const initialRevision=snapshot.history_revision||null;
    const previous=runtime.saveChains.get(conversationId);
    let ticket=null, journalError=null;
    if(initialRevision&&runtime.historyRecovery){try{ticket=runtime.historyRecovery.stage(conversationId,snapshot);}catch(error){journalError=error;}}
    const conflictError=()=>Object.assign(new Error('历史版本冲突；本地未保存记录仍在当前页面，请先复制保留。'),{type:'history_changed',status:409});
    const next=(previous?(initialRevision?previous:previous.catch(()=>undefined)):Promise.resolve()).then(async prior=>{
      if(runtime.deletedIds.has(conversationId))return;
      if(runtime.segmentedWindows?.has(conversationId))throw Object.assign(new Error('分段窗口不可提交完整历史。'),{type:'history_authority_unavailable',status:409});
      if(journalError)throw Object.assign(new Error('这台设备无法暂存聊天，本次没有提交保存，请先下载聊天备份。'),{type:'history_recovery_unavailable',status:507});
      if(runtime.historyConflicts?.has(conversationId))throw conflictError();
      if(initialRevision&&prior?.revision&&initialRevision!==prior.revision&&initialRevision!==prior.lineage)throw conflictError();
      const baseRevision=initialRevision?(prior?.revision||initialRevision):null;
      const body={...snapshot};delete body.history_revision;
      const headers={...(deleteRevision?{'X-Coast-Delete-Revision':deleteRevision}:{}),...(baseRevision?{'X-Coast-Base-Revision':baseRevision}:{})};
      const saved=await requestJson(`${API.history}?conversation_id=${encodeURIComponent(conversationId)}`,{
        method:'PUT',body:JSON.stringify(body),headers,
      });
      const revision=saved.history_revision||saved.history?.history_revision;
      if(baseRevision&&!revision)throw Object.assign(new Error('保存结果缺少版本回执，未确认完成。'),{type:'history_changed',status:409});
      const current=runtime.histories.get(conversationId);
      if(saved.history&&current===snapshot)setHistory(conversationId,saved.history);
      else if(revision&&current?.history_revision===baseRevision)current.history_revision=revision;
      if(ticket&&revision){try{runtime.historyRecovery.confirm(conversationId,ticket);}catch{runtime.historyConflicts?.set(conversationId,{durable:true});if(runtime.currentId===conversationId)setComposerReady(false,'暂存记录尚未清理，请检查聊天备份。');}}
      if(runtime.currentId===conversationId)setStatus('');
      return {revision,lineage:prior?.lineage||initialRevision};
    }).catch(async error=>{
      if(initialRevision){
        runtime.historyConflicts?.set(conversationId,{durable:!!ticket});
        if(runtime.currentId===conversationId&&!runtime.deletedIds.has(conversationId)){
          setComposerReady(false,'存在尚未保存的冲突记录，请先复制保留。');
          setStatus(ticket?'聊天可能没有保存成功，已在这台设备上暂存，请先下载聊天备份。':'聊天可能没有保存成功，暂存也未能确认。请先下载聊天备份，不要关闭或刷新页面。','error');
        }
      }else if(runtime.currentId===conversationId&&!runtime.deletedIds.has(conversationId)){
        if(!initialRevision&&['image_pending','image_history_changed','history_changed','wake_history_changed'].includes(error.type))try{const fresh=await requestJson(`${API.history}?conversation_id=${encodeURIComponent(conversationId)}`);setHistory(conversationId,fresh.history);renderMessages(conversationId);}catch{}
        setStatus(`聊天记录写入失败：${error.message}`,'error');
      }
      throw error;
    });
    runtime.saveChains.set(conversationId,next);
    next.finally(()=>{if(runtime.saveChains.get(conversationId)===next)runtime.saveChains.delete(conversationId);}).catch(()=>undefined);
    return next;
  }

  async function openRoomType(roomType = 'main') {
    const type = roomTypeLabels[roomType] ? roomType : 'main';
    let conversation = runtime.conversations.find((item) => item.source !== 'rikkahub' && item.room_type === type);
    if (!conversation) conversation = await createConversation(roomTypeLabels[type], type);
    return loadConversation(conversation.id);
  }

  async function newConversation() {
    try {
      const current = runtime.conversations.find((item) => item.id === runtime.currentId);
      const roomType = current?.room_type || 'main';
      const conversation = await createConversation('新聊天', roomType);
      await loadConversation(conversation.id);
    } catch (error) {
      toast(`新建窗口失败：${error.message}`);
    }
  }

  async function renameConversation(conversationId) {
    const current = runtime.conversations.find((item) => item.id === conversationId);
    const title = prompt('给这个窗口改名', current?.title || '新聊天');
    if (title == null || !title.trim()) return;
    const data = await requestJson(`${API.conversations}/${encodeURIComponent(conversationId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: title.trim() }),
    });
    runtime.conversations = runtime.conversations.map((item) => item.id === conversationId
      ? {
        ...data.conversation,
        source: data.conversation?.source || current?.source || 'coast',
        source_window_id: data.conversation?.source_window_id || current?.source_window_id || '',
      }
      : item);
    renderConversationList();
  }

  async function deleteConversation(conversationId) {
    if(runtime.segmentedWindows?.has(conversationId)){toast('分段窗口暂不可删除，请先完成历史接管。');return;}
    if(runtime.historyConflicts?.has(conversationId)||(runtime.historyRecovery?.list(conversationId)||[]).length){toast('这个窗口还有可能未保存的聊天，请先下载备份并处理恢复提示。');return;}
    if (runtime.generation?.conversationId === conversationId || runtime.pendingComposerSend === conversationId || runtime.finalizingConversationId === conversationId) {
      toast('这个窗口仍有未结束的生成任务，请先停止或等待完成。'); return;
    }
    runtime.deletedIds.add(conversationId);
    closeMenu();
    const deleted = runtime.conversations.find((item) => item.id === conversationId) || null;
    try {
      await requestJson(`${API.conversations}/${encodeURIComponent(conversationId)}`, { method: 'DELETE' });
    } catch (error) {
      runtime.deletedIds.delete(conversationId);
      throw error;
    }
    runtime.conversations = runtime.conversations.filter((item) => item.id !== conversationId);
    runtime.composerDrafts?.remove(conversationId);
    runtime.histories.delete(conversationId);
    runtime.historyConflicts?.delete(conversationId);
    runtime.searchPreview?.delete(conversationId);
    runtime.treasureIndicators?.delete(conversationId);
    runtime.rikkahubAttachments.delete(conversationId);
    runtime.recallHistory.delete(conversationId);
    if (runtime.currentId === conversationId) {
      let next = runtime.conversations.find((item) => item.source !== 'rikkahub' && item.room_type === deleted?.room_type)
        || runtime.conversations.find((item) => item.source !== 'rikkahub')
        || runtime.conversations[0]
        || null;
      if (!next) next = await createConversation('新聊天', deleted?.room_type || 'main');
      await loadConversation(next.id);
    } else renderConversationList();
  }

  return Object.freeze({
    fetchConversations,
    migrateLocalConversations,
    createConversation,
    loadConversation,
    saveHistory,
    openRoomType,
    newConversation,
    renameConversation,
    deleteConversation,
  });
}
