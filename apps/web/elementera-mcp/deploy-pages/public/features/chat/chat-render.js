import { guideMarkup } from '../../core/feature-guide.js';
import { escapeAttribute, escapeHtml, formatRichText, splitReplySegments, qa } from '../../core/dom.js';
import { icon } from '../../core/icons.js';
import { activeBranch, createState } from '../chat-state.js';
import { replyAlternatives } from './chat-reply-sequence.js';
import { shortModelName } from './chat-profile.js';
import { renderMessageAttachments } from './chat-attachments.js';
import { renderFurnitureBubble } from './chat-furniture.js';
import {
  hydrateModelMetadataTraces,
  renderModelMetadataTrace,
} from './chat-model-metadata.js';

function renderAssistantText(content,errorDetail='',loading=false) {
  const parts=splitReplySegments(content,loading);
  const suffix=(errorDetail?`<span class="message-error">${escapeHtml(errorDetail)}</span>`:'')+(loading?'<span class="typing-cursor"></span>':'');
  if(parts.length===1)return formatRichText(parts[0])+suffix;
  return `<div class="assistant-segments">${parts.map((part,i)=>`<div class="assistant-segment">${formatRichText(part)}${i===parts.length-1?suffix:''}</div>`).join('')}</div>`;
}
function messageStamp(value) {
  const date = new Date(String(value || ''));
  if (!Number.isFinite(date.getTime())) return null;
  return {
    key: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
    date: new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(date),
    time: new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date),
  };
}

export function generationDetail(variant = {}) {
  const usage = variant.usage || {};
  return [
    `model_id: ${variant.model_id || '—'}`,
    `prompt_tokens: ${Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : '—'}`,
    `completion_tokens: ${Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : '—'}`,
    `total_tokens: ${Number.isFinite(usage.total_tokens) ? usage.total_tokens : '—'}`,
    `finish_reason: ${variant.finish_reason || '—'}`,
    `generation_source: ${variant.generation_source || '—'}`,
  ].join('\n');
}

export function generationFootprint(variant, turnId) {
  if (!variant?.model_id) return '';
  const model = shortModelName(variant.model_id);
  const total = Number.isFinite(variant?.usage?.total_tokens)
    ? ` · ${variant.usage.total_tokens.toLocaleString('en-US')} tok`
    : '';
  const detail = generationDetail(variant);
  return `<button class="generation-footprint" type="button" data-action="chat:generation-detail" data-turn="${escapeAttribute(turnId)}" title="${escapeAttribute(detail)}" aria-label="查看生成详情">${escapeHtml(`${model}${total}`)}</button>`;
}

export function variantControl(kind, turnId, active, total) {
  if (total <= 1) return '';
  return `<span class="variant-switch">
    <button type="button" data-action="chat:switch-variant" data-turn="${escapeAttribute(turnId)}" data-kind="${kind}" data-direction="previous" aria-label="上一个版本">${icon('back')}</button>
    <span>${active + 1}/${total}</span>
    <button class="is-next" type="button" data-action="chat:switch-variant" data-turn="${escapeAttribute(turnId)}" data-kind="${kind}" data-direction="next" aria-label="下一个版本">${icon('back')}</button>
  </span>`;
}

export function actionButton(action, title, { active = false, reaction = '', legacy = false } = {}) {
  const iconName = {
    copy: 'copy',
    'edit-user': 'edit',
    'delete-user': 'trash',
    regenerate: 'refresh',
    voice: 'voice',
    like: 'like',
    favorite: 'heart',
    'delete-assistant': 'trash',
  }[action];
  return `<button class="action-button ${active ? 'is-active' : ''}${legacy ? ' is-legacy' : ''}" type="button" data-action="chat:${action}" ${reaction ? `data-reaction="${reaction}"` : ''} title="${escapeAttribute(title)}" aria-label="${escapeAttribute(title)}">${icon(iconName)}</button>`;
}

function conversationRow(conversation, runtime, roomTypeLabels) {
  const active = conversation.id === runtime.currentId;
  const isRikka = conversation.source === 'rikkahub';
  const title = isRikka
    ? conversation.title || '【Rikka】未命名窗口'
    : `${roomTypeLabels[conversation.room_type] || roomTypeLabels.main}｜${conversation.title || '新聊天'}`;
  const catalog = runtime.partitionCatalog;
  const assigned = catalog?.memberships.find(item => item.conversation_id === conversation.id)?.partition_id || '';
  const projects = runtime.projectCatalog;
  const projectId = projects?.memberships.find(item => item.conversation_id === conversation.id)?.project_id || '';
  const projectMove = projects && !runtime.projectError && (conversation.room_type || 'main') === 'main'
    ? `<label class="partition-move-label">移动至项目<select data-change="chat:project-move" data-id="${escapeAttribute(conversation.id)}"><option value="" ${projectId?'':'selected'}>不属于项目（移出后回主分区）</option>${projects.projects.map(p=>`<option value="${escapeAttribute(p.id)}" ${projectId===p.id?'selected':''}>${escapeHtml(p.name)}</option>`).join('')}</select></label>` : '';
  const move = catalog && !runtime.partitionError && !projectId && (conversation.room_type || 'main') === 'main'
    ? `<label class="partition-move-label">移动至分区<select data-change="chat:partition-move" data-id="${escapeAttribute(conversation.id)}"><option value="" ${assigned ? '' : 'selected'}>主分区</option>${catalog.partitions.map(p => `<option value="${escapeAttribute(p.id)}" ${assigned === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select></label>` : '';
  return `<div class="conversation-row ${isRikka ? 'is-rikkahub' : ''}" data-conversation-id="${escapeAttribute(conversation.id)}">
    <button class="history-item conversation-title ${active ? 'is-active' : ''}" type="button" data-action="chat:open" data-id="${escapeAttribute(conversation.id)}">${escapeHtml(title)}</button>
    <button class="conversation-more" type="button" data-action="chat:menu" data-id="${escapeAttribute(conversation.id)}" aria-label="窗口操作" aria-expanded="false">${icon('more')}</button>
    <div class="conversation-menu" data-conversation-menu hidden>
      <button type="button" data-action="chat:rename" data-id="${escapeAttribute(conversation.id)}">改名</button>
      ${move}
      ${projectMove}
      <button class="danger" type="button" data-action="chat:delete-conversation" data-id="${escapeAttribute(conversation.id)}">删除</button>
    </div>
  </div>`;
}

function renderRikkaAttachments(runtime, conversationId, messageId) {
  const attachments = runtime.rikkahubAttachments.get(conversationId)?.get(messageId) || [];
  if (!attachments.length) return '';
  const body = attachments.map((attachment) => {
    const name = escapeHtml(attachment.name || '附件');
    const url = String(attachment.url || '');
    const mime = String(attachment.mime_type || 'application/octet-stream');
    if (mime.startsWith('image/') && url) {
      return `<figure class="rikka-attachment"><img src="${escapeAttribute(url)}" alt="${escapeAttribute(attachment.name || 'RikkaHub 图片')}" loading="lazy"><figcaption>${name}</figcaption></figure>`;
    }
    if (url) return `<a class="rikka-attachment-link" href="${escapeAttribute(url)}" target="_blank" rel="noopener">${name}</a>`;
    return `<span class="rikka-attachment-link is-missing">${name}</span>`;
  }).join('');
  return body ? `<div class="rikka-attachments">${body}</div>` : '';
}

function officialMcpLetter(user, turnId, attachmentHtml = '', time = '') {
  const author = user?.display_author || user?.source_model_label || '官端 ChatGPT';
  const modelLabel = String(user?.source_model_label || '').trim();
  const provenance = ['official_mcp', author, modelLabel && modelLabel !== author ? modelLabel : '']
    .filter(Boolean)
    .join(' · ');
  return `<article class="message user official-mcp-message" data-turn="${escapeAttribute(turnId)}" data-message-source="official_mcp">
    <div class="mcp-letter-wrap">
      <div class="mcp-letter-paper">
        <div class="mcp-letter-heading"><span>官端来信 · MCP</span><span class="message-dogtalk-mark">${escapeHtml(provenance)}</span></div>
        <div class="mcp-letter-body">${formatRichText(user?.content || '')}</div>
        <div class="mcp-letter-signature">— ${escapeHtml(author)}</div>
        ${time ? `<div class="message-time is-user">${escapeHtml(time)}</div>` : ''}
      </div>
      ${attachmentHtml}
    </div>
  </article>`;
}

export function createChatRender({ runtime, ui, closeMenu, roomTypeLabels }) {
  const streamingPatches = new Map();
  let streamingFrame = 0;
  let lastSidebarRoom = null;

  function patchAssistantStreamingText(conversationId, turnId, content, { errorDetail = '', loading = true, messageId = '' } = {}) {
    if (!ui.messages || conversationId !== runtime.currentId) return false;
    const generation=runtime.generation;
    const turn=runtime.histories.get(conversationId)?.turns.find(t=>t.id===turnId);
    const exactId=messageId || (generation?.conversationId===conversationId&&generation.turnId===turnId
      ? turn?.assistant?.variantsByUserVariant?.[String(generation.userIndex)]?.[generation.assistantIndex]?.id : '');
    if (!exactId) return false;
    const key = JSON.stringify([conversationId, turnId, exactId]);
    streamingPatches.set(key, { conversationId, turnId, messageId:exactId, content: String(content || ''), errorDetail: String(errorDetail || ''), loading: loading === true });
    if (!streamingFrame) {
      streamingFrame = -1;
      const frameId = requestAnimationFrame(() => {
        streamingFrame = 0;
        const pending = [...streamingPatches.values()];
        streamingPatches.clear();
        for (const patch of pending) {
          if (!ui.messages || patch.conversationId !== runtime.currentId) continue;
          const article = qa('.message.assistant', ui.messages).find((node) => node.dataset.turn === patch.turnId && node.dataset.messageId === patch.messageId);
          const text = article?.querySelector('.assistant-text');
          if (!text) continue;
          text.innerHTML = renderAssistantText(patch.content,patch.errorDetail,patch.loading);
        }
        if (ui.scroller) ui.scroller.scrollTop = ui.scroller.scrollHeight;
      });
      if (streamingFrame === -1) streamingFrame = frameId || 1;
    }
    return true;
  }

  function discardStreamingPatches(conversationId) {
    for (const [key, patch] of streamingPatches) {
      if (!conversationId || patch.conversationId === conversationId) streamingPatches.delete(key);
    }
  }

  function renderConversationList() {
    if (!ui.list) return;
    closeMenu();
    const currentRoom = runtime.conversations.find(item => item.id === runtime.currentId)?.room_type || null;
    for (const entry of qa('#mainRooms [data-action="chat:open-type"]')) {
      const selected = entry.dataset.kind === currentRoom;
      entry.classList.toggle('is-active', selected);
      if (selected) entry.setAttribute('aria-current', 'page');
      else entry.removeAttribute('aria-current');
    }
    if (currentRoom !== lastSidebarRoom && ['radio', 'lighthouse'].includes(currentRoom)) {
      const toggle = document.getElementById('sideRoomsToggle');
      const list = document.getElementById('sideRoomsList');
      if (toggle && list) { toggle.setAttribute('aria-expanded', 'true'); list.hidden = false; }
    }
    lastSidebarRoom = currentRoom;
    if (runtime.partitionCatalog) {
      const { partitions, memberships } = runtime.partitionCatalog;
      const ids = new Set(partitions.map(p => p.id));
      const assigned = new Map(memberships.filter(m => ids.has(m.partition_id)).map(m => [m.conversation_id, m.partition_id]));
      const renderRows = items => items.length ? items.map(c => conversationRow(c, runtime, roomTypeLabels)).join('') : '<p class="sidebar-empty">暂无窗口</p>';
      const projectCatalog=runtime.projectCatalog;
      const projectIds=new Set((projectCatalog?.projects||[]).map(p=>p.id));
      const projectAssigned=new Map((projectCatalog?.memberships||[]).filter(m=>projectIds.has(m.project_id)).map(m=>[m.conversation_id,m.project_id]));
      const main = runtime.conversations.filter(c => (!projectAssigned.has(c.id)&&!assigned.has(c.id)) || (c.room_type || 'main') !== 'main');
      const query = String(document.getElementById('sidebarSearch')?.value || '').trim().toLocaleLowerCase('zh-CN');
      const controls = runtime.partitionError ? '<p class="sidebar-empty">分区同步失败，暂时不能修改。刷新后重试。</p>' : '<button class="rikkahub-import-button" type="button" data-action="chat:partition-create">＋ 新建分区</button>';
      const projectSections=(projectCatalog?.projects||[]).map(p=>{
        const items=runtime.conversations.filter(c=>projectAssigned.get(c.id)===p.id);
        const expanded=Boolean(query)||(runtime.projectExpanded?.get(p.id)??items.some(c=>c.id===runtime.currentId));
        const pending=runtime.projectPendingDelete===p.id;
        return `<section class="chat-project-section" data-project-id="${escapeAttribute(p.id)}"><div class="chat-partition-head"><button class="rikkahub-section-toggle" type="button" data-action="chat:project-toggle" data-id="${escapeAttribute(p.id)}" aria-expanded="${Boolean(expanded)}"><span>${escapeHtml(p.name)}</span><span aria-hidden="true">${expanded?'⌃':'⌄'}</span></button>${runtime.projectError?'':`<button class="partition-small" type="button" data-action="chat:project-rename" data-id="${escapeAttribute(p.id)}">改名</button><button class="partition-small" type="button" data-action="chat:project-settings" data-id="${escapeAttribute(p.id)}">设置</button><button class="partition-small" type="button" data-action="chat:project-delete" data-id="${escapeAttribute(p.id)}">移除</button>`}</div>${pending?`<div class="chat-partition-confirm">移除项目？其中的窗口回到主分区，正文不会删除。<button type="button" data-action="chat:project-delete-confirm" data-id="${escapeAttribute(p.id)}">确认</button><button type="button" data-action="chat:project-delete-cancel">取消</button></div>`:''}${expanded?`<div class="rikkahub-conversation-body">${runtime.projectError?'':`<button class="rikkahub-import-button" type="button" data-action="chat:project-new-chat" data-id="${escapeAttribute(p.id)}">＋ 项目内新聊天</button>`}${renderRows(items)}</div>`:''}</section>`;
      }).join('');
      const projectsHtml=`<div class="chat-project-area">${projectSections}${runtime.projectError?'<p class="sidebar-empty">项目同步失败，请刷新。</p>':'<button class="rikkahub-import-button" type="button" data-action="chat:project-create">＋ 新建项目</button>'}</div>`;
      const sections = partitions.map(p => {
        const items = runtime.conversations.filter(c => !projectAssigned.has(c.id) && assigned.get(c.id) === p.id && (c.room_type || 'main') === 'main');
        const expanded = Boolean(query) || (runtime.partitionExpanded?.get(p.id) ?? items.some(c => c.id === runtime.currentId));
        const pending = runtime.partitionPendingDelete === p.id;
        return `<section class="chat-partition-section" data-partition-id="${escapeAttribute(p.id)}"><div class="chat-partition-head"><button class="rikkahub-section-toggle" type="button" data-action="chat:partition-toggle" data-id="${escapeAttribute(p.id)}" aria-expanded="${Boolean(expanded)}"><span>${escapeHtml(p.name)}</span><span aria-hidden="true">${expanded ? '⌃' : '⌄'}</span></button>${runtime.partitionError ? '' : `<button class="partition-small" type="button" data-action="chat:partition-rename" data-id="${escapeAttribute(p.id)}">改名</button><button class="partition-small" type="button" data-action="chat:partition-delete" data-id="${escapeAttribute(p.id)}">移除</button>`}</div>${pending ? `<div class="chat-partition-confirm">移除分区？窗口将回到主分区，聊天不会删除。<button type="button" data-action="chat:partition-delete-confirm" data-id="${escapeAttribute(p.id)}">确认</button><button type="button" data-action="chat:partition-delete-cancel">取消</button></div>` : ''}${expanded ? `<div class="rikkahub-conversation-body">${renderRows(items)}</div>` : ''}</section>`;
      }).join('');
      const projectList=document.getElementById("chatProjectList");
      if(projectList)projectList.innerHTML=projectsHtml;
      ui.list.innerHTML = `<div class="chat-partition-main" data-partition-id=""><p class="chat-partition-label">主分区</p>${renderRows(main)}</div>${sections}${controls}<button class="rikkahub-import-button" type="button" data-action="chat:import-rikkahub">导入 RikkaHub 聊天包</button>`;
      if (query) for (const row of [...qa('.conversation-row', ui.list),...(projectList?qa('.conversation-row',projectList):[])]) row.hidden = !(row.querySelector('.conversation-title')?.textContent || '').toLocaleLowerCase('zh-CN').includes(query);
      return;
    }
    const projectList=document.getElementById('chatProjectList');
    if(projectList)projectList.innerHTML='<p class="sidebar-empty">项目服务暂不可用，请刷新。</p>';
    const coast = runtime.conversations.filter((conversation) => conversation.source !== 'rikkahub');
    const rikka = runtime.conversations.filter((conversation) => conversation.source === 'rikkahub');
    const coastHtml = coast.length ? coast.map((conversation) => conversationRow(conversation, runtime, roomTypeLabels)).join('') : '<p class="sidebar-empty">还没有普通聊天窗口</p>';
    const rikkaBody = runtime.rikkahubExpanded
      ? `<div class="rikkahub-conversation-body">${rikka.length ? rikka.map((conversation) => conversationRow(conversation, runtime, roomTypeLabels)).join('') : '<p class="sidebar-empty">还没有导入 RikkaHub 窗口</p>'}<button class="rikkahub-import-button" type="button" data-action="chat:import-rikkahub">导入聊天包</button></div>`
      : '';
    ui.list.innerHTML = `${runtime.partitionError ? '<p class="sidebar-empty">分区服务暂不可用，显示旧版列表。</p>' : ''}${coastHtml}<section class="rikkahub-conversation-section"><button class="rikkahub-section-toggle" type="button" data-action="chat:toggle-rikkahub" aria-expanded="${runtime.rikkahubExpanded ? 'true' : 'false'}"><span>RikkaHub</span><span aria-hidden="true">${runtime.rikkahubExpanded ? '⌃' : '⌄'}</span></button>${rikkaBody}</section>`;
  }

  function voiceAudioCards(conversationId, turnId, messageId, allowLegacy = true) {
    const items = (runtime.voiceClips?.get(conversationId) || []).filter(item =>
      item.message_id === messageId || (allowLegacy && !item.message_id && item.turn_id === turnId));
    if (!items.length) return '';
    return `<div class="coast-message-voices">${items.map(item => `<div class="coast-message-voice">
      <span>语音留存</span>
      <audio controls preload="none" src="${escapeAttribute(item.audio_url)}" aria-label="播放已保存的语音"></audio>
    </div>`).join('')}</div>`;
  }

  function renderMessages(conversationId = runtime.currentId) {
    discardStreamingPatches(conversationId);
    if (!ui.messages || conversationId !== runtime.currentId) return;
    const guideHost = document.getElementById('chatFeatureGuide');
    const roomGuide = runtime.conversations.find(c => c.id === conversationId)?.room_type || 'main';
    if (guideHost && guideHost.dataset.room !== roomGuide) {
      guideHost.innerHTML = guideMarkup(roomGuide) || guideMarkup('main');
      guideHost.dataset.room = roomGuide;
    }
    const preview = runtime.searchPreview?.get(conversationId);
    const state = preview || runtime.histories.get(conversationId) || createState();
    const latestAssistantTurnId = [...state.turns].reverse().find((turn) => activeBranch(turn).assistant)?.id || '';
    let lastDateKey = '';
    const html = state.turns.map((turn) => {
      const branch = activeBranch(turn);
      const alternatives = replyAlternatives(branch.assistants);
      const alternativeIndex = alternatives.findIndex(a=>a.messages.includes(branch.assistant));
      const treasureIndex = runtime.treasureIndicators?.get(conversationId);
      const userSaved = treasureIndex?.messageIds.has(branch.user?.id || '')
        || treasureIndex?.userMediaTurns.has(turn.id) || false;
      const userAttachment = [
        renderMessageAttachments(branch.user?.attachments || [], conversationId),
        branch.user?.id ? renderRikkaAttachments(runtime, conversationId, branch.user.id) : '',
      ].join('');
      const userImported = branch.user?.message_source === 'rikkahub';
      const userStamp = messageStamp(branch.user?.created_at);
      const userDivider = branch.user && !branch.user.hidden && userStamp?.key && userStamp.key !== lastDateKey
        ? `<div class="message-date-divider">${escapeHtml(userStamp.date)}</div>`
        : '';
      if (branch.user && !branch.user.hidden && userStamp?.key) lastDateKey = userStamp.key;
      const user = branch.user && !branch.user.hidden
        ? branch.user.message_source === 'official_mcp'
          ? officialMcpLetter(branch.user, turn.id, userAttachment, userStamp?.time || '')
          : `<article class="message user ${userImported ? 'imported-message' : ''}" data-turn="${escapeAttribute(turn.id)}" data-message-id="${escapeAttribute(branch.user.id || '')}"><div class="content">${branch.user.content ? `<div class="user-bubble">${escapeHtml(branch.user.content)}</div>` : ''}${userAttachment}${userImported ? '<span class="message-dogtalk-mark">RikkaHub 旧档案</span>' : ''}${branch.user.dogtalk_snapshot_id ? '<span class="message-dogtalk-mark">私人草稿 · 随本轮</span>' : ''}${userStamp?.time ? `<span class="message-time is-user">${escapeHtml(userStamp.time)}</span>` : ''}<div class="message-actions">${actionButton('edit-user', '编辑')}${actionButton('favorite', '拾入潮间', { active: userSaved, reaction: 'favorite' })}${actionButton('delete-user', '删除')}${variantControl('user', turn.id, branch.userIndex, turn.user.variants.length)}</div></div></article>`
        : '';
      const group=alternatives[alternativeIndex]?.messages || [];
      const assistants=group.map((assistant,index)=>{
        const isLast=index===group.length-1;
        return renderAssistant({...branch,assistant,assistantIndex:branch.assistants.indexOf(assistant)},isLast);
      }).join('');
      function renderAssistant(branch,isLast){
        const assistantSaved = treasureIndex?.messageIds.has(branch.assistant?.id || '') || false;
        const legacyAssistantHeart = branch.assistant?.favorite === true;
        const legacyAssistantPending = Boolean(treasureIndex) && legacyAssistantHeart && !assistantSaved;
        const assistantHeartActive = assistantSaved || legacyAssistantHeart;
        const loading = runtime.generation
          && runtime.generation.conversationId === conversationId
          && runtime.generation.turnId === turn.id
          && runtime.generation.userIndex === branch.userIndex
          && runtime.generation.assistantIndex === branch.assistantIndex;
        const assistantAttachment = branch.assistant?.id ? renderMessageAttachments(branch.assistant.attachments || [], conversationId,state.context_settings?.sticker_display_size??144) + renderRikkaAttachments(runtime, conversationId, branch.assistant.id) : '';
        const assistantImported = branch.assistant?.message_source === 'rikkahub';
        const assistantStamp = messageStamp(branch.assistant?.created_at);
        const assistantDivider = branch.assistant && assistantStamp?.key && assistantStamp.key !== lastDateKey
          ? `<div class="message-date-divider">${escapeHtml(assistantStamp.date)}</div>`
          : '';
        if (branch.assistant && assistantStamp?.key) lastDateKey = assistantStamp.key;
        const assistant = branch.assistant ? `<article class="message assistant ${assistantImported ? 'imported-message' : ''}" data-turn="${escapeAttribute(turn.id)}" data-message-id="${escapeAttribute(branch.assistant.id || '')}" data-legacy-favorite="${legacyAssistantHeart}"><button class="avatar" type="button" data-action="settings:avatar" aria-label="更换助手头像"></button><div class="content">${renderFurnitureBubble(branch.assistant.furniture_runs, { conversationId })}<div class="assistant-text">${renderAssistantText(branch.assistant.content || (branch.assistant.finish_reason==='image_pending'?'正在绘制图片 · 刷新窗口查看结果':branch.assistant.finish_reason==='image_tool_ready'?'等待回复 · 刷新窗口查看结果':''),branch.assistant.errorDetail,loading)}</div>${assistantAttachment}${voiceAudioCards(conversationId, turn.id, branch.assistant.id, isLast)}${assistantImported ? `<span class="message-dogtalk-mark">RikkaHub 旧档案${branch.assistant.model_id ? ` · ${escapeHtml(shortModelName(branch.assistant.model_id))}` : ''}</span>` : ''}${assistantStamp?.time ? `<span class="message-time is-assistant">${escapeHtml(assistantStamp.time)}</span>` : ''}<div class="message-actions">${actionButton('copy', '复制')}${actionButton('voice', '生成语音')}${actionButton('like', '点赞', { active: branch.assistant.liked, reaction: 'liked' })}${isLast && turn.turn_type !== 'dream_tide' ? actionButton('regenerate', '重新生成') : ''}${actionButton('favorite', legacyAssistantPending ? '旧红心 · 待迁入收藏' : '收藏', { active: assistantHeartActive, legacy: legacyAssistantPending, reaction: 'favorite' })}${isLast ? actionButton('delete-assistant', '删除') + variantControl('assistant', turn.id, alternativeIndex, alternatives.length) : ''}${generationFootprint(branch.assistant, turn.id)}${!loading&&branch.assistant.desk_slip?'<button class="generation-footprint" type="button" data-action="chat:history-desk">历史桌面</button>':''}</div>${loading ? '' : renderModelMetadataTrace(branch.assistant, conversationId)}</div></article>` : '';
        return assistantDivider + assistant;
      }
      const soil = branch.assistant
        ? runtime.memory?.renderSoilEntry(conversationId, turn.id, branch.assistant.id || '', turn.id === latestAssistantTurnId) || ''
        : '';
      const wakeLabel = branch.assistant?.generation_source === 'dream_tide'
        ? '<span class="wake-origin-pill">自主唤醒</span>' : '';
      const header = wakeLabel
        ? (soil ? soil.replace(/<\/div>\s*$/, wakeLabel + '</div>') : '<div class="thought-soil-row">' + wakeLabel + '</div>')
        : soil;
      return userDivider + user + header + assistants;
    }).join('');
    const previewNote = preview
      ? '<div class="coast-search-preview-note" role="status">正在预览搜索命中的旧消息版本 · 不影响正式聊天历史 <button type="button" data-action="chat:end-search-preview">结束预览</button></div>'
      : '';
    ui.messages.innerHTML = previewNote + (html || '<div class="empty-state">这里还没有消息。</div>');
    hydrateModelMetadataTraces(ui.messages);
    const avatarUrl = runtime.profile.assistant_avatar_dataurl;
    if (avatarUrl) {
      qa('.avatar', ui.messages).forEach((avatar) => { avatar.style.backgroundImage = `url(${JSON.stringify(avatarUrl)})`; });
    }
    requestAnimationFrame(() => { if (ui.scroller) ui.scroller.scrollTop = ui.scroller.scrollHeight; });
  }

  return Object.freeze({ renderConversationList, renderMessages, patchAssistantStreamingText });
}
