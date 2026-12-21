import { q, qa } from '../core/dom.js';

const THEMES = Object.freeze(['light', 'dark', 'gold', 'paper', 'mist', 'sage', 'blush', 'warm-moss', 'orbit']);
const THEME_LABELS = Object.freeze({
  light: '浅色', dark: '深色', gold: '黑金',
  paper: '雪粒信笺', mist: '海雾蓝', sage: '苔原绿', blush: '薄暮粉', 'warm-moss': '暖苔信笺', orbit: '光碟机',
});
const THEME_BACKGROUNDS = Object.freeze({
  light: '#ffffff', dark: '#171717', gold: '#0b0b0c',
  paper: '#edf3f6', mist: '#eaf3f7', sage: '#eef2e9', blush: '#f8eff2', 'warm-moss': '#f1eee7', orbit: '#29444f',
});
const ORBIT_CASE_META = Object.freeze(['#29444f','#34383c','#773c4d','#f6f0e5','#455b5d']);
const ROOTS = Object.freeze({
  sidebar: '#sidebar',
  scrim: '#scrim',
  conversations: '#chatConversationList',
});
const SIDEBAR_LOCAL_ACTIONS = new Set([
  'chat:menu',
  'chat:rename',
  'chat:delete-conversation',
]);
const DAILY_ROUTES = new Set([
  'daily-home', 'moments', 'moments-compose', 'diary', 'diary-compose', 'daily-placeholder', 'records',
]);

export function createShell({ storage }) {
  let viewportCleanup = null;
  let deck = null;
  let deckDialog = null;
  let deckRevision = 0;
  let shellRouter;
  function updateRecordsEntry(){const b=q('.coast-player-open');if(b)b.hidden=localStorage.getItem('coast.records.sidebar')==='hidden';}
  function firstRecords(){if(localStorage.getItem('coast.records.seen')==='yes')return openDeck();const d=document.createElement('dialog');d.className='ec-welcome';d.setAttribute('aria-label','关于光碟机');d.innerHTML='<strong>光碟机</strong><p>换主题后，光碟机依然在侧栏。想隐藏入口，可以到「小组件 → 唱片机 → 设置」里关闭。</p><button value="ok">知道了</button><button value="settings">前往唱片机</button>';d.addEventListener('click',e=>{const v=e.target.closest('button')?.value;if(!v)return;localStorage.setItem('coast.records.seen','yes');d.close();if(v==='settings')shellRouter?.open('records');else void openDeck();});d.addEventListener('close',()=>d.remove(),{once:true});document.body.append(d);d.showModal();}

  function releaseDeck() {
    deckRevision++;
    delete document.documentElement.dataset.deckCase;
    q('.coast-player-decal')?.replaceChildren();
    deck?.destroy();
    deck = null;
    deckDialog?.remove();
    deckDialog = null;
  }

  async function openDeck() {
    const revision = ++deckRevision;
    if (!deckDialog) {
      const { mountDeck, decal } = await import('./coast-deck.js');
      if (revision !== deckRevision) return;
      const dialog = document.createElement('dialog');
      dialog.className = 'ec-dialog';
      dialog.setAttribute('aria-label', '光碟机');
      const host = document.createElement('div');
      host.className = 'ec-mount';
      dialog.append(host);
      const player = mountDeck(host, {
        initialSkin: storage.read().preferences.orbitCase,
        onClose() { dialog.close(); },
        onPlayer(page) {
          dialog.close();
          const stop=shellRouter.subscribe(({reason,previous})=>{
            if(previous?.params?.fromDeck&&reason!=='refresh'&&reason!=='open'){
              stop();
              if(reason==='back'&&deckDialog===dialog&&!dialog.open)dialog.showModal();
            }
          });
          return shellRouter.open('records',{page,fromDeck:true});
        },
        onChange({ skin, sticker }) {
          document.documentElement.dataset.deckCase = String(skin);
          if (storage.read().preferences.orbitCase !== skin) storage.update(state => { state.preferences.orbitCase = skin; });
          const meta=q('meta[name="theme-color"]'); if(meta&&document.documentElement.dataset.theme==='orbit')meta.content=ORBIT_CASE_META[skin]||ORBIT_CASE_META[0];
          const slot = q('.coast-player-decal');
          if (slot) slot.innerHTML = decal(sticker);
        },
        onOpen(track) {
          dialog.close();
          // Route through the existing chat owner, including its pending-work checks.
          q(`#mainRooms [data-action="chat:open-type"][data-kind="${track.room}"]`)?.click();
        },
      });
      dialog.addEventListener('close', () => player.stop());
      dialog.addEventListener('click', event => {
        if (event.target === dialog) dialog.close();
      });
      document.body.append(dialog);
      deck = player;
      deckDialog = dialog;
    }
    if (!deckDialog.open) deckDialog.showModal();
  }

  function applyPreferences() {
    const preferences = storage.read().preferences;
    const theme = THEMES.includes(preferences.theme) ? preferences.theme : 'light';
    if (theme !== 'orbit') releaseDeck();
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.fontMode = ['classic', 'soft', 'note'].includes(preferences.fontMode) ? preferences.fontMode : 'classic';
    if (theme === 'orbit') document.documentElement.dataset.deckCase = String(preferences.orbitCase || 0);
    const root=document.documentElement;
    for (const [variable,value] of [['--user',theme==='orbit'?'':preferences.userBubble],['--orbit-user-bubble',theme==='orbit'?preferences.orbitUserBubble:''],['--orbit-assistant-bubble',theme==='orbit'?preferences.orbitAssistantBubble:'']]) {
      if(value)root.style.setProperty(variable,value);else root.style.removeProperty(variable);
    }
    if (preferences.accent) document.documentElement.style.setProperty('--accent', preferences.accent);
    else document.documentElement.style.removeProperty('--accent');
    const label = q('#themeLabel');
    if (label) label.textContent = THEME_LABELS[theme];
    const themeMeta = q('meta[name="theme-color"]');
    if (themeMeta) themeMeta.content = theme==='orbit'?(ORBIT_CASE_META[preferences.orbitCase]||ORBIT_CASE_META[0]):THEME_BACKGROUNDS[theme];
  }

  function syncViewportHeight() {
    const windowRef = globalThis.window;
    const height = Math.round(
      windowRef?.visualViewport?.height
      || windowRef?.innerHeight
      || document.documentElement?.clientHeight
      || 0,
    );
    if (height > 0) document.documentElement.style.setProperty('--app-viewport-height', `${height}px`);
  }

  function bindViewportHeight() {
    viewportCleanup?.();
    const windowRef = globalThis.window;
    if (!windowRef) return;
    const viewport = windowRef.visualViewport;
    const onResize = () => syncViewportHeight();
    syncViewportHeight();
    windowRef.addEventListener?.('resize', onResize);
    viewport?.addEventListener?.('resize', onResize);
    viewportCleanup = () => {
      windowRef.removeEventListener?.('resize', onResize);
      viewport?.removeEventListener?.('resize', onResize);
      viewportCleanup = null;
    };
  }

  function openSidebar() {
    document.body.classList.add('sidebar-open');
    const scrim = q(ROOTS.scrim);
    if (scrim) scrim.hidden = false;
  }

  function closeSidebar() {
    document.body.classList.remove('sidebar-open');
    const scrim = q(ROOTS.scrim);
    if (scrim) scrim.hidden = true;
  }

  function setTheme(theme) {
    if (!THEMES.includes(theme)) return;
    storage.update((state) => { state.preferences.theme = theme; });
    applyPreferences();
  }

  function filterSidebar(value) {
    const needle = String(value || '').trim().toLocaleLowerCase('zh-CN');
    qa(`${ROOTS.conversations} .conversation-row, #chatProjectList .conversation-row`).forEach((item) => {
      item.hidden = Boolean(needle) && !(item.querySelector('.conversation-title')?.textContent || item.textContent).toLocaleLowerCase('zh-CN').includes(needle);
    });
  }

  function activeAction(route) {
    const name = route?.name || '';
    if (DAILY_ROUTES.has(name)) return 'daily:home';
    return '';
  }

  function updateActiveNavigation(route) {
    const active = activeAction(route);
    for (const item of qa(`${ROOTS.sidebar} [data-action="daily:home"]`)) {
      const selected = item.dataset.action === active;
      item.classList.toggle('is-active', selected);
      if (selected) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }

  function observeEvent(event, context) {
    if (event.type !== 'click' || !context.route || context.namespace === 'shell') return;
    if (!context.target?.closest?.(ROOTS.sidebar)) return;
    if (SIDEBAR_LOCAL_ACTIONS.has(context.route) || context.route.startsWith('chat:partition-') || (context.route.startsWith('chat:project-') && context.route !== 'chat:project-new-chat')) return;
    closeSidebar();
  }

  function restoreSideRooms() {
    const toggle = q('#sideRoomsToggle');
    const list = q('#sideRoomsList');
    if (!toggle || !list) return;
    let expanded = toggle.getAttribute('aria-expanded') === 'true';
    try { expanded ||= globalThis.window?.localStorage?.getItem('coast.sidebar.sideRoomsExpanded') === 'true'; } catch { /* UI preference only */ }
    toggle.setAttribute('aria-expanded', String(expanded));
    list.hidden = !expanded;
  }

  function toggleSideRooms() {
    const toggle = q('#sideRoomsToggle');
    const list = q('#sideRoomsList');
    if (!toggle || !list) return;
    const expanded = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(expanded));
    list.hidden = !expanded;
    try { globalThis.window?.localStorage?.setItem('coast.sidebar.sideRoomsExpanded', String(expanded)); } catch { /* UI preference only */ }
  }

  function handleAction(name) {
    if (name === 'deck') return firstRecords();
    if (name === 'records-open') return openDeck();
    if (name === 'records-sidebar') {localStorage.setItem('coast.records.sidebar',localStorage.getItem('coast.records.sidebar')==='hidden'?'shown':'hidden');updateRecordsEntry();return shellRouter?.refresh();}
    if (name === 'toggle-side-rooms') return toggleSideRooms();
    if (name === 'open-sidebar') return openSidebar();
    if (name === 'close-sidebar') return closeSidebar();
  }

  function handleInput(name, target) {
    if (name === 'filter-sidebar') filterSidebar(target.value);
  }

  function mount(context = {}) {
    shellRouter=context.router;
    updateRecordsEntry();
    bindViewportHeight();
    restoreSideRooms();
    applyPreferences();
    updateActiveNavigation(context.router?.current?.());
  }

  function refresh(context = {}) {
    syncViewportHeight();
    const navigation = context.navigation;
    if (navigation?.current && navigation.reason !== 'refresh') closeSidebar();
    updateActiveNavigation(navigation?.current || context.router?.current?.());
  }

  function destroy() {
    releaseDeck();
    viewportCleanup?.();
    viewportCleanup = null;
    document.documentElement.style.removeProperty('--app-viewport-height');
    closeSidebar();
    updateActiveNavigation(null);
  }

  function ownsEvent(_event, context) {
    if (context.namespace !== 'shell') return false;
    if (context.eventType === 'click') return { preventDefault: true };
    if (context.eventType === 'input') return true;
    return false;
  }

  function handleEvent(event, context) {
    if (context.eventType === 'click') return handleAction(context.name, context.target, event);
    if (context.eventType === 'input') return handleInput(context.name, context.target, event);
  }

  return Object.freeze({
    id: 'shell',
    priority: 90,
    mountOrder: 100,
    refreshOnNavigation: true,
    observeEvent,
    ownsEvent,
    handleEvent,
    mount,
    refresh,
    destroy,
    applyPreferences,
    openSidebar,
    closeSidebar,
    setTheme,
    filterSidebar,
    handleAction,
    handleInput,
    themeLabels: THEME_LABELS,
  });
}
