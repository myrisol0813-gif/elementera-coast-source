import {recordSkies,currentSky,saveSky} from '../records-contract.js';
import {lyricsText,stampLine,readLyrics,inspectCover} from '../records-media.js';
import {recordsPlayer} from '../records-player.js';
import {recordIcon,modeNames,recordTitle,paintLyrics,frameCover,modelFavorites,bindCrop} from '../records-ui.js';
import {escapeHtml as e} from '../../core/dom.js';

const states={playing:'正在播放',paused:'已暂停',buffering:'缓冲中',ended:'已播完',error:'播放失败',idle:'待机'};
const time=ms=>ms==null?'–:––':Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0');
const button=(action,label,id='',icon='',props='')=>`<button type="button" data-action="daily:record-${action}" data-id="${e(id)}" aria-label="${e(label)}" ${props}>${icon?recordIcon(icon):e(label)}</button>`;
const back=label=>`<button type="button" data-action="router:back">${label}</button>`;
const disc=id=>`<span class="rp-disc" data-art="${e(id)}"></span>`;
const heart=t=>button('favorite',t.favorite?'取消收藏':'收藏',t.id,'favorite','aria-pressed="'+!!t.favorite+'"');
const reviews=t=>button('reviews','曲评 · '+t.title,t.id,'review');
const matches=(t,q)=>[t.title,t.artist,...(t.reviews||[]).map(r=>r.body)].some(x=>x?.toLowerCase().includes(q.trim().toLowerCase()));
const keys=()=>`<div class="rp-keys">
  <div class="rp-seek"><time></time><input id="records-seek" type="range" aria-label="播放进度" min="0" max="1" value="0"><time></time></div>
  <div class="rp-controls">${button('mode','顺序播放','','off')}${button('prev','上一首','','prev')}${button('toggle','播放','','play')}${button('next','下一首','','next')}${button('queue','当前播放','','queue')}</div>
</div>`;
function song(t,action,tools='',note=''){
  return `<div class="rp-song" data-song="${e(t.id)}">
    <button type="button" class="rp-track" data-action="daily:record-${action}" data-id="${e(t.id)}">
      ${disc(t.id)}<span><b>${e(t.title)}</b><small>${e([t.artist,t.source==='missing'?'原件缺失':time(t.duration_ms),note].filter(Boolean).join(' · '))}</small></span>
    </button>${tools}
  </div>`;
}
export function createDailyRecordsView({router,toast,getRoot}){
  let records,ready=false,query='',model=false,adding=false,selection=null;
  const edits=new Map(),urls=new Map();
  const current=()=>router.current()?.params||{};
  const page=()=>current().page||'home';
  const field=id=>getRoot().querySelector('#records-'+id);
  const editKey=(id,name)=>id+'/'+name;
  const value=(id,name,initial='')=>e(edits.get(editKey(id,name))??initial);
  const open=(page,id)=>router.open('records',{page,id});
  function clean(){
    for(const url of urls.values())URL.revokeObjectURL(url);
    urls.clear();
  }
  router.subscribe?.(({previous,current})=>{
    if(previous?.params?.page==='crop'&&current?.params?.page!=='crop')selection=null;
    if(current?.name!=='records'){clean();edits.clear();query='';adding=false;}
  });
  function urlOf(blob){
    if(typeof blob==='string')return blob;
    if(!urls.has(blob))urls.set(blob,URL.createObjectURL(blob));
    return urls.get(blob);
  }
  function showArt(el,id){
    if(el.dataset.loaded===id)return;
    el.dataset.loaded=id;
    const cover=records.cover(id);
    el.replaceChildren();
    if(!cover)return;
    const img=new Image();img.alt='';img.loading='lazy';img.src=urlOf(cover);
    img.onerror=()=>img.remove();
    frameCover(img,records.track(id)?.crop);el.append(img);
  }
  function update(s){
    if(router.current()?.name!=='records')return;
    const root=getRoot();
    if(!root?.querySelector('.rp-view'))return;
    const $=sel=>root.querySelector(sel);
    const t=records.track(s.track_id),playing=['playing','buffering'].includes(s.state);
    const title=$('[data-now-title]');
    if(title)recordTitle(title,s.title||'尚未选曲');
    const artist=$('[data-now-artist]');
    if(artist)artist.textContent=t?.artist||'';
    const status=$('[data-now-status]');
    if(status)status.textContent=states[s.state];
    const message=$('.rp-error');
    if(message)message.textContent=records.error();
    const art=$('[data-now] .rp-disc');
    if(art){
      showArt(art,s.track_id||'');
      art.classList.toggle('is-turning',s.state==='playing');
    }
    const box=$('.rp-lyrics');
    if(box)paintLyrics(box,t,s.position_ms||0);
    const full=$('.rp-full-actions');
    if(full&&t){
      const signature=[t.id,t.favorite,t.reviews?.length].join('/');
      if(full.dataset.signature!==signature){
        full.dataset.signature=signature;
        full.innerHTML=heart(t)+reviews(t)+'<span>曲评 '+(t.reviews?.length||0)+'</span>';
      }
    }
    const seek=field('seek');
    if(seek){
      if(!seek.matches(':active')){
        seek.disabled=!(s.duration_ms>0);seek.max=s.duration_ms||1;seek.value=s.position_ms||0;
        seek.oninput();seek.nextElementSibling.textContent=time(s.duration_ms);
      }
      const mode=s.shuffle?'shuffle':s.repeat;
      for(const [key,icon,label] of [['mode',mode,modeNames[mode]],['toggle',playing?'pause':'play',playing?'暂停':'播放']]){
        const node=$('[data-action="daily:record-'+key+'"]');
        if(node.dataset.icon!==icon){node.innerHTML=recordIcon(icon);node.dataset.icon=icon;node.setAttribute('aria-label',label);}
      }
      $('[data-action="daily:record-prev"]').disabled=s.queue_index<=0&&s.repeat!=='all';
      $('[data-action="daily:record-next"]').disabled=s.queue_index>=s.queue_size-1&&s.repeat!=='all';
    }
    if(page()==='queue'){
      for(const btn of root.querySelectorAll('[data-action="daily:record-dequeue"]'))btn.disabled=btn.dataset.id===s.track_id;
    }
    const shown=$('[data-song][aria-current]');
    if(shown?.dataset.song!==s.track_id){
      shown?.removeAttribute('aria-current');
      $('[data-song="'+s.track_id+'"]')?.setAttribute('aria-current','true');
    }
  }
  function setSky(panel){
    const id=currentSky(),[,top,low,glow,light]=recordSkies[id];
    for(const [name,value] of Object.entries({top,low,glow,light}))panel.style.setProperty('--rp-'+name,value);
    for(const option of panel.querySelectorAll('[data-sky]'))option.setAttribute('aria-pressed',String(option.dataset.sky===id));
  }
  function afterRender(root){
    const panel=root.querySelector('.rp-full')?.closest('.rp-full-page');
    if(panel){
      setSky(panel);
      const dialog=panel.querySelector('.rp-skies');
      dialog.onclick=ev=>{
        const choice=ev.target.closest('[data-sky]');
        if(choice){saveSky(choice.dataset.sky);setSky(panel);dialog.close();}
        else if(ev.target===dialog)dialog.close();
      };
    }
    const params=current(),id=params.id;
    const seek=field('seek');
    if(seek){
      seek.oninput=()=>{
        seek.previousElementSibling.textContent=time(+seek.value);
        seek.style.setProperty('--played',100*seek.value/seek.max+'%');
      };
      seek.onchange=()=>records.seek(+seek.value);
    }
    const search=field('query');
    if(search)search.oninput=()=>{
      query=search.value;
      let count=0;
      for(const row of root.querySelectorAll('[data-song]')){
        row.hidden=!matches(records.track(row.dataset.song),query);
        if(!row.hidden)count++;
      }
      root.querySelector('.rp-empty').hidden=count>0;
    };
    search?.oninput();
    const volume=field('volume');
    if(volume)volume.oninput=()=>records.volume(+volume.value);
    for(const node of root.querySelectorAll('[data-edit]')){
      node.oninput=()=>edits.set(editKey(id,node.dataset.edit),node.value);
    }
    if(params.page==='crop'&&selection)selection.crop=bindCrop(field('frame'),field('zoom'),urlOf(selection.file),selection.crop);
    for(const el of root.querySelectorAll('[data-art]'))if(el.dataset.art)showArt(el,el.dataset.art);
    update(records.snapshot());
    if(params.page==='queue')root.querySelector('[data-song][aria-current]')?.scrollIntoView({block:'nearest'});
  }

  function home(tracks){
    const lists=records.playlists(),fav=tracks.filter(t=>model?modelFavorites(t).length:t.favorite);
    return `<section class="rp-hero">
      <button type="button" class="rp-track" data-now data-action="daily:record-full" aria-label="全屏播放">
        ${disc('')}<span><small data-now-status></small><b data-now-title></b><small data-now-artist></small></span>${recordIcon('expand')}
      </button>${keys()}
    </section>
    <section><div class="rp-heading"><h2>歌单</h2>${button('playlist-new','新建歌单')}</div>
    ${lists.map(p=>`<div class="rp-song">
      <button type="button" class="rp-track" data-action="daily:record-playlist-select" data-id="${e(p.id)}">
        ${recordIcon('queue')}<span><b>${e(p.name)}</b><small>${p.track_ids.length} 首</small></span>
      </button>${button('playlist-play','播放歌单 · '+p.name,p.id,'play',p.track_ids.length?'':'disabled')}
    </div>`).join('')||'<p>把常听的歌放在一起。</p>'}</section>
    <section><div class="rp-heading"><h2>收藏</h2><div class="rp-switch">
      ${button('collection','我的','owner','','aria-pressed="'+!model+'"')}${button('collection','模型','model','','aria-pressed="'+model+'"')}
    </div></div>
    ${fav.map(t=>song(t,'start',heart(t)+reviews(t),model?modelFavorites(t).join(' · '):'')).join('')||
      '<p>'+(model?'模型在曲评末行写下 #收藏 后，歌曲会出现在这里。':'轻点歌曲旁的爱心收藏。')+'</p>'}</section>
    <button type="button" class="rp-manage" data-action="daily:record-manage">${recordIcon('library')}<b>歌曲管理</b><small>${tracks.length} 首</small>${recordIcon('forward')}</button>`;
  }
  function edit(t){
    return `<div class="rp-editor">
      <div class="rp-row">${disc(t.id)}${button('cover',t.has_cover?'更换封面':'上传封面')}${button('play','播放此曲',t.id,'play')}</div>
      <label>曲名<input id="records-title" data-edit="title" maxlength="200" value="${value(t.id,'title',t.title)}"></label>
      <label>艺人<input id="records-artist" data-edit="artist" maxlength="200" value="${value(t.id,'artist',t.artist)}"></label>
      ${button('metadata','保存信息','','','class="rp-primary"')}
      <div class="rp-heading"><h2>歌词</h2>${button('text','导入 LRC / TXT')}</div>
      <textarea id="records-lyrics" data-edit="lyrics" maxlength="1000000" aria-label="歌词" rows="7" placeholder="歌词或纯文本">${value(t.id,'lyrics',lyricsText(t))}</textarea>
      <div class="rp-row">${button('stamp','本行对齐当前时间')}${button('lyrics','保存歌词','','','class="rp-primary"')}</div>
      ${t.builtin?'':`<p>${({reference:'本地引用',copy:'本地副本',missing:'原件缺失'})[t.source]}</p>
        <div class="rp-row">${button('relink','重新定位音频')}${button('delete','删除曲目',t.id,'','class="rp-danger"')}</div>`}
    </div>`;
  }
  function playlist(list,tracks){
    const ids=list.track_ids;
    return `<div class="rp-editor">
      <input id="records-playlist-name" data-edit="name" aria-label="歌单名称" maxlength="100" value="${value(list.id,'name',list.name)}">
      <div class="rp-row">${button('playlist-rename','保存名称')}${button('adding',adding?'完成添加':'添加歌曲')}${button('playlist-delete','删除歌单',list.id,'','class="rp-danger"')}</div>
    </div>`+(adding?tracks.map(t=>song(t,'start',button('playlist-add','加入歌单',t.id,ids.includes(t.id)?'check':'add',ids.includes(t.id)?'disabled':''))):
      ids.map((id,i)=>song(tracks.find(t=>t.id===id),'start',
        button('playlist-up','上移',id,'up',i?'':'disabled')+button('playlist-down','下移',id,'down',i===ids.length-1?'disabled':'')+button('playlist-remove','从歌单移除',id,'remove')))).join('');
  }
  function recordsView({page='home',id}={}){
    const settings=`<div class="rp-editor">
      <button data-action="shell:records-open">打开光碟机</button>
      <button data-action="shell:records-sidebar">侧栏显示 · ${localStorage.getItem('coast.records.sidebar')==='hidden'?'关闭':'开启'}</button>
      <label>音量<input id="records-volume" type="range" min="0" max="1" step="0.01" value="${records?.snapshot().volume??1}"></label>
      <p>私人曲库保存在本机浏览器中。清除站点数据会移除本机歌曲，请先备份。</p>
      ${button('storage','查看空间与持久保存权限')}</div>`;
    if(typeof Audio!=='function'||typeof indexedDB==='undefined')return {title:'唱片机',className:'rp-panel',body:settings+'<p>当前环境不支持本机音频存储或播放。</p>'};
    if(!records){
      records=recordsPlayer();records.subscribe(update);
      records.ready.then(()=>{ready=true;if(router.current()?.name==='records')void router.refresh();});
    }
    clean();
    const tracks=records.list(),t=tracks.find(t=>t.id===id);
    const names={home:'唱片机',full:'光碟机',queue:'当前播放',manage:'歌曲管理',edit:'曲目信息',crop:'取景',list:'编辑歌单',reviews:'曲评',settings:'唱片机设置'};
    let body='',footer='';
    if(!ready)body='<p>正在读取曲库…</p>';
    else if(page==='home')body=home(tracks);
    else if(page==='settings')body=settings;
    else if(page==='full')body=`<div class="rp-full">
      <div class="rp-title"><b data-now-title></b><small data-now-artist></small></div>
      <div class="rp-cover" data-now>${disc('')}</div><div class="rp-lyrics"></div>
      <div class="rp-full-actions"></div>${keys()}
      <dialog class="rp-skies" aria-label="播放背景">
        <h2>播放背景</h2>
        ${Object.entries(recordSkies).map(([id,[label,top,low,glow]])=>`<button type="button" data-sky="${id}">
          <i style="background:linear-gradient(145deg,${glow},${top} 40%,${low})"></i>${label}</button>`).join('')}
        <form method="dialog"><button>关闭</button></form>
      </dialog>
    </div>`;
    else if(page==='manage')body=`<div class="rp-editor"><div class="rp-row">
      ${button('import','导入歌曲','','','class="rp-primary"')}${window.showOpenFilePicker?button('reference','引用原件'):''}
      </div><input id="records-query" type="search" placeholder="搜索歌名、艺人或曲评" aria-label="搜索歌曲" value="${e(query)}"></div>
      ${tracks.map(t=>song(t,'start',heart(t)+reviews(t)+button('select','编辑 · '+t.title,t.id,'edit'))).join('')}
      <p class="rp-empty" hidden>没有匹配的歌曲</p>`;
    else if(page==='queue')body=`<div class="rp-queue-now" data-now>
        ${disc('')}<div><b data-now-title></b><small data-now-artist></small></div>
      </div><section class="rp-stack"><div class="rp-heading"><h2>队列 · ${records.queue().length}</h2>${back('收起')}</div>
      <div class="rp-queue-list">${records.queue().map(id=>{
      const track=tracks.find(t=>t.id===id);
      return song(track,'jump',reviews(track)+button('dequeue','移出队列',id,'remove',id===records.snapshot().track_id?'disabled':''));
    }).join('')}</div></section>`;
    else if(page==='edit'&&t)body=edit(t);
    else if(page==='list')body=playlist(records.playlists().find(x=>x.id===id),tracks);
    else if(page==='reviews'&&t)body=`<div class="rp-editor"><h2>${e(t.title)}</h2>
      <textarea id="records-review" data-edit="review" aria-label="曲评" rows="3" maxlength="4000" placeholder="写曲评">${value(id,'review')}</textarea>
      ${button('review','保存曲评','','','class="rp-primary"')}
      ${[...(t.reviews||[])].reverse().map(r=>`<article><small>${e(r.model_version||(r.author==='owner'?'我':r.author))} · ${e(r.created_at.slice(0,10))}</small><p>${e(r.body)}</p></article>`).join('')||'<p>还没有曲评</p>'}</div>`;
    else if(page==='crop'&&selection?.id===id)body=`<div class="rp-crop"><h2>拖动图片选择封面</h2>
      <div id="records-frame" tabindex="0" aria-label="封面取景框"><img alt="" draggable="false"></div>
      <input type="range" id="records-zoom" min="1" max="4" step=".01" value="1" aria-label="缩放封面">
      <div class="rp-row">${back('取消')}${button('commit','确认封面',id,'','class="rp-primary"')}</div></div>`;
    if(ready&&['list','edit','manage'].includes(page))footer='<footer class="rp-footer">'+keys()+'</footer>';
    return {title:names[page],subtitle:page==='home'?'小组件':'',className:'rp-panel rp-'+page+'-page',
      headerAction:page==='home'?button('settings','唱片机设置','','settings'):page==='full'?button('sky','背景'):'',
      body:'<div class="rp-view"><div class="rp-error" role="status"></div>'+body+'</div>',footer,afterRender};
  }
  async function recordAction(name,target){
    if(!records)return;
    const params=current(),owner=params.id,id=target.dataset.id,action=name.slice('record-'.length);
    const refresh=()=>router.current()?.name==='records'&&current()===params&&router.refresh();
    const forget=(...names)=>names.forEach(key=>edits.delete(editKey(owner,key)));
    try{
      await records.ready;
      const s=records.snapshot();
      if(['queue','full','settings','manage','reviews'].includes(action))return open(action,id);
      if(action==='sky')return getRoot().querySelector('.rp-skies').showModal();
      if(action==='select')return open('edit',id);
      if(action==='collection')model=id==='model';
      if(action==='mode'){records.cycleMode();const now=records.snapshot();toast(modeNames[now.shuffle?'shuffle':now.repeat]);return;}
      if(action==='toggle'){
        if(['playing','buffering'].includes(s.state))records.pause();else await records.play();
        return;
      }
      if(action==='prev'||action==='next')return await records.step(action==='prev'?-1:1);
      if(action==='play')return await records.playLibrary(id);
      if(action==='start'){
        const tracks=records.list();
        const ids=page()==='list'&&!adding?records.playlists().find(x=>x.id===owner).track_ids:
          tracks.filter(t=>page()==='home'?(model?modelFavorites(t).length:t.favorite):page()!=='manage'||matches(t,query)).map(t=>t.id);
        return await records.play(id,ids);
      }
      if(action==='jump')return await records.play(id);
      if(action==='dequeue')records.dequeue(id);
      if(action==='favorite')await records.favorite(id);
      if(action==='review'){await records.addReview(owner,field('review').value);forget('review');toast('曲评已保存');}
      if(action==='playlist-new'){
        adding=false;
        return open('list',(await records.savePlaylist(null,'新歌单',[])).id);
      }
      if(action==='playlist-select'){adding=false;return open('list',id);}
      if(action==='playlist-play')return await records.playPlaylist(id);
      if(action==='adding')adding=!adding;
      if(action==='playlist-delete'){
        await records.deletePlaylist(owner);forget('name');return router.back();
      }
      if(['playlist-rename','playlist-add','playlist-remove','playlist-up','playlist-down'].includes(action)){
        const item=records.playlists().find(x=>x.id===owner);
        const ids=[...item.track_ids],i=ids.indexOf(id);
        if(action==='playlist-add'&&i<0)ids.push(id);
        if(action==='playlist-remove'&&i>=0)ids.splice(i,1);
        if(['playlist-up','playlist-down'].includes(action)){
          const j=i+(action==='playlist-up'?-1:1);
          if(i>=0&&j>=0&&j<ids.length)[ids[i],ids[j]]=[ids[j],ids[i]];
        }
        const rename=action==='playlist-rename';
        await records.savePlaylist(owner,rename?field('playlist-name').value:item.name,ids);
        if(rename){forget('name');toast('名称已保存');}
      }
      if(action==='metadata'){
        await records.metadata(owner,field('title').value,field('artist').value);
        forget('title','artist');toast('曲目信息已保存');
      }
      if(action==='stamp'){
        if(s.track_id!==owner||!s.duration_ms||s.state==='error')throw Error('请先播放需要校准的曲目');
        const node=field('lyrics');stampLine(node,s.position_ms);node.oninput();return;
      }
      if(action==='lyrics'){
        await records.setLyrics(owner,field('lyrics').value);forget('lyrics');toast('歌词已保存');
      }
      if(action==='delete'){
        await records.deleteTrack(owner);forget('title','artist','lyrics','review');return router.back();
      }
      if(action==='storage'){
        const storage=navigator.storage;
        const kept=await storage?.persisted?.()||await storage?.persist?.();
        const space=await storage?.estimate?.();
        const available=space?.quota?('估计还可用 '+Math.max(0,Math.floor((space.quota-space.usage)/1048576))+' MB。'):'';
        toast(available+(kept?'已获持久存储授权。':'未获持久存储授权，浏览器可能清理资料。')+'仍请另存备份。');return;
      }
      if(action==='commit'&&selection?.id===owner){
        target.disabled=true;
        try{
          await records.setCover(owner,selection.file,{...selection.crop});
          if(current()===params)return router.back();
        }finally{target.disabled=false;}
        return;
      }
      if(['cover','import','reference','relink','text'].includes(action)){
        const link=action==='relink';
        const reference=action==='reference'||(link&&window.showOpenFilePicker&&records.track(owner)?.source==='reference');
        const save=async(files,handles)=>{
          if(!files.length||current()!==params)return;
          if(action==='text'){
            const text=await readLyrics(files[0]);
            if(current()===params){field('lyrics').value=text;field('lyrics').oninput();toast('已读入，请确认后保存歌词');}
            return;
          }
          if(action==='cover'){
            await inspectCover(files[0]);
            if(current()!==params)return;
            selection={id:owner,file:files[0]};
            return open('crop',owner);
          }
          if(link)await records.relink(owner,files[0],handles?.[0]);
          else{await records.importFiles(files,handles);query='';toast('已导入 '+files.length+' 首');}
          await refresh();
        };
        if(reference){
          const handles=await window.showOpenFilePicker({multiple:!link,types:[{description:'音频',accept:{'audio/*':['.mp3','.wav','.m4a','.flac','.ogg','.aac','.opus']}}]});
          await save(await Promise.all(handles.map(h=>h.getFile())),handles);
        }else{
          const input=document.createElement('input');input.type='file';
          input.accept=action==='cover'?'image/png,image/jpeg,image/webp':action==='text'?'.lrc,.txt,text/plain':'audio/*';
          input.multiple=action==='import';
          input.hidden=true;
          getRoot().querySelector('.rp-view').append(input);
          input.oncancel=()=>input.remove();
          input.onchange=()=>{input.remove();return save([...input.files]).catch(e=>toast(e.message));};
          input.click();
        }
        return;
      }
      await refresh();
    }catch(error){if(error.name!=='AbortError')toast(error.message);}
  }
  return {recordsView,recordAction};
}
