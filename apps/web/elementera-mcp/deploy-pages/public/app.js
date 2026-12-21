import { q } from './core/dom.js';
import { confirmDanger, dangerConfirmationFor } from './core/danger.js';
import { hydrateIconSlots } from './core/icons.js';
import { showGuideHint } from './core/feature-guide.js';
import { createActionEventOwner, createEventSpine } from './core/event-spine.js';
import { createRouter } from './core/router.js';
import { createStorage } from './core/storage.js';
import { createChat } from './features/chat.js';
import { createDaily } from './features/daily.js';
import { createCalendar } from './features/calendar.js';
import { createTidalLibrary } from './features/library.js';
import { createDevHands } from './features/dev-hands.js';
import { createDogtalk } from './features/dogtalk.js';
import { createLetters } from './features/letters.js';
import { createMemory } from './features/memory.js';
import { createModels } from './features/models.js';
import { createSettings } from './features/settings.js';
import { createDreamTideViews } from './features/dream-tide.js';
import { createShell } from './features/shell.js';
import { createSidebarSearch } from './features/sidebar-search.js';
import { createCoastVault } from './features/vault.js';
import { createTools } from './features/tools.js';
import { createDesk } from './features/desk.js';
import { createToolroom } from './features/toolroom.js';

const storage = createStorage();
let toastTimer = 0;
let serviceWorkerUpdateNotified = false;

function toast(message, duration = 1800) {
  const root = q('#toastRoot');
  if (!root) return;
  root.textContent = String(message || '');
  root.hidden = !message;
  clearTimeout(toastTimer);
  if (message) toastTimer = setTimeout(() => { root.hidden = true; }, duration);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  const notifyUpdate = () => {
    if (serviceWorkerUpdateNotified) return;
    serviceWorkerUpdateNotified = true;
    toast('新版本已准备好。请先完成并保存当前工作，关闭全部前端页面后重新打开即可更新。', 8000);
  };
  // A worker changing controller must never reload a live draft or generation.
  return navigator.serviceWorker.register('/service-worker.js', { scope: '/' }).then(async (registration) => {
    const watch = () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) notifyUpdate();
      });
    };
    registration.addEventListener('updatefound', watch);
    if (registration.waiting && navigator.serviceWorker.controller) notifyUpdate();
    watch();
    await registration.update().catch(() => console.warn('[service-worker:update]'));
    return registration;
  }).catch(() => {
    console.warn('[service-worker]');
    return null;
  });
}

const overlayRoot = q('#overlayRoot');
const shell = createShell({ storage });
const router = createRouter(overlayRoot);
const dogtalk = createDogtalk({ toast });
const chat = createChat({ storage, toast, dogtalk, router });
const sidebarSearch = createSidebarSearch({ chat, shell });
const vault = createCoastVault({ router, chat, toast });
const memory = createMemory({ chat, router, toast, storage });
const models = createModels({ chat, router, toast });
const tools = createTools({ storage, router, toast, memory });
const daily = createDaily({ storage, router, toast, chat });
const settings = createSettings({ storage, shell, chat, router, toast, memory, daily, dogtalk });
const dreamTide = createDreamTideViews({router,chat,toast});
const calendar = createCalendar({ router, toast });
const library = createTidalLibrary({ router, toast });
const letters = createLetters({ storage, chat, models, router, toast });
const desk = createDesk({ chat, router, toast });
const toolroom = createToolroom({ chat, router });
const devHands = createDevHands({ router, toast, chat });

chat.setRunSettingsProvider(tools.getSettings);
chat.setMemoryController(memory);
chat.setDeskController(desk);
chat.setLettersController(letters);
chat.setDreamTideController(dreamTide);

const eventOwners = Object.freeze([
  Object.freeze({
    id: 'router',
    priority: 100,
    mountOrder: 110,
    ownsEvent(_event, context) {
      return context.eventType === 'click' && context.route === 'router:back'
        ? { preventDefault: true }
        : false;
    },
    handleEvent() {
      return router.back();
    },
    mount() {},
    refresh() {},
    destroy() {},
  }),
  shell,
  sidebarSearch,
  chat,
  models,
  daily,
  vault,
  calendar,
  library,
  memory,
  desk,
  createActionEventOwner({ id: 'settings', priority: 60, controller: settings }),
  dreamTide,
  devHands,
  dogtalk,
  tools,
  toolroom,
  letters,
]);

const eventSpine = createEventSpine({
  owners: eventOwners,
  beforeHandle(_event, context) {
    if (context.eventType !== 'click') return true;
    const danger = dangerConfirmationFor(context.route);
    return !danger || confirmDanger(danger);
  },
  onError(error, context) {
    console.error(`[${context.route || context.eventType || 'event-spine'}]`, error);
    toast(error?.message || '操作失败，请稍后重试。');
  },
});

async function boot() {
  navigator.serviceWorker?.addEventListener('message',event=>{
    if(event.data?.type==='coast:owner-session-changed')globalThis.location.replace('/login');
  });
  const serviceWorkerReady = registerServiceWorker();
  hydrateIconSlots();
  await eventSpine.mount({ router, shell, overlayRoot });
  showGuideHint();
  await serviceWorkerReady;
}

export const appReady = boot();
appReady.catch((error) => {
  console.error('[bootstrap]', error);
  toast('前端载入失败，请刷新重试。');
});

// Release the mounted application through its normal owner lifecycle.
export async function unmountApp() {
  try {
    await eventSpine.unmount();
  } finally {
    clearTimeout(toastTimer);
  }
}
