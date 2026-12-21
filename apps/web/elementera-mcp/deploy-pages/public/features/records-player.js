import {planRestore} from './records-archive.js';
import {checkSpace,inspectAudio,inspectCover,shuffled} from './records-media.js';
import { playbackSnapshot, parseLrc, currentSky, saveSky } from './records-contract.js';
const DB='coast-records-v1';
function database(){return new Promise((resolve,reject)=>{const r=indexedDB.open(DB,2);r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains('tracks'))r.result.createObjectStore('tracks',{keyPath:'id'});if(!r.result.objectStoreNames.contains('playlists'))r.result.createObjectStore('playlists',{keyPath:'id'});};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
async function transaction(mode,work,store='tracks'){const db=await database();try{return await new Promise((resolve,reject)=>{const tx=db.transaction(store,mode),r=work(tx.objectStore(store));tx.oncomplete=()=>resolve(r.result);tx.onabort=tx.onerror=()=>reject(tx.error||r.error);});}finally{db.close();}}
// Revision travels only with local IDB rows, not portable music metadata.
// Every write replacing a track gets a new revision, including cover/audio.
const revised=row=>({...row,_revision:crypto.randomUUID()});
const saveKey='coast-records-playback-v1';
const assets=new URL('../records/',import.meta.url);
// A document may be finishing a short save or releasing a playback lease.
// Wait for only these known local operations, never for another tab's owner.
const settling=new Set();
function settle(task){
 const done=task.catch(()=>{});
 settling.add(done);
 void done.then(()=>settling.delete(done));
 return done;
}
async function builtins(rows){
 const response=await fetch(new URL('daisy-catalog.json',assets));if(!response.ok)throw Error('内置唱片目录不可用');
 const catalog=await response.json();
 for(const t of catalog){
   if(rows.some(x=>x.id===t.id))continue;
   const response=await fetch(new URL(t.file,assets));if(!response.ok)throw Error('内置音频不可用：'+t.title);
   const blob=await response.blob();if(!blob.size)throw Error('内置音频为空');
   const item=revised({...t,blob,artist:'Harry Dacre',builtin:true});
   await transaction('readwrite',s=>s.put(item));rows.push(item);
 }
 return [...catalog.map(t=>rows.find(x=>x.id===t.id)),...rows.filter(t=>!catalog.some(x=>x.id===t.id))];
}
export function createRecordsPlayer(){
 const audio=new Audio();audio.preload='metadata';
 let tracks=[],playlists=[],queue=[],track=null,url=null,error='',releaseLock=null,revision=0,lockRequest=null,lockLifetime=null,wanted=false,pending=null,restore=null,lastPersist=0;
 const listeners=new Set();let saved={};
 try{saved=JSON.parse(localStorage.getItem(saveKey)||'{}');}catch{}
 let order=[],shuffle=saved.shuffle===true,repeat=['one','all'].includes(saved.repeat)?saved.repeat:'off';
 const modes=()=>({repeat,shuffle,volume:audio.volume,queue_index:queue.indexOf(track?.id),queue_size:queue.length});
 function setQueue(ids,current){
   order=[...ids];queue=shuffle?shuffled(order,current):[...order];
 }
 const emit=()=>{for(const f of listeners)f(snapshot());};
 const snapshot=()=>({...modes(),...playbackSnapshot(track,error?'error':!track?'idle':audio.ended?'ended':audio.paused?'paused':audio.readyState<3?'buffering':'playing',audio.currentTime*1000,audio.duration*1000)});
 function persist(periodic=false){
  // Save real owner progress at a bounded cadence; pause/seek/selection
  // still flush immediately. A passive tab never writes on media events.
  if(periodic&&Date.now()-lastPersist<15000)return;
  const write=()=>{try{
   localStorage.setItem(saveKey,JSON.stringify({id:track?.id,queue,order,repeat,shuffle,position:restore?.position??audio.currentTime,volume:audio.volume}));
   lastPersist=Date.now();
  }catch{}};
  if(!navigator.locks||releaseLock)write();
  else if(!wanted&&!periodic){
   const rev=revision;
   // Capture prior local completions before registering this save; otherwise
   // a pause followed by relink could lose the repaired paused position.
   const prior=[...settling];
   const save=Promise.all(prior).then(()=>{
    if(wanted||rev!==revision)return;
    return navigator.locks.request('coast-records-audio',{ifAvailable:true},lock=>{if(lock&&!wanted&&rev===revision)write();});
   });
   return settle(save);
  }
 }
 function unlock(){
  if(releaseLock){
   const done=releaseLock;
   releaseLock=null;
   // Resolving the callback is not the same as the browser releasing its lock.
   if(lockLifetime)settle(lockLifetime);
   done();
  }
 }
 const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('coast-records-playback'):null;
 // Web Locks is authoritative where available. BroadcastChannel alone is
 // best-effort coordination on browsers without Web Locks.
 if(channel)channel.onmessage=e=>{
   if(!navigator.locks&&e.data==='playing')pause();
   if(e.data?.removed&&tracks.some(t=>!t.builtin&&t.id===e.data.removed))forget(e.data.removed);
 };
 async function acquire(){
  if(!navigator.locks||releaseLock)return true;
  // All short claims are registered synchronously before the next play.
  // The playback claim itself is still strictly ifAvailable across tabs.
  while(settling.size)await Promise.all([...settling]);
  if(!wanted)return false;
  if(releaseLock)return true;
  if(!lockRequest){
   lockRequest=new Promise((resolve,reject)=>{
    const lifetime=navigator.locks.request('coast-records-audio',{ifAvailable:true},lock=>{
     if(!lock||!wanted){resolve(false);return;}
     return new Promise(done=>{releaseLock=done;resolve(true);});
    });
    lockLifetime=lifetime;
    void lifetime.catch(reject);
   }).finally(()=>{lockRequest=null;});
  }
  return lockRequest;
 }
 function pause(){const owned=!!releaseLock||(!navigator.locks&&wanted);revision++;wanted=false;pending=null;audio.pause();if(owned)persist();unlock();emit();}
 for(const name of ['playing','pause','waiting','timeupdate','loadedmetadata','durationchange','seeked','ended','error'])audio.addEventListener(name,()=>{
  if(name==='loadedmetadata'&&restore&&audio.currentSrc===restore.url){
   const position=restore.position;restore=null;
   if(Number.isFinite(audio.duration))audio.currentTime=Math.min(position,audio.duration);
  }
  if(name==='error'&&track&&audio.error){error=audio.error.message||'无法解码音频';wanted=false;pending=null;revision++;if(releaseLock)persist();unlock();}
  if(name==='pause'&&audio.paused&&!audio.ended&&pending===null&&wanted){wanted=false;revision++;persist();unlock();}
  if(name==='playing'&&wanted&&!audio.paused&&!navigator.locks)channel?.postMessage('playing');
  if(name==='ended'&&audio.ended&&wanted){
   if(repeat==='one'||repeat==='all'&&queue.length===1){audio.currentTime=0;void play().catch(()=>{});return;}
   if(repeat==='all'||queue.indexOf(track?.id)<queue.length-1){void step(1).catch(()=>{});return;}
   wanted=false;pending=null;revision++;persist();unlock();
  }
  if(wanted&&(releaseLock||!navigator.locks))persist(name==='timeupdate');
  emit();
 });
 function select(id,position=0){
  const next=tracks.find(t=>t.id===id);if(!next)throw Error('曲目不存在');
  audio.pause();error='';track=next;
  if(url)URL.revokeObjectURL(url);
  url=next.blob?URL.createObjectURL(next.blob):null;
  if(url)audio.src=url;
  else{audio.removeAttribute('src');audio.load();}
  restore=position>0?{url,position}:null;
  if(globalThis.navigator?.mediaSession&&typeof MediaMetadata==='function')navigator.mediaSession.metadata=new MediaMetadata({title:next.title,artist:next.artist||''});
  emit();
 }
 async function play(id,newQueue=null,signal){
  signal?.throwIfAborted();
  const rev=++revision;wanted=true;pending=rev;error='';
  const stop=()=>{if(rev===revision)pause();};
  signal?.addEventListener('abort',stop,{once:true});
  try{
   await ready;
   if(rev!==revision||!wanted)return;
   const acquired=await acquire();
   if(rev!==revision||!wanted)return;
   if(!acquired)throw Error('另一标签页正在播放');
   const next=tracks.find(t=>t.id===(id||track?.id||queue[0]));
   if(!next)throw Error('曲目不存在');
   // A reference must resolve the current file on every explicit play.
   // An old object URL can outlive an edited or replaced original.
   if(next.handle){
     let file;
     try{file=await next.handle.getFile();}catch{throw Error('无法访问原件，请在唱片柜重新定位');}
     if(rev!==revision||!wanted)return;
     const changed=!next.blob||next.blob.size!==file.size||next.blob.lastModified!==file.lastModified;
     next.blob=file;
     if(changed&&track===next&&url&&!newQueue)select(next.id,restore?.position??audio.currentTime);
   }
   if(!next.blob)throw Error('缺少音频，请在唱片柜重新定位');
   if(newQueue)setQueue(newQueue,id);else if(id&&!queue.includes(id))setQueue(tracks.map(t=>t.id),id);
   if(track===next&&!url)select(next.id,restore?.position);
   if(id&&(id!==track?.id||newQueue))select(id);
   if(!track&&queue.length)select(queue[0]);
   if(!track)throw Error('请先导入音频');
   await audio.play();
   if(rev!==revision||!wanted)return;
   pending=null;persist();emit();
  }catch(e){
   if(rev!==revision)return;
   wanted=false;pending=null;audio.pause();if(releaseLock)persist();unlock();error=e.message;emit();throw e;
  }finally{signal?.removeEventListener('abort',stop);}
 }
 async function step(delta,signal){
  let i=queue.indexOf(track?.id)+delta;
  if(repeat==='all'&&queue.length)i=(i+queue.length)%queue.length;
  if(i<0||i>=queue.length)return false;
  if(queue[i]===track?.id)audio.currentTime=0;
  await play(queue[i],null,signal);return true;
 }
 // Merge into the latest IndexedDB row, so editing a title cannot erase a review from another tab.
 async function edit(id,change){
   const db=await database();
   let next;
   try{await new Promise((resolve,reject)=>{
     const tx=db.transaction('tracks','readwrite'),store=tx.objectStore('tracks'),read=store.get(id);
     read.onsuccess=()=>{
       if(!read.result){tx.abort();return;}
       next=revised({...read.result,...change(read.result),edited:true});
       if(next.handle)delete next.blob;
       store.put(next);
     };
     tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('曲目不存在'));
   });}finally{db.close();}
   tracks=tracks.map(t=>t.id===id?next:t);
   if(track?.id===id){
     track=next;
     if(navigator.mediaSession&&typeof MediaMetadata==='function')navigator.mediaSession.metadata=new MediaMetadata({title:next.title,artist:next.artist||''});
   }
   emit();
 }
 async function importFiles(files,handles=null){
   await ready;
   if(!handles)await checkSpace([...files]);
   const rows=[];
   for(const [i,file] of [...files].entries()){
     const info=await inspectAudio(file);
     rows.push(revised({id:crypto.randomUUID(),...info,version:'local',lyrics_kind:'none',lyrics:[],
       ...(handles?{handle:handles[i]}:{blob:file})}));
   }
   if(!rows.length)return;
   await transaction('readwrite',store=>rows.map(t=>store.add(t)).at(-1));
   tracks.push(...rows);emit();return rows[0].id;
 }
 const ready=transaction('readonly',s=>s.getAll()).then(async rows=>{
  tracks=rows;try{tracks=await builtins(rows);}catch(e){error=e.message;}queue=(Array.isArray(saved.queue)?saved.queue:[]).filter(id=>tracks.some(t=>t.id===id));
  if(!queue.length)queue=tracks.map(t=>t.id);
  order=Array.isArray(saved.order)&&saved.order.length===queue.length&&new Set(saved.order).size===queue.length&&saved.order.every(id=>queue.includes(id))?saved.order:[...queue];
  playlists=await transaction('readonly',s=>s.getAll(),'playlists');
  if(Number.isFinite(saved.volume))audio.volume=Math.min(1,Math.max(0,saved.volume));
  if(queue.includes(saved.id))select(saved.id,saved.position||0);else if(queue.length)select(queue[0]);emit();
 }).catch(e=>{error=e.message;emit();});
 globalThis.addEventListener?.('pagehide',()=>{if(releaseLock||(!navigator.locks&&wanted))persist();});
 async function library(){
   await ready;
   const rows=await transaction('readonly',s=>s.getAll());
   const lists=await transaction('readonly',s=>s.getAll(),'playlists');
   const settings={queue:[...queue],current:track?.id||null,position_ms:Math.round((restore?.position??audio.currentTime)*1000),
     repeat,shuffle,sky:currentSky(),volume:audio.volume,sidebar:localStorage.getItem('coast.records.sidebar')!=='hidden',seen:localStorage.getItem('coast.records.seen')==='yes'};
   return {tracks:rows,playlists:lists,settings};
 }
 async function restoreLibrary(data,commit=false,stillHere=()=>true){
   const current=await library(),plan=await planRestore(current,data);
   plan.rows=plan.rows.map(revised);
   const summary={scope:'device_music',count:plan.rows.length,missing:plan.missing,lists:data.playlists.length};
   if(!commit)return summary;
   async function write(lock){
     if(!lock||wanted||!stillHere())throw Error('请先停止播放并留在归档页');
     const db=await database();
     try{await new Promise((resolve,reject)=>{
       const tx=db.transaction(['tracks','playlists'],'readwrite');
       const store=tx.objectStore('tracks'),lists=tx.objectStore('playlists');
       const read=store.getAll(),readLists=lists.getAll();
       // Read both stores in the same write transaction. Revision tokens
       // distinguish media replacement even when JSON.stringify(Blob) is {}.
       readLists.onsuccess=()=>{
         if(!stillHere()||wanted||JSON.stringify(read.result)!==JSON.stringify(current.tracks)||
            JSON.stringify(readLists.result)!==JSON.stringify(current.playlists)){tx.abort();return;}
         for(const row of plan.rows)store.put(row);
         for(const item of plan.lists)lists.add(item);
       };
       tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('曲库已变化，请重新预览'));
     });}finally{db.close();}
     tracks=[...current.tracks.filter(t=>!plan.rows.some(x=>x.id===t.id)),...plan.rows];
     playlists=[...current.playlists,...plan.lists];
     const v=data.settings;
     shuffle=v.shuffle;repeat=v.repeat;audio.volume=v.volume;
     queue=v.queue.length?[...v.queue]:tracks.map(t=>t.id);order=[...queue];
     if(queue.length)select(v.current||queue[0],v.position_ms/1000);
     if(v.sky)saveSky(v.sky);
     localStorage.setItem('coast.records.sidebar',v.sidebar?'shown':'hidden');
     localStorage.setItem('coast.records.seen',v.seen?'yes':'no');
     localStorage.setItem(saveKey,JSON.stringify({queue,order,shuffle,repeat,id:track?.id,volume:audio.volume,position:v.position_ms/1000}));
     emit();return summary;
   }
   return navigator.locks?navigator.locks.request('coast-records-audio',{ifAvailable:true},write):write(true);
 }
 function forget(id){
   const current=track?.id===id;
   if(current)pause();
   tracks=tracks.filter(t=>t.id!==id);
   playlists=playlists.map(p=>({...p,track_ids:p.track_ids.filter(k=>k!==id)}));
   order=order.filter(k=>k!==id);queue=queue.filter(k=>k!==id);
   if(!queue.length)setQueue(tracks.map(t=>t.id));
   if(current){
     if(queue.length)select(queue[0]);
     else{if(url)URL.revokeObjectURL(url);url=null;track=null;audio.removeAttribute('src');audio.load();}
   }
   // Discard only the removed id from the last owner's state. Passive tabs
   // must not replace a different tab's saved progress or play order.
   try{
     const state=JSON.parse(localStorage.getItem(saveKey)||'{}');
     for(const k of ['queue','order'])if(Array.isArray(state[k]))state[k]=state[k].filter(x=>x!==id);
     if(state.id===id){state.id=state.queue?.[0];state.position=0;}
     localStorage.setItem(saveKey,JSON.stringify(state));
   }catch{}
   emit();
 }
 async function deleteTrack(id){
   await ready;
   if(!tracks.some(t=>t.id===id&&!t.builtin))throw Error('请选择本地导入的曲目');
   const db=await database();
   try{await new Promise((resolve,reject)=>{
     const tx=db.transaction(['tracks','playlists'],'readwrite');
     const store=tx.objectStore('tracks'),lists=tx.objectStore('playlists');
     const row=store.get(id);
     row.onsuccess=()=>{
       if(!row.result||row.result.builtin){tx.abort();return;}
       store.delete(id);
       const read=lists.getAll();
       read.onsuccess=()=>{for(const p of read.result)if(p.track_ids.includes(id))lists.put({...p,track_ids:p.track_ids.filter(k=>k!==id)});};
     };
     tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('未删除，请刷新后确认'));
   });}finally{db.close();}
   // Only our IndexedDB row is removed. Never call remove() on the file handle.
   forget(id);channel?.postMessage({removed:id});
 }
 const api={ready,deleteTrack,snapshot,library,restoreLibrary,
 track(id){const t=tracks.find(x=>x.id===id);if(t){const {blob,cover,handle,_revision,...info}=t;return info;}},
 cover(id=track?.id){const row=tracks.find(t=>t.id===id);return row?.cover || null;},
 subscribe(f){listeners.add(f);f(snapshot());return()=>listeners.delete(f);},list:()=>tracks.map(({blob,cover,handle,_revision,...t})=>({...t,has_cover:!!cover,source:handle?'reference':t.builtin?'builtin':blob?'copy':'missing'})),error:()=>error,
 playlists:()=>playlists.map(x=>({...x,track_ids:[...x.track_ids]})),
 async savePlaylist(id,name,ids){await ready;name=String(name).trim();if(!name||name.length>100)throw Error('歌单名称需为1–100字');if(id&&!playlists.some(x=>x.id===id))throw Error('歌单不存在');const track_ids=[...new Set(ids)];if(track_ids.some(k=>!tracks.some(t=>t.id===k)))throw Error('歌单含有不存在的曲目');const next={id:id||crypto.randomUUID(),name,track_ids};await transaction('readwrite',s=>s.put(next),'playlists');playlists=[...playlists.filter(x=>x.id!==next.id),next];emit();return {...next,track_ids:[...track_ids]};},
 async deletePlaylist(id){await ready;await transaction('readwrite',s=>s.delete(id),'playlists');playlists=playlists.filter(x=>x.id!==id);emit();},
 async playPlaylist(id,signal){await ready;const item=playlists.find(x=>x.id===id);if(!item?.track_ids.length)throw Error('歌单没有可播放曲目');return play(item.track_ids[0],item.track_ids,signal);},
 playLibrary(id,signal){return play(id,tracks.map(t=>t.id),signal);},
 seeking:()=>audio.seeking,
 queue:()=>[...queue],
 cycleMode(){
   if(shuffle){shuffle=false;repeat='all';setQueue(order,track?.id);}
   else if(repeat==='all')repeat='one';
   else if(repeat==='one')repeat='off';
   else {shuffle=true;setQueue(order,track?.id);}
   persist();emit();
 },
 dequeue(id){
   if(id===track?.id)return;
   queue=queue.filter(k=>k!==id);order=order.filter(k=>k!==id);persist();emit();
 },
 importFiles,
 async relink(id,file,handle=null){
   const t=tracks.find(t=>t.id===id);
   if(!t||t.builtin)throw Error('请选择本地曲目');
   const {duration_ms}=await inspectAudio(file);
   if(!handle)await checkSpace([file]);
   await edit(id,()=>({duration_ms,handle,blob:file}));
   if(track?.id===id){const pos=audio.currentTime||restore?.position;pause();select(id,pos);await persist();}
 },
 async setCover(id,cover,crop=null){
   await inspectCover(cover);await checkSpace([cover]);await edit(id,()=>({cover,crop}));
 },
 favorite(id){return edit(id,t=>({favorite:!t.favorite}));},
 async metadata(id,title,artist){
   title=title.trim();if(!title||title.length>200||artist.length>200)throw Error('请填写曲名，曲名与艺人最多各 200 字');
   await edit(id,()=>({title,artist:artist.trim()}));
 },
 shuffle(value){shuffle=!!value;setQueue(order,track?.id);persist();emit();},
 repeat(value){if(['one','all','off'].includes(value)){repeat=value;persist();emit();}},
 async setLyrics(id,text){
   if(text.length>1000000||text.includes('\0'))throw Error('歌词文本无效或过长');
   const lyrics=parseLrc(text);
   await edit(id,()=>({lyrics_kind:lyrics.length?'timed':text.trim()?'plain':'none',lyrics,lyrics_text:text}));
 },
 async addReview(id,body,model=null){await ready;const t=tracks.find(x=>x.id===id);if(!t)throw Error('曲目不存在');body=String(body).trim();if(!body||body.length>4000)throw Error('曲评需为1–4000字');const review={id:crypto.randomUUID(),track_id:id,author:model?'model':'owner',model_version:model,created_at:new Date().toISOString(),body};await edit(id,row=>({reviews:[...(row.reviews||[]),review]}));return review;},
 play,pause,seek(ms){if(track&&Number.isFinite(audio.duration)){audio.currentTime=Math.min(audio.duration,Math.max(0,ms/1000));persist();}},step,volume(v){audio.volume=Math.min(1,Math.max(0,v));persist();emit();}};
 if(navigator.mediaSession)for(const [action,handler] of Object.entries({play:()=>play().catch(()=>{}),pause:api.pause,previoustrack:()=>step(-1).catch(()=>{}),nexttrack:()=>step(1).catch(()=>{}),seekto:e=>api.seek(e.seekTime*1000)}))try{navigator.mediaSession.setActionHandler(action,handler);}catch{}
 return api;
}
let instance;
export function recordsPlayer(){return instance??=createRecordsPlayer();}

// Synchronous and detached. Sending a chat never starts or connects a player.
export function capturePlayback(settings){
 if(!instance||!settings?.reality_enabled||!settings.reality_fields?.includes('playback'))return null;
 const s=instance.snapshot();
 if(!s.track_id||!s.duration_ms||!['playing','paused','buffering','ended'].includes(s.state))return null;
 const clip=v=>String(v||'').slice(0,161);
 const lyrics=s.lyrics&&Object.fromEntries(Object.entries(s.lyrics).map(([k,line])=>[k,line?{at_ms:line.at_ms,text:clip(line.text)}:null]));
 return {playback:{schema:1,source:'web',title:clip(s.title),version:clip(s.version),state:s.state,
  position_ms:s.position_ms,duration_ms:s.duration_ms,captured_at_ms:s.captured_at_ms,lyrics_kind:s.lyrics_kind,lyrics}};
}
