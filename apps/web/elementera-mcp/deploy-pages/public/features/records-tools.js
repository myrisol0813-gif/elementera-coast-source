import {recordsPlayer} from './records-player.js';

function observed(p){
 const {track_id,title,version,state,position_ms,duration_ms,captured_at_ms,queue_index,queue_size,repeat,shuffle}=p.snapshot();
 return {track_id,title,version,state,position_ms,duration_ms,captured_at_ms,queue_index,queue_size,repeat,shuffle};
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function runRecordCommand({kind,input:a,model},signal){
 const p=recordsPlayer();
 await p.ready;signal.throwIfAborted();
 const ok=extra=>({ok:true,source:'web',...extra,playback:observed(p)});
 const tracks=p.list(),track=tracks.find(t=>t.id===a.track_id);
 const playlist=p.playlists().find(t=>t.id===a.playlist_id);
 const match=s=>s.toLowerCase().includes(String(a.query||'').toLowerCase());
 const brief=({id,title,artist,version,duration_ms,source})=>({id,title,artist,version,duration_ms,source});
 if(a.track_id&&!track||a.playlist_id&&!playlist)throw Error('本机找不到该曲目或歌单');
 if(kind==='read'){
  if(a.action==='status')return ok({});
  let rows;
  if(a.action==='search')rows=tracks.filter(t=>match([t.title,t.artist,t.version].join(' '))).map(brief);
  if(a.action==='playlists')rows=playlist?playlist.track_ids.map(id=>tracks.find(t=>t.id===id)).filter(Boolean).map(brief)
    :p.playlists().filter(t=>match(t.name)).map(t=>({id:t.id,name:t.name,count:t.track_ids.length}));
  if(a.action==='reviews'&&track)rows=[...(track.reviews||[])].reverse().filter(r=>match(r.body)).map(r=>({...r,body:r.body.slice(0,400),clipped:r.body.length>400}));
  if(!rows)throw Error('无效的曲库查询');
  return ok({items:rows.slice(0,6),truncated:rows.length>6});
 }
 if(kind==='review'&&track&&model){
  const {id,track_id,author,model_version,created_at}=await p.addReview(track.id,a.body,model);
  return ok({saved:{id,track_id,author,model_version,created_at}});
 }
 if(kind!=='control')throw Error('未知唱片工具');
 const before=observed(p);
 let expected=before.track_id,state='playing';
 switch(a.action){
  case 'play':
   expected=track?.id||playlist?.track_ids[0];
   if(!expected)throw Error('指定曲目或歌单为空');
   if(playlist)await p.playPlaylist(playlist.id,signal);else await p.playLibrary(track.id,signal);
   break;
  case 'pause':p.pause();state='paused';break;
  case 'resume':await p.play(undefined,null,signal);break;
  case 'next':case 'previous':{
   const delta=a.action==='next'?1:-1;
   if(!await p.step(delta,signal))throw Error('已到队列边界');
   expected=p.queue()[(before.queue_index+delta+before.queue_size)%before.queue_size];break;
  }
  case 'seek':
   if(!before.duration_ms||a.position_ms>before.duration_ms||!Number.isSafeInteger(a.position_ms)||a.position_ms<0)throw Error('定位超出范围');
   p.seek(a.position_ms);state=null;break;
  default:throw Error('未知播放操作');
 }
 for(let i=0;i<35;i++){
  signal.throwIfAborted();
  const s=observed(p);
  if(s.track_id===expected&&expected&&(state?s.state===state:!p.seeking()&&Math.abs(s.position_ms-a.position_ms)<500&&s.state!=='error'))return ok({confirmed:a.action});
  await sleep(80);
 }
 throw Error('播放器尚未确认目标状态');
}

export async function handleRecordCommand(payload,command,signal){
 const {ticket,conversation_id,source_turn_id}=command;
 if(!ticket||conversation_id!==payload.conversation_id||source_turn_id!==payload.source_turn_id||command.model!==payload.model||signal.aborted)return;
 let result;
 try{
  result=await runRecordCommand(command,AbortSignal.any([signal,AbortSignal.timeout(8000)]));
 }catch(error){
  result={ok:false,source:'web',reason:error.name==='NotAllowedError'?'浏览器阻止播放，请先手动播放一次':error.name==='Error'?error.message.slice(0,120):'设备未确认操作'};
 }
 signal.throwIfAborted();
 await fetch('/api/chat/records-receipt',{method:'POST',signal,credentials:'same-origin',cache:'no-store',
  headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket,conversation_id,source_turn_id,result})});
}
