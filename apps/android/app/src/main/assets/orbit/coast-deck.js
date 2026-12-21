const recordPaths = {
  off:'M3 6h18M3 12h10M3 18h10m3-8 5 4-5 4z',
  shuffle:'M3 6h2c6 0 7 12 13 12h3m-3-3 3 3-3 3M3 18h2q3 0 5-4M14 9q2-3 4-3h3m-3-3 3 3-3 3',
  all:'M3 11V9a3 3 0 0 1 3-3h15m-3-3 3 3-3 3M21 13v2a3 3 0 0 1-3 3H3m3-3-3 3 3 3',
  one:'M3 11V9a3 3 0 0 1 3-3h15m-3-3 3 3-3 3M21 13v2a3 3 0 0 1-3 3H3m3-3-3 3 3 3M10.5 11 12 10v4',
  prev:'M5 5v14M19 5 8 12l11 7Z',next:'M19 5v14M5 5l11 7-11 7Z',
  play:'M6 4l13 8-13 8Z',pause:'M6 5h3v14H6ZM15 5h3v14h-3Z',
  queue:'M3 5h18M3 11h9M3 17h6m8 0V9l4 1m-4 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  expand:'M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6',back:'M20 12H4m7-7-7 7 7 7'
};
const modeNames={off:'顺序播放',shuffle:'随机播放',all:'列表循环',one:'单曲循环'};
function recordIcon(key){
 const fill=['play','pause','next','prev'].includes(key)?'currentColor':'none';
 return '<svg class="ec-note" viewBox="0 0 24 24" aria-hidden="true"><path d="'+recordPaths[key]+'" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.25" fill="'+fill+'"/></svg>';
}
function musicPanel(){
 const key=(id,label,icon)=>'<button type="button" data-do="record-'+id+'" aria-label="'+label+'">'+recordIcon(icon)+'</button>';
 return `<section class="ec-music" hidden>
   <div class="ec-lyrics"></div>
   <input type="range" class="ec-seek" min="0" max="1" value="0" aria-label="播放进度" disabled>
   <div class="ec-music-controls">
     ${key('mode',modeNames.off,'off')}${key('prev','上一首','prev')}${key('play','播放','play')}${key('next','下一首','next')}${key('queue','当前播放','queue')}
   </div>
 </section>`;
}
function recordTitle(node,title){
 if(node.firstElementChild&&node.textContent===title)return;
 const text=document.createElement('span');text.textContent=title;node.replaceChildren(text);
 const fit=()=>{
   text.getAnimations?.().forEach(a=>a.cancel());
   const distance=text.scrollWidth-node.clientWidth;
   if(distance>1&&!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
     text.animate?.([{transform:'none',offset:.12},{transform:'translateX(-'+distance+'px)',offset:.88}],{duration:Math.max(3500,distance*45),direction:'alternate',iterations:Infinity});
 };
 node._fit?.disconnect();node._fit=new ResizeObserver(fit);node._fit.observe(node);
}
function paintLyrics(box,t,position,error){
 const empty=t?.id==='daisy-bell-electronic-v1'?'纯音乐':'未上传歌词';
 const content=error||(!t?'':t.lyrics_kind==='timed'?t.lyrics:t.lyrics_text||empty);
 if(box._content!==content||box._id!==t?.id){
   box._content=content;box._id=t?.id;box._line=null;
   box.classList.toggle('timed',Array.isArray(content));
   if(Array.isArray(content)){
     const nodes=content.map(l=>{const row=document.createElement('div');row.textContent=l.text;return row;});
     box.replaceChildren(...nodes);
   }else box.textContent=content;
   box.scrollTop=0;
 }
 if(!Array.isArray(content))return;
 let i=-1;
 while(i+1<content.length&&content[i+1].at_ms<=position)i++;
 if(box._line===i)return;
 const smooth=box._line!=null&&!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
 box.children[box._line]?.classList.remove('current');box._line=i;
 const row=box.children[i];row?.classList.add('current');
 const top=row?row.offsetTop-(box.clientHeight-row.offsetHeight)/2:0;
 box.scrollTo({top:Math.max(0,top),behavior:smooth?'smooth':'instant'});
}
function frameCover(img,crop){
 const {x=.5,y=.5,zoom=1}=crop||{};
 img.style.objectPosition=img.style.transformOrigin=(100*x)+'% '+(100*y)+'%';
 img.style.transform='scale('+zoom+')';
}
// All artwork is drawn locally. No remote fonts or media.
export const tracks = [
  { room:'main', title:'主聊天', code:'01', name:'Daybreak', note:'STEREO  /  01', bpm:78, notes:[62,69,73,76,74,69,66,64,59,66,69,74,73,69,64,66] },
  { room:'radio', title:'共通聊天室', code:'02', name:'Airwaves', note:'STEREO  /  02', bpm:92, notes:[57,64,67,71,74,71,67,64,53,60,64,69,72,69,64,60] },
  { room:'lighthouse', title:'MCP 对话区', code:'03', name:'Dusk', note:'STEREO  /  03', bpm:68, notes:[60,67,71,76,79,76,71,67,57,64,67,72,74,72,67,64] }
];
const ink = '#282632';
const cap = 'stroke-linecap="round" stroke-linejoin="round"';
const vec = (box,content,cls='') => '<svg xmlns="http://www.w3.org/2000/svg" class="'+cls+'" viewBox="'+box+'" aria-hidden="true" focusable="false">'+content+'</svg>';
const seq = (n, draw) => Array.from({length:n},(_,i)=>draw(i)).join('');
const stickerArt = [
  "<path fill=\"#f9b051\" stroke=\"#fff5df\" stroke-width=\"6\" stroke-linejoin=\"round\" d=\"M32 6L38 25L58 32L38 39L32 58L26 39L6 32L26 25Z\"/><path fill=\"#f9b051\" stroke=\"#3e3141\" stroke-width=\"2\" stroke-linejoin=\"round\" d=\"M32 6L38 25L58 32L38 39L32 58L26 39L6 32L26 25Z\"/>",
  "<path fill=\"#9793d4\" stroke=\"#fff5df\" stroke-width=\"6\" stroke-linejoin=\"round\" d=\"M49 44A24 24 0 1 1 25 8A25 25 0 0 0 49 44Z\"/><path fill=\"#9793d4\" stroke=\"#3e3141\" stroke-width=\"2\" stroke-linejoin=\"round\" d=\"M49 44A24 24 0 1 1 25 8A25 25 0 0 0 49 44Z\"/>",
  "<path fill=\"#ec8576\" stroke=\"#fff5df\" stroke-width=\"6\" stroke-linejoin=\"round\" d=\"M22 18L51 11V44A8 8 0 1 1 46 37V22L27 27V49A8 8 0 1 1 22 42Z\"/><path fill=\"#ec8576\" stroke=\"#3e3141\" stroke-width=\"2\" stroke-linejoin=\"round\" d=\"M22 18L51 11V44A8 8 0 1 1 46 37V22L27 27V49A8 8 0 1 1 22 42Z\"/>",
  "",
  "<path fill=\"#91c8be\" stroke=\"#fff5df\" stroke-width=\"6\" stroke-linejoin=\"round\" d=\"M33 5L54 24L33 58L10 24ZM33 5V58M10 24H54\"/><path fill=\"#91c8be\" stroke=\"#3e3141\" stroke-width=\"2\" stroke-linejoin=\"round\" d=\"M33 5L54 24L33 58L10 24ZM33 5V58M10 24H54\"/>",
  "<path fill=\"#eda2bb\" stroke=\"#fff5df\" stroke-width=\"6\" stroke-linejoin=\"round\" d=\"M32 20C12 -3 2 21 20 32C-2 49 20 66 32 44C45 66 65 49 44 32C62 20 46 -3 32 20Z\"/><path fill=\"#eda2bb\" stroke=\"#3e3141\" stroke-width=\"2\" stroke-linejoin=\"round\" d=\"M32 20C12 -3 2 21 20 32C-2 49 20 66 32 44C45 66 65 49 44 32C62 20 46 -3 32 20Z\"/>"
];
export function decal(i) { return !stickerArt[i] ? '' : vec('0 0 64 64',stickerArt[i],'ec-decal'); }
// The print and foil travel together. The lens and hub stay fixed.
export function disc(i) {
 const t=tracks[i], id='orbit'+i;
 const [deep,sea,light,sun]=[
   ['#143650','#187387','#8ad9cc','#fa6133'],
   ['#22264f','#534e97','#b9b6fc','#ffd373'],
   ['#5b2936','#b44343','#fb9964','#dc422b']
 ][i];
 const stars=seq(38,k=>{
   const x=24+(k*157)%427, y=98+(k*k*19+19*k)%227;
   if(Math.abs(x-240)<85 && y<300)return '';
   return `<path d="M-1 0L-.18 -.18 0 -1 .18 -.18 1 0 .18 .18 0 1 -.18 .18Z" transform="translate(${x} ${y}) scale(${k%7===0?10:3+k%4})" fill="${k%4===0?sun:deep}"/>`;
 });
 const sky=`<circle cx="349" cy="250" r="52" fill="${sun}"/><path d="M32 285L101 182L195 284L274 212L439 348H25Z" fill="${light}"/><path d="M41 320L158 234L251 324L375 272L451 354H18Z" fill="${sea}"/>`;
 const seaLines=seq(35,k=>`<path d="M${60+k*41%350} ${346+(k*23)%106}q10 -4 ${14+k%14} -2" opacity="${.22+(k%4)*.17}" stroke="${k%6?light:'#fff9d8'}" stroke-width="${1+k%3}" fill="none"/>`);
 return `<span class="ec-spinner">${vec('0 0 480 480',`
 <defs>
  <clipPath id="${id}Mask"><circle cx="240" cy="240" r="223"/></clipPath>
  <path id="${id}Top" d="M29 240a211 211 0 0 1 422 0"/>
  <path id="${id}Bottom" d="M36 240a204 204 0 0 0 408 0"/>
  <pattern id="${id}Dots" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="1.65" fill="${deep}"/></pattern>
 </defs>
 <g fill="${deep}" clip-path="url(#${id}Mask)">
  <circle cx="240" cy="240" r="222" stroke="${deep}" opacity=".7" fill="none" stroke-width="2"/>
  <circle cx="240" cy="240" r="203" stroke="${deep}" opacity=".55" fill="none" stroke-width="1" stroke-dasharray="1 5"/>
  ${stars}${sky}
  <path fill="${light}" d="M0 318q48-30 97 1t104 15q48-13 77-1t100-9q50-26 102-3v160H0Z"/>
  <path fill="url(#${id}Dots)" d="M25 305q54 2 81 26t103-2q60-16 88 19l-4 63H0Z"/>
  <path fill="${sea}" d="M-10 295Q35 338 75 313T180 337Q207 355 242 341T332 349T401 322T495 277V480H0Z"/>
  <path fill="#f5f3d3" d="M53 352q28-58 80-48t83 45q-36-21-64-17 10 2 15 12-23-8-47 2 20-13 12-22-19-16-79 28Zm170 28q43-59 129-18 63 17 114-43-12 71-109 62-88-39-134-1Z"/>
  <path d="M0 387q57-20 79-47t62-20q-24 4-22 17t48 26q40 18 102 5t103 14q51 7 108-49v150H0Z"/>
  <path d="M0 381q83-14 98-44-14 49-98 69ZM188 392q64-24 122-6-48-10-122 6Zm124 14q38-13 86-6-40-1-86 6Z" fill="${light}"/>
  ${seaLines}
  <g text-anchor="middle" font-family="ui-monospace,monospace" font-weight="700">
   <text font-size="10" letter-spacing="2.8"><textPath href="#${id}Top" startOffset="50%">ELEMENTERA COAST　✦　SIGNAL ARCHIVE　/　${t.code}</textPath></text>
   <text x="240" y="128" font-size="44" font-family="Georgia,serif" font-weight="bold" letter-spacing="-1">${t.name}</text>
   <text x="240" y="152" font-size="12" letter-spacing="3.2">${t.note}</text>
   <text font-size="11" fill="#fff9d8" letter-spacing="3"><textPath href="#${id}Bottom" startOffset="50%">✦　ORBIT　·　07 / 11　✦</textPath></text>
  </g>
 </g>
 <circle cx="240" cy="240" r="229" fill="none" stroke="#fff" stroke-opacity=".65" stroke-width="2"/>
 <circle cx="240" cy="240" r="67" fill="#efefe884" stroke="${deep}" stroke-opacity=".45"/>
 <circle cx="240" cy="240" r="61" fill="none" stroke="white" stroke-width="3" opacity=".7"/>`,'ec-print')}</span>`;
}
function cable(mobile) {
 const d=mobile?'M147 878v103c0 119-116 109-116 241q0 87 150 87':'M402 103V81C402-26 601-2 588 84C579 149 498 118 540 69C605-6 817-6 817 143V204';
 const plug=(x,y,a)=>`<g transform="translate(${x} ${y}) rotate(${a})"><rect x="-10" y="-48" width="20" height="53" rx="5" fill="#1d2a33"/><rect x="-15" y="-25" width="30" height="36" rx="5" fill="#192835"/><path d="M-10 -22V9" stroke="#667680" stroke-width="4"/><path d="M-9 -43H9m-18 6H9m-18 6H9" stroke="#101a21" stroke-width="3"/><path d="M-14 -9H14" stroke="#ed7342" stroke-width="4"/></g>`;
 return vec(mobile?'0 0 1000 1900':'0 0 1000 660',`<g fill="none" stroke-linecap="round" stroke-linejoin="round">
  <path d="${d}" stroke="#162530" stroke-width="${mobile?22:14}"/>
  <path d="${d}" stroke="#3c5160" stroke-width="${mobile?13:8}" transform="translate(-1 -1)"/>
  <path d="${d}" stroke="#94aaad" stroke-width="2" opacity=".68" transform="translate(-2 -3)"/>
  <path d="${d}" stroke="#162530" stroke-width="${mobile?18:12}" stroke-dasharray="1 4" opacity=".45"/></g>
  ${mobile?plug(147,910,180)+plug(173,1309,-90):plug(402,95,0)+plug(817,188,0)}`,'ec-wire '+(mobile?'vertical':'wide'));
}
const symbols = {
  open:'<path d="M21 4v10H4m6-6-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>',
  main:'<path fill="none" stroke="currentColor" stroke-width="2" d="M3 4h18v13H11l-5 4v-4H3zM7 10h2m2 0h2m2 0h2"/>',
  radio:'<path fill="none" stroke="currentColor" stroke-width="2" d="M8 5q-7 6 0 12M5 2q-10 9 0 18M16 5q7 6 0 12m3-15q10 9 0 18M12 11v11M8 21h8"/><circle cx="12" cy="11" r="3"/>',
  lighthouse:'<path fill="none" stroke="currentColor" stroke-width="2" d="M2 5h20v14H2zM2 5l10 8L22 5"/>',
  next:'<path d="M9 5l7 7-7 7" stroke="currentColor" stroke-width="2" fill="none"/>',
  play:'<path d="M6 3L21 12L6 21Z"/>', pause:'<path d="M5 4h5v16H5ZM14 4h5v16h-5Z"/>',
  sticker:'<path d="M21 12a9 9 0 1 0-9 9q2 0 4-2l3-3q2-2 2-4ZM13 21v-4a4 4 0 0 1 4-4h4M8 8v3m5-3v3m-6 2q2 3 4 2" fill="none" stroke="currentColor" stroke-width="2"/>',
  skin:'<path d="M2 7h5m5 0h10M2 17h11m5 0h4" stroke="currentColor" stroke-width="2"/><g stroke="currentColor" stroke-width="2" fill="none"><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/></g>',
  close:'<path stroke="currentColor" d="M6 6L18 18M6 18L18 6" stroke-width="2.4"/>',
  left:'<path fill="none" stroke="currentColor" stroke-width="2" d="M14 5l-7 7 7 7"/>'
};
export const glyph = key => vec('0 0 24 24',symbols[key],'ec-glyph');
const faces = ['原版奶油','石墨黑','莓果粉','白沙金','海盐灰绿'];
const stickerNames = ["星芒", "弯月", "音符", "不贴", "风筝", "花朵"];
function shellHTML(closable) {
 const logo=vec('0 0 72 48','<circle cx="36" cy="24" r="18" fill="currentColor"/><ellipse cx="36" cy="24" rx="34" ry="8" transform="rotate(-24 36 24)" stroke="currentColor" fill="none" stroke-width="3"/><path d="M19 32Q35 30 54 17" stroke="var(--face)" fill="none" stroke-width="3"/><circle cx="54" cy="8" r="5" fill="#ed6836"/>');
 const key=(name,title,channel)=>`<button type="button" class="ec-key" data-do="${channel==null?name:'track'}" ${channel==null?'':`data-channel="${channel}" aria-label="${tracks[channel].title}"`}><span>${glyph(name)}<b>${title}</b></span></button>`;
 return `<div class="ec-unit" data-case="0">
  ${cable(false)}${cable(true)}
  <div class="ec-deckbox">
   <div class="ec-shell">
    <div class="ec-head">${logo}<strong>ORBIT</strong><span>EC–01</span><i class="ec-led"></i></div>
    <button type="button" class="ec-glass" data-do="playDisc" aria-label="播放光碟">
     <span class="ec-record"></span><span class="ec-spindle"></span><span class="ec-glint"></span>
    </button>
    <div class="ec-base"><i></i><span><span class="ec-base-label">TIDE RECEIVER</span></span></div>
    <button type="button" class="ec-sticker" data-do="sticker" aria-label="换一张贴纸"></button>
   </div>
  </div>
  <div class="ec-padbox">
   <div class="ec-pad">
    <div class="ec-cap"><i></i><b class="ec-brand">COAST LINK <span>✦</span></b><button type="button" class="ec-return" data-do="musicBack" aria-label="返回导航" hidden>${recordIcon('back')} 导航</button><i></i></div>
    <button type="button" class="ec-lcd" data-do="open"><span class="ec-pic"></span>
      <span class="ec-label" aria-live="polite"><small></small><b></b></span>
      <span class="ec-out"><span class="ec-levels" aria-hidden="true">${seq(13,i=>`<i style="--h:${[23,50,33,80,47,93,64,32,60,82,44,26,51][i]}%;--d:${.37+(i*7%5)*.09}s"></i>`)}</span><span class="ec-time">00:00</span></span>
    </button>
    <div class="ec-keys">${tracks.map((t,i)=>key(t.room,['聊天','电波','来信'][i],i)).join('')}${key('play','音乐').replace('data-do="play"','data-do="play" aria-label="音乐"')}${key('sticker','贴纸').replace('data-do="sticker"','data-do="sticker" aria-label="贴纸"')}${key('skin','外观')}${key('open','进入房间')}</div>
    ${musicPanel()}
    <div class="ec-tray" hidden><div class="ec-trayhead"><strong></strong><button type="button" data-do="dismiss" aria-label="收起">${glyph('close')}</button></div><div class="ec-options"></div></div>
   </div>
  </div>
  ${closable?'<button type="button" class="ec-exit" data-do="close" aria-label="关闭光碟机">'+glyph('close')+'</button>':''}
 </div>`;
}
function landscape(i) {
  const scene = [
   '<path d="M0 35h4v-3h3v-3h4v-4h4v-3h3v-5h4v4h3v5h5v3h4v-4h3v-3h3v4h4v4h4v6H0ZM0 39h12v2H0Zm14 0h21v2H14Zm4 5h28v2H18Z"/><circle cx="34" cy="11" r="6"/><path d="M14 26l6 -6 6 8 -5 -2 -2 2 -2 -3Z" fill="var(--ec-lcd)"/>',
   '<path d="M12 37h24v3H12ZM21 33l3 -19 4 19ZM22 10h4v5h-4ZM16 6Q7 12 16 20L13 22Q2 12 13 4ZM32 6Q41 12 32 20L35 22Q46 12 35 4Z"/>',
   '<path d="M3 35h11v-4h5l2 -18h9l3 18h4v4h9v6H3ZM18 11l7 -7 8 7ZM21 16L3 20V11Z"/><path fill="var(--ec-lcd)" d="M22 19h7v5h-7Z"/>'
  ];
  return vec('0 0 48 48',scene[i]);
}
export function mountDeck(host, {onOpen, onClose, onChange, selection = [0,0,0]}={}) {
 host.innerHTML=shellHTML(Boolean(onClose));
 const $=s=>host.querySelector(s), unit=$('.ec-unit'), tray=$('.ec-tray'), time=$('.ec-time');
 let [index, sticker, skin] = selection;
 let music=false,menu='',trigger=null;
 const send=(action,query='')=>location.assign('orbit://deck/'+action+query);
 const connect=()=>{update(null,null,'',false);send('music');};
 const disconnect=()=>send('music-back');
 const lyricBox=$('.ec-lyrics'),seek=$('.ec-seek');
 let song;
 function showMusic(value){
   dismiss(false);music=value;unit.dataset.mode=value?'music':'navigation';
   $('.ec-keys').hidden=value;$('.ec-music').hidden=!value;
   $('[data-do=musicBack]').hidden=!value;$('.ec-brand').hidden=value;
   if(value){
     motion?.cancel();
     $('.ec-record').innerHTML='<span class="ec-spinner"><span class="ec-generic-disc"></span><span class="ec-sleeve"></span></span>';
     $('.ec-pic').innerHTML=recordIcon('expand');
     $('.ec-glass').setAttribute('aria-label','打开全屏播放');
     connect();
   }else{
     unit.classList.remove('ec-playing');$('.ec-record').innerHTML=disc(index);
     $('.ec-label b')._fit?.disconnect();draw();time.textContent='00:00';disconnect();
   }
 }
 function update(s,detail,error,connected,mode){
   if(!music)return;
   if(detail)song=detail;
   if(song?.id!==s?.track_id)song=null;
   unit.classList.toggle('ec-playing',s?.state==='playing');
   const title=s?.title||'尚未选曲';
   recordTitle($('.ec-label b'),title);
   $('.ec-label small').textContent=modeNames[mode]||'唱片机';
   $('.ec-lcd').setAttribute('aria-label','全屏播放 · '+title);
   const sec=Math.floor((s?.position_ms||0)/1000);
   time.textContent=String(Math.floor(sec/60)).padStart(2,'0')+':'+String(sec%60).padStart(2,'0');
   paintLyrics(lyricBox,song,s?.position_ms||0,error);
   seek.disabled=!connected||!(s?.duration_ms>0);
   if(!seek.matches(':active')){seek.max=s?.duration_ms||1;seek.value=s?.position_ms||0;progress();}
   const active=['playing','buffering'].includes(s?.state);
   for(const [key,label,icon] of [['play',active?'暂停':'播放',active?'pause':'play'],['mode',modeNames[mode],mode]]){
     const btn=$('[data-do="record-'+key+'"]');
     if(icon&&btn.dataset.icon!==icon){
       btn.dataset.icon=icon;btn.setAttribute('aria-label',label);btn.innerHTML=recordIcon(icon);
     }
   }
   for(const b of host.querySelectorAll('[data-do^="record-"]'))b.disabled=!connected;
 }
 function progress(){seek.style.setProperty('--progress',100*seek.value/seek.max+'%');}
 seek.addEventListener('input',progress);
 function printDisc(source,crop){
   if(!music)return;
   const sleeve=$('.ec-sleeve');sleeve.replaceChildren();
   if(!source)return;
   const art=new Image();art.className='ec-print';art.alt='';
   art.onerror=()=>art.remove();
   frameCover(art,crop);art.src=source;sleeve.append(art);
 }
 seek.addEventListener('change',()=>send('record-seek','?ms='+encodeURIComponent(seek.value)));
 window.orbitRecords={update,printDisc};
 const simple=()=>globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
 let motion;
 function draw(direction=0) {
   const t=tracks[index], record=$('.ec-record');
   if(direction || !record.firstElementChild) record.innerHTML=disc(index);
   for(const key of host.querySelectorAll('[data-channel]')){
     key.setAttribute('aria-pressed', String(Number(key.dataset.channel)===index));
   }
   $('.ec-label small').textContent='CH '+t.code+' / 03';
   $('.ec-label b').textContent=t.title;
   $('.ec-pic').innerHTML=landscape(index);
   $('.ec-lcd').setAttribute('aria-label','进入'+t.title);
   $('.ec-glass').setAttribute('aria-label','播放或暂停 · '+t.name);
   $('.ec-sticker').innerHTML=decal(sticker);
   $('.ec-sticker').hidden=sticker===3;
   unit.dataset.case=skin;
   if(direction)motion?.cancel();
   if(direction&&!simple())motion=record.animate?.([
     {opacity:.12,transform:'translateX('+(Math.sign(direction)*10)+'%) translateY(-3%) rotate(-16deg)'},
     {opacity:1,transform:'translateX(0) translateY(.6%)',offset:.8},
     {transform:'none'}],{duration:265,easing:'cubic-bezier(.18,.82,.27,1)'});
   // Switching again may interrupt a disc change before it finishes.
   motion?.finished?.catch(() => {});
   onChange?.({index,sticker,skin});
 }
 function turn(dir){
    index=(index+dir+3)%3;draw(dir);

 }
 function dismiss(restore=true){
   if(!menu)return;
   tray.hidden=true;menu=''; trigger?.setAttribute('aria-expanded','false');
   if(restore)trigger?.focus({preventScroll:true});
 }
 function options(kind,b){
   if(menu===kind){dismiss();return;}
   dismiss(false);menu=kind; trigger=b; b.setAttribute('aria-expanded','true');
   const isArt=kind==='sticker', labels=isArt?stickerNames:faces;
   $('.ec-trayhead strong').textContent=isArt?'机身贴纸':'光碟机外观';
   $('.ec-options').dataset.kind=kind;
   $('.ec-options').innerHTML=labels.map((label,i)=>`<button type="button" data-do="pick" aria-label="${label}" data-index="${i}" aria-pressed="${i===(isArt?sticker:skin)}"><span>${isArt?(i===3?'∅':decal(i)):'<i class="ec-chip chip'+i+'"></i>'}</span>${label}</button>`).join('');
   tray.hidden=false;
   $('.ec-options [aria-pressed="true"]').focus({preventScroll:true});
 }
 function click(e){
   const b=e.target.closest('button[data-do]');
   if(!b||!host.contains(b)){if(!tray.contains(e.target))dismiss(false);return;}
   const k=b.dataset.do;
   if(k==='dismiss')return dismiss();
   if(k==='sticker'||k==='skin')return options(k,b);
   if(k==='pick'){
      if(menu==='sticker')sticker=Number(b.dataset.index);else skin=Number(b.dataset.index);
      if(!music)draw();else {$('.ec-sticker').innerHTML=decal(sticker);$('.ec-sticker').hidden=sticker===3;unit.dataset.case=skin;onChange?.({index,sticker,skin});}dismiss();
      if(trigger?.hidden)$('.ec-key[data-do="sticker"]').focus({preventScroll:true});
      if(trigger.dataset.do==='sticker'&&!simple())$('.ec-sticker').animate?.([{transform:'rotate(10deg) scale(1.18)',opacity:.55},{transform:'rotate(-9deg) scale(.96)',offset:.72},{transform:'rotate(-7deg)'}],{duration:230});
      return;
   }
   dismiss(false);
   if(k==='close'){onClose?.();}
   if(k==='open'&&!music)onOpen?.(tracks[index],{index,sticker,skin});
   if(k==='track'&&Number(b.dataset.channel)!==index)turn(Number(b.dataset.channel)-index);
   if(k==='play'||k==='playDisc'&&!music)showMusic(true);
   else if(k==='musicBack')showMusic(false);
   else if(music&&(k==='playDisc'||k==='open'))send('record-full');
   else if(k.startsWith('record-'))send(k);
 }
 function key(e){
   if(!menu)return;
   if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();return;}
   if(e.key==='Tab'){
     const items=Array.from(tray.querySelectorAll('button'));
     const i=items.indexOf(document.activeElement);
     if(i<0||(!e.shiftKey&&i===items.length-1)||(e.shiftKey&&i===0)){
       e.preventDefault();items[e.shiftKey?items.length-1:0].focus({preventScroll:true});
     }
   }
 }
 host.addEventListener('click',click);host.addEventListener('keydown',key);
 draw();
 return {stop(){dismiss(false);},destroy(){
   $('.ec-label b')._fit?.disconnect();
   delete window.orbitRecords;motion?.cancel();host.removeEventListener('click',click);
   host.removeEventListener('keydown',key);host.replaceChildren();
 }};
}
