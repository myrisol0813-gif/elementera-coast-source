import { recordsPlayer } from './records-player.js';
import { chooseImage, downloadFile, escapeAttribute, escapeHtml, q, timestampLabel } from '../core/dom.js';
import { API, requestJson } from '../core/api.js';
import { shortModelName } from '../core/model-format.js';
import { createTransferSettings } from './settings-transfer.js';
import { saveArchiveV2 } from '../core/archive-v2-save.js';
import { saveOfflineV2 } from './offline-v2-archive.js';
import { openGuideTarget, manualMarkup, dismissGuideHint } from '../core/feature-guide.js';

const LOADED_AT = new Date().toISOString();

function row(title, subtitle, action, extra = '') {
  const classes = extra.match(/^class="([^"]*)"\s*/);
  const className = classes ? 'feature-row ' + classes[1] : 'feature-row';
  const attributes = classes ? extra.slice(classes[0].length) : extra;
  return `<button class="${escapeAttribute(className)}" type="button" data-action="${escapeAttribute(action)}" ${attributes}><span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(subtitle)}</small></span></button>`;
}

function line(title, subtitle) {
  return `<div class="feature-row static"><span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(subtitle)}</small></span></div>`;
}

function group(title, body) {
  return `<section class="feature-group"><h2>${escapeHtml(title)}</h2><div class="feature-card">${body}</div></section>`;
}

function currentAppVersion() {
  const script = [...document.scripts].find((item) => /\/public\/app\.js(?:\?|$)/.test(item.src || ''));
  if (!script?.src) return 'unknown';
  try {
    return new URL(script.src, location.href).searchParams.get('v') || 'unknown';
  } catch {
    return 'unknown';
  }
}

function localArchiveState(storage, chat) {
  const local = storage.read();
  return {
    preferences: local.preferences || {},
    run_control: local.runControl || {},
    rooms: local.rooms || {},
    daily_cache: local.daily || {},
    letters: local.letters || {},
    current_conversation_id: chat.getCurrentConversationId() || null,
    current_app_version: currentAppVersion(),
    exported_from: 'pwa',
  };
}

function sizeLabel(bytes) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// A generated archive is not necessarily a complete recoverable backup.
// Keep missing payloads and incomplete indexes visible before migration.
export function auditFullArchiveCompleteness(archive) {
  const warnings = [];
  if (archive?.format !== 'elementera-coast-full-archive' || archive?.version !== 1) {
    warnings.push('文件格式或版本不符合完整前端包约定');
  }
  if (!Array.isArray(archive?.chat?.conversations)) {
    warnings.push('缺少完整聊天窗口目录');
  }
  if (!archive?.coast_vault ||
      archive.coast_vault.basic_media?.complete !== true ||
      archive.coast_vault.treasures?.complete !== true) {
    warnings.push('基本文件库或收藏索引缺失或存在未导出的分页');
  }
  const attachmentCount = Number(archive?.attachments?.count) || 0;
  const attachments = archive?.attachments?.payloads;
  if (attachmentCount > 0 && !Array.isArray(attachments)) {
    warnings.push('附件原件清单缺失');
  } else if (Array.isArray(attachments)) {
    const unavailable = attachments.filter(item => item?.unavailable === true).length;
    const omitted = Math.max(0, attachmentCount - attachments.length);
    if (unavailable || omitted) warnings.push('附件原件缺失 ' + (unavailable + omitted) + ' 项');
  }
  const voices = archive?.voice?.clips;
  const voicePayloads = archive?.voice?.payloads;
  if (Array.isArray(voices) && voices.length > 0 &&
      (!Array.isArray(voicePayloads) || voicePayloads.length < voices.length)) {
    warnings.push('已存语音原件数量与索引不一致');
  }
  return warnings;
}

export function createSettings({ storage, shell, chat, router, toast, memory, daily, dogtalk }) {
  const preferences = () => storage.read().preferences;
  const transfer = createTransferSettings({ router, toast, chat, storage });

  router.register('wolf', () => {
    const currentModel = chat.getProfile().current_chat_model;
    return {
      title: '屋主设置',
      subtitle: '显示资料 · 外观 · 聊天与运行设置',
      className: 'settings-panel',
      body: group('屋主设置',
        row('个人资料', '昵称、聊天署名与显示资料', 'settings:profile')
        + row('外观', '主题、文字气质、用户气泡与重点色', 'settings:appearance')
        + row('账户', '当前登录状态与主动退出', 'settings:account')
        + row('聊天记录', '完整前端包 / 当前窗口导出 / 导入', 'settings:chat-records')
        + row('模型箱', `当前：${shortModelName(currentModel || '未选择')}`, 'models:open')
        + row('基本设置', '回答长度、流式输出、记忆召回与世界书', 'tools:basic-settings')
        + row('版本与更新', 'PWA / Native / GitHub Release / SHA-256', 'devhands:update')
        + row('关于与诊断', '版本、缓存、Service Worker 与当前窗口', 'settings:diagnostics')
        + row('使用手册', '按页面查看说明与操作入口', 'settings:help')),
    };
  });

  router.register('feature-manual', () => ({
    title: '使用手册', subtitle: '按页面查找功能与操作入口', className: 'settings-panel',
    body: manualMarkup(),
  }));

  router.register('desk', () => ({
    title: '模型工作台',
    subtitle: '模型伙伴的工作台',
    className: 'settings-panel',
    body: group('前端施工台',
      row('开发手 / 施工台', 'GitHub · CI / APK · Notion · 屋主设置更新', 'devhands:open')
      + row('工具调用记录', '普通前端工具调用 · 房间 · 脱敏摘要', 'toolroom:open')),
  }));

  router.register('settings-profile', () => ({
    title: '个人资料',
    subtitle: '屋主在前端的显示资料',
    className: 'settings-form',
    body: `<p class="feature-note">这里保存屋主在前端的显示资料。这些显示资料不会自动进入模型伙伴的记忆或系统提示词。真正影响模型伙伴理解你的长期内容，请写入自定义指令或记忆库。</p>
      <div class="form-stack">
        <label>昵称<input id="ownerName" value="${escapeAttribute(preferences().ownerName)}" maxlength="80"></label>
        <label>聊天署名 / 导出时显示名<input id="ownerSignature" value="${escapeAttribute(preferences().ownerSignature)}" maxlength="80"></label>
        <button class="feature-row" type="button" data-action="settings:bubble"><span><strong>用户气泡颜色</strong><small>复用外观里的同一项设置</small></span></button>
        <p class="feature-note">头像在碳硅圈资料中设置。本页不另建第二套头像存储。</p>
        <button class="primary-wide" type="button" data-action="settings:save-profile">保存个人资料</button>
      </div>`,
  }));

  router.register('settings-account', async () => {
    const data = await requestJson(API.session);
    const session = data.session || {};
    const account = data.account || {};
    return {
      title: '账户',
      subtitle: '前端登录态',
      className: 'settings-panel',
      body: group('当前账户',
        line('登录状态', data.authenticated ? '已登录' : '未登录')
        + line('账号', account.display_name || account.type || '前端屋主')
        + line('登录保持', session.persistence === 'until_logout' ? '持续保持，直到主动退出' : (session.expires_at ? `旧会话 · 到期 ${session.expires_at}` : '当前会话'))
        + line('本次登录', session.issued_at || '未记录'))
        + group('退出', '<button class="danger-row" type="button" data-action="settings:logout"><strong>退出账号</strong><small>只在确认后清除当前前端登录态，并回到登录前页面。</small></button>'),
    };
  });

  router.register('settings-appearance', () => ({
    title: '外观',
    subtitle: '前端本机显示',
    className: 'settings-panel',
    body: group('外观',
      row('主题', '九种可选外观 · 含光碟机', 'settings:theme')
      + row('气泡颜色', '当前主题的消息气泡', 'settings:bubble')
      + row('重点色', '橙色 / 金色 / 蓝色 / 粉色', 'settings:accent')
      + row('文字气质', '经典宋体 / 柔和现代 / 手札', 'settings:font')),
  }));

  router.register('settings-chat-records', () => ({
    title: '聊天记录',
    subtitle: '完整前端与当前窗口 · 本机导入导出',
    className: 'settings-panel',
    body: group('资料归档',
      '<label class="feature-row"><input id="backup-record-audio" type="checkbox">附带本机导入的音频原件（默认只含曲库资料与封面）</label>'
      + row('导出', '资料归档 ZIP · 原件与清单', 'settings:export-v2')
      + row('导出 HTML', '离线阅读 ZIP · 解压后打开 index.html', 'settings:export-html')
      + row('导入完整备份', '自动识别 ZIP / 旧版迁移 JSON · 先预览再确认', 'settings:transfer-open')
      + row('导入外部记录', 'RikkaHub ZIP / JSON · 选择迁入位置', 'chat:import-rikkahub')
      + line('浏览器等待与恢复', '普通聊天与流式请求没有统一的浏览器总等待秒数；实际受连接、服务端和模型供应商限制。断线或超时后先核对窗口及保存提醒，不要直接重发。')),
  }));

  router.register('settings-theme', () => ({
    title: '主题',
    subtitle: '选择本地主题',
    body: group('主题', [
      ['light', '浅色', '简洁明亮'],
      ['dark', '深色', '静谧深灰'],
      ['gold', '黑金', '深夜的金色灯光'],
      ['paper', '雪粒信笺', '小信纸与柔软的蓝白纸边'],
      ['mist', '海雾蓝', '潮水与薄雾'],
      ['sage', '苔原绿', '安静的草地与苔藓'],
      ['blush', '薄暮粉', '夕照中的浅粉'],
      ['warm-moss', '暖苔信笺', '暖白纸页 · 浅苔绿色块'],
      ['orbit', '光碟机', '镭射光碟与机械小键盘 · 从侧栏打开'],
    ].map(([value, title, subtitle]) => row(
      title, subtitle, 'settings:set-theme',
      `class="theme-choice" data-value="${value}" aria-pressed="${preferences().theme === value}"`,
    )).join('')),
  }));

  router.register('settings-font', () => ({
    title: '文字气质',
    subtitle: '聊天正文的字形与呼吸 · 仅本机',
    body: group('文字气质', [
      ['classic', '经典宋体', '宋体骨架 · 舒展清晰的长文'],
      ['soft', '柔和现代', '清透易读 · 干净的日常文字'],
      ['note', '手札', '霞鹜文楷 · 温暖的手写笔触'],
    ].map(([value, title, subtitle]) =>
      row(title, subtitle, 'settings:set-font', `class="reading-choice" data-value="${value}" aria-pressed="${preferences().fontMode === value}"`)
    ).join('')),
  }));

  router.register('settings-bubble', () => {
    const prefs=preferences(), orbit=prefs.theme==='orbit';
    const choices=[['','默认 · 跟随当前配色'],['#eaf0f7','冷蓝灰'],['#f5e8ee','浅粉灰'],['#f1ead8','淡金灰'],['#d0e2d7','浅苔绿'],['#fff9eb','奶油白']];
    const rows=(role,selected)=>(orbit?choices:choices.slice(0,4)).map(([value,label])=>row(label,value||'原色',orbit?'settings:set-orbit-bubble':'settings:set-bubble',`data-role="${role}" data-value="${value}" aria-pressed="${selected===value}"`)).join('');
    return {title:'气泡颜色',subtitle:orbit?'光碟机 · 独立于机壳和背景':'用户消息气泡',
      body:orbit?group('用户气泡',rows('user',prefs.orbitUserBubble))+group('模型气泡',rows('assistant',prefs.orbitAssistantBubble)):group('用户气泡',rows('user',prefs.userBubble))};
  });

  router.register('settings-accent', () => ({
    title: '重点色',
    subtitle: '按钮与强调色',
    body: group('重点色', row('橙色', '#ff6a21', 'settings:set-accent', 'data-value="#ff6a21"') + row('金色', '#f28b2e', 'settings:set-accent', 'data-value="#f28b2e"') + row('蓝色', '#3b82f6', 'settings:set-accent', 'data-value="#3b82f6"') + row('粉色', '#ec4899', 'settings:set-accent', 'data-value="#ec4899"')),
  }));

  router.register('settings-diagnostics', async () => {
    const conversation = chat.getCurrentConversation();
    const appVersion = currentAppVersion();
    const serviceWorkerSupported = 'serviceWorker' in navigator;
    const registration = serviceWorkerSupported && typeof navigator.serviceWorker.getRegistration === 'function'
      ? await navigator.serviceWorker.getRegistration('/').catch(() => null)
      : null;
    const controller = serviceWorkerSupported ? navigator.serviceWorker.controller : null;
    return {
      title: '关于与诊断',
      subtitle: '真机缓存与当前聊天状态 · 不发额外网络请求',
      body: group('版本与缓存',
        line('当前 app 版本', appVersion)
        + line('当前缓存版本', appVersion === 'unknown' ? 'unknown' : `elementera-${appVersion}`)
        + line('Service Worker 注册状态', !serviceWorkerSupported ? 'unsupported' : registration ? 'registered' : 'not registered')
        + line('Service Worker controller', controller ? controller.state || 'controlled' : 'not controlled'))
        + group('当前聊天',
          line('当前窗口 id', chat.getCurrentConversationId() || '未载入')
          + line('当前 room_type', conversation?.room_type || '未载入')
          + line('当前模型', shortModelName(chat.getProfile().current_chat_model || '未选择'))
          + line('最近载入时间', LOADED_AT)
          + line('本地状态 key', 'elementera.local.v1')),
    };
  });


  const recordExport=()=>({music:()=>recordsPlayer().library(),includeAudio:document.querySelector('#backup-record-audio')?.checked===true});
  async function exportHtml() {
    toast('正在采集已验证的 V2 资料…', 3000);
    const signature = preferences().ownerSignature || preferences().ownerName || '屋主';
    const prefs=preferences();
    const safeRunKeys=['recentTurns','contextBudget','outputLength','maxOutputTokens','creativity','streamingEnabled','soilBudget','seedCooldownTurns','worldbookEnabled','worldbookLimit','memoryLimit','toolCallLimit','replySequenceMaxMessages','replySequenceToolBudget','replySequenceTokenBudget'];
    const run_control=Object.fromEntries(Object.entries(storage.read().runControl||{}).filter(([key,value])=>safeRunKeys.includes(key)&&['string','number','boolean'].includes(typeof value)));
    const device={exported_from:'pwa',current_app_version:currentAppVersion(),signature,theme:prefs.theme,userBubble:prefs.userBubble,orbitCase:prefs.orbitCase,orbitUserBubble:prefs.orbitUserBubble,orbitAssistantBubble:prefs.orbitAssistantBubble,accent:prefs.accent,run_control};
    const result=await saveOfflineV2({...recordExport(),applicationId:'com.elementeracoast.source',filename:`elementera-coast-offline-${timestampLabel()}.zip`,ownerLabel:signature,device});
    toast('离线资料已导出 · 原件 '+result.mediaCount+' 个'+(result.warnings.length?' · 有缺失，请查看 manifest.json':' · 解压后打开 index.html'),6500);
  }

  function importJson() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
      try {
        const file = input.files?.[0];
        if (!file) return;
        const raw = JSON.parse(await file.text());
        const messages = Array.isArray(raw) ? raw : raw.messages;
        if (!Array.isArray(messages)) throw new Error('messages not found');
        await chat.importFlatMessages(messages);
        await router.close();
        toast('聊天记录已导入当前窗口');
      } catch (error) {
        toast(`导入失败：${error.message}`);
      }
    }, { once: true });
    input.click();
  }

  async function handleAction(name, target) {
    if (name.startsWith('transfer-')) return transfer.handle(name,target);
    if (name === 'dismiss-guide') return dismissGuideHint();
    if (name === 'help') {
      dismissGuideHint();
      return router.open('feature-manual');
    }
    if (name === 'guide-target') return openGuideTarget(target.dataset.key, { router, chat, memory, daily, dogtalk, toast });
    const routes = {
      wolf: 'wolf',
      desk: 'desk',
      profile: 'settings-profile',
      appearance: 'settings-appearance',
      account: 'settings-account',
      'chat-records': 'settings-chat-records',
      theme: 'settings-theme',
      bubble: 'settings-bubble',
      accent: 'settings-accent',
      font: 'settings-font',
      diagnostics: 'settings-diagnostics',
    };
    if (routes[name]) return router.open(routes[name]);
    if (name === 'avatar') {
      try {
        const image = await chooseImage();
        if (image) await chat.updateProfile({ assistant_avatar_dataurl: image });
      } catch (error) {
        toast(`头像保存失败：${error.message}`);
      }
      return;
    }
    if (name === 'set-theme') {
      shell.setTheme(target.dataset.value);
      return router.refresh();
    }
    if (name === 'set-orbit-bubble') {
      const role=target.dataset.role, value=target.dataset.value||'';
      if(!['user','assistant'].includes(role)|| (value&&!/^#[0-9a-f]{6}$/i.test(value)))return;
      storage.update(state=>{state.preferences[role==='user'?'orbitUserBubble':'orbitAssistantBubble']=value;});
      shell.applyPreferences();return router.refresh();
    }
    if (name === 'set-bubble') {
      storage.update((state) => { state.preferences.userBubble = target.dataset.value || ''; });
      shell.applyPreferences();
      return router.refresh();
    }
    if (name === 'set-accent') {
      storage.update((state) => { state.preferences.accent = target.dataset.value || ''; });
      shell.applyPreferences();
      return router.refresh();
    }
    if (name === 'set-font') {
      const fontMode = target.dataset.value;
      if (!['classic', 'soft', 'note'].includes(fontMode)) return;
      storage.update((state) => { state.preferences.fontMode = fontMode; });
      shell.applyPreferences();
      return router.refresh();
    }
    if (name === 'save-profile') {
      storage.update((state) => {
        state.preferences.ownerName = q('#ownerName')?.value || '屋主';
        state.preferences.ownerSignature = q('#ownerSignature')?.value || state.preferences.ownerName || '屋主';
      });
      toast('个人资料已保存');
      return;
    }
    if (name === 'logout') {
      if(target.disabled)return;
      target.disabled=true;
      try{
        const receipt=await requestJson('/logout',{method:'POST'});
        if(receipt.logged_out!==true)throw new Error('logout_unconfirmed');
        globalThis.location.replace('/login');
      }catch{
        toast('尚未确认服务器退出，请联网后重试。聊天与记忆不会被删除。',5200);
      }finally{target.disabled=false;}
      return;
    }
    if (name === 'export-v2') {
      try {
        const manifest=await saveArchiveV2({...recordExport(),applicationId:'com.elementeracoast.source',filename:`elementera-coast-v2-${timestampLabel()}.zip`,deviceBasic:storage.read().runControl});
        toast('V2 已生成 · '+manifest.records.length+' 条记录；覆盖范围详见清单，尚非全量恢复包。',6500);
      } catch(error) { if(error.name!=='AbortError')toast('V2 导出失败：'+error.message,6500); }
      return;
    }
    if (name === 'export-html') return exportHtml().catch(error => toast('离线归档失败：'+error.message, 5200));
    if (name === 'import-json') return importJson();
  }

  return Object.freeze({ handleAction });
}
