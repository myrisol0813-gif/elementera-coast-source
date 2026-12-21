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
export {recordIcon,modeNames,recordTitle,paintLyrics,frameCover,musicPanel,recordPaths};

Object.assign(recordPaths,{
  favorite:'M12 21 3.7 12.8C-1 7.5 5.5 0 12 6.2 18.5 0 25 7.5 20.3 12.8Z',
  review:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 4v-4H3V6a2 2 0 0 1 2-2ZM7 9h10M7 13h6',
  edit:'M4 16 16 4q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4',
  add:'M4 12h16M12 4v16',remove:'M4 12h16',up:'M12 20V4m-7 7 7-7 7 7',down:'M12 4v16m-7-7 7 7 7-7',
  settings:'M3 7h3m6 0h9M3 17h9m6 0h3M6 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M12 17a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  library:'M4 10v4M8 7v10M12 3v18M16 6v12M20 9v6',forward:'M5 12h14m-7-7 7 7-7 7',
  close:'M5 5l14 14M5 19 19 5',check:'M4 13l5 5L20 6'
});

export function modelFavorites(t){
 const authors=new Set();
 for(const r of t.reviews||[]){
   if(r.author!=='model'||!r.model_version?.trim())continue;
   const line=r.body.trim().split('\n').at(-1).trim();
   if(line==='#收藏')authors.add(r.model_version);
   if(line==='#取消收藏')authors.delete(r.model_version);
 }
 return [...authors];
}

// Crop coordinates measure the available pan after object-fit and zoom.
// Save the original Blob and these three numbers only on explicit commit.
export function bindCrop(frame,slider,url,crop={x:.5,y:.5,zoom:1}){
 const img=frame.querySelector('img');
 img.src=url;
 slider.value=crop.zoom;
 const clamp=n=>Math.max(0,Math.min(1,n));
 let drag=null;
 frame.onpointerdown=e=>{
   if(!img.naturalWidth||!e.isPrimary)return;
   frame.setPointerCapture(e.pointerId);
   drag={id:e.pointerId,x:e.clientX,y:e.clientY,from:{...crop}};
 };
 frame.onpointermove=e=>{
   if(!drag||drag.id!==e.pointerId)return;
   const side=frame.clientWidth,scale=side*crop.zoom/Math.min(img.naturalWidth,img.naturalHeight);
   const dx=img.naturalWidth*scale-side,dy=img.naturalHeight*scale-side;
   crop.x=dx>.01?clamp(drag.from.x-(e.clientX-drag.x)/dx):.5;
   crop.y=dy>.01?clamp(drag.from.y-(e.clientY-drag.y)/dy):.5;
   frameCover(img,crop);
 };
 frame.onlostpointercapture=()=>{drag=null;};
 slider.oninput=()=>{crop.zoom=Number(slider.value);frameCover(img,crop);};
 frame.onkeydown=e=>{
   const delta={ArrowLeft:[.04,0],ArrowRight:[-.04,0],ArrowUp:[0,.04],ArrowDown:[0,-.04]}[e.key];
   if(!delta)return;
   e.preventDefault();crop.x=clamp(crop.x+delta[0]);crop.y=clamp(crop.y+delta[1]);frameCover(img,crop);
 };
 frameCover(img,crop);
 return crop;
}
