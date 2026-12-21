import {recordSky} from './records-contract.js';
import {inspectCover,inspectAudio,checkSpace} from './records-media.js';
export const RECORDS_ID='device-records-v1';
const ok=(v,msg='唱片归档格式不正确')=>{if(!v)throw Error(msg);};
const key=id=>typeof id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(id);
const unique=items=>Array.isArray(items)&&items.every(key)&&new Set(items).size===items.length;
const str=(s,n)=>typeof s==='string'&&s.length<=n;
const enc=new TextEncoder();
const digest=async b=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',b))].map(v=>v.toString(16).padStart(2,'0')).join('');
async function* chunks(file){
 for(let i=0;i<file.size;i+=1048576)yield new Uint8Array(await file.slice(i,i+1048576).arrayBuffer());
}
export async function descriptor(file){
 const hashes=[];
 for await(const b of chunks(file))hashes.push(await digest(b));
 return {size:file.size,chunks:hashes,object_sha256:await digest(enc.encode('coast-object-v2\n'+file.size+'\n'+hashes.join('\n')))};
}
export async function exportRecords(library,includeAudio,save){
 const tracks=[],media=new Set();
 async function add(file){
   if(!file)return null;
   const d=await descriptor(file);
   await save(d,()=>chunks(file));media.add(d.object_sha256);
   return {hash:d.object_sha256,mime:file.type||'audio/unknown'};
 }
 for(const t of library.tracks){
   const {id,title,version,lyrics_kind,lyrics}=t;
   let audio=null;
   if(includeAudio&&!t.builtin){
     const file=t.handle?await t.handle.getFile().catch(()=>null):t.blob;
     ok(file,'音频原件缺失，请重新定位或取消勾选音频备份');
     audio=await add(file);
   }
   const cover=await add(t.cover);
   if(cover&&t.crop)cover.crop=t.crop;
   tracks.push({id,title,artist:t.artist||'',version,lyrics_kind,lyrics,lyrics_text:t.lyrics_text||'',reviews:t.reviews||[],
     builtin:!!t.builtin,duration_ms:t.duration_ms??null,cover,audio,...(t.favorite?{favorite:true}:{})});
 }
 const data={schema:1,tracks,playlists:library.playlists,settings:library.settings};
 ok(enc.encode(JSON.stringify(data)).length<=16000000,'唱片元数据超出 16 MB');
 return {data,media:[...media]};
}
export async function readRecords(source,row){
 const {manifest,objectChunks}=source;
 ok(manifest.application_id==='com.elementeracoast.source'&&row.id===RECORDS_ID&&row.module==='appearance'&&!row.dependencies.length);
 const objects=new Map(manifest.objects.map(o=>[o.object_sha256,o]));
 const used=new Set();
 async function blob(hash,type,max){
   const d=objects.get(hash);ok(d&&d.size>0&&d.size<=max);
   const pieces=[];for await(const b of objectChunks(d))pieces.push(b);
   const file=new Blob(pieces,{type});
   ok((await descriptor(file)).object_sha256===hash,'唱片归档校验失败');
   return file;
 }
 const raw=JSON.parse(await (await blob(row.record_object,'application/json',16001000)).text());
 const data=raw.data;
 ok(raw.kind==='device_records'&&data?.schema===1&&Array.isArray(data.tracks)&&Array.isArray(data.playlists));
 const ids=data.tracks.map(t=>t.id);
 ok(unique(ids)&&unique(data.playlists.map(x=>x.id)));
 const tracks=[],playlists=[];
 async function media(m,cover){
   if(m==null)return null;
   ok(row.media_objects.includes(m.hash)&&str(m.mime,80)&&(cover?/^image\/(png|jpeg|webp)$/:/^(audio\/[\w.+-]+|application\/ogg)$/).test(m.mime));
   used.add(m.hash);
   const file=await blob(m.hash,m.mime,cover?8388608:3*1024**3);
   if(cover)await inspectCover(file);else await inspectAudio(file);
   return file;
 }
 for(const t of data.tracks){
   const {id,title,artist,version,lyrics_kind,lyrics_text,builtin,duration_ms}=t;
   ok(str(title,240)&&title.trim()&&str(artist,200)&&str(version,100)&&typeof builtin==='boolean'&&(!builtin||!t.audio));
   ok(duration_ms==null||Number.isSafeInteger(duration_ms)&&duration_ms>0);
   ok(['plain','timed','none'].includes(lyrics_kind)&&str(lyrics_text,1000000)&&Array.isArray(t.lyrics)&&Array.isArray(t.reviews));
   const lyrics=t.lyrics.map(({at_ms,text},i)=>{ok(Number.isSafeInteger(at_ms)&&at_ms>=0&&(!i||at_ms>=t.lyrics[i-1].at_ms)&&str(text,100000));return {at_ms,text};});
   ok((lyrics_kind==='timed')===(lyrics.length>0)&&unique(t.reviews.map(r=>r.id)));
   const reviews=t.reviews.map(({id:rid,track_id,author,model_version,created_at,body})=>{
     ok(track_id===id&&str(body,4000)&&str(author,160)&&(model_version==null||str(model_version,200))&&str(created_at,80)&&Number.isFinite(Date.parse(created_at)));
     return {id:rid,track_id,author,model_version:model_version??null,created_at,body};
   });
   const crop=t.cover?.crop??null;
   ok(crop==null||[crop.x,crop.y,crop.zoom].every(Number.isFinite)&&crop.x>=0&&crop.x<=1&&crop.y>=0&&crop.y<=1&&crop.zoom>=1&&crop.zoom<=4);
   ok(t.favorite==null||typeof t.favorite==='boolean');
   tracks.push({id,title,artist,version,lyrics_kind,lyrics_text,lyrics,builtin,duration_ms,reviews,crop,favorite:!!t.favorite,
     blob:await media(t.audio,false),cover:await media(t.cover,true)});
 }
 ok(used.size===row.media_objects.length);
 for(const {id,name,track_ids} of data.playlists){
   ok(str(name,100)&&name.trim()&&unique(track_ids)&&track_ids.every(k=>ids.includes(k)));playlists.push({id,name,track_ids});
 }
 const {queue,current,position_ms,volume,repeat,shuffle,sidebar,seen}=data.settings;
 ok(unique(queue)&&queue.every(k=>ids.includes(k))&&(!current||queue.includes(current))&&Number.isSafeInteger(position_ms)&&position_ms>=0);
 ok(Number.isFinite(volume)&&volume>=0&&volume<=1&&['one','all','off'].includes(repeat)&&[shuffle,sidebar,seen].every(b=>typeof b==='boolean'));
 await checkSpace(tracks.flatMap(t=>[t.blob,t.cover].filter(Boolean)));
 return {tracks,playlists,settings:{queue,current,position_ms,volume,repeat,shuffle,sidebar,seen,...(data.settings.sky?{sky:recordSky(data.settings.sky)}:{})}};
}

export async function planRestore(current,incoming){
 const rows=[],lists=[];
 for(const t of incoming.tracks){
   const prior=current.tracks.find(x=>x.id===t.id);
   ok(!!prior?.builtin===t.builtin,'内置曲目标识不匹配');
   if(!prior){rows.push(t);continue;}
   const merged={...prior,reviews:[...(prior.reviews||[])]};
   for(const r of t.reviews){
     const old=merged.reviews.find(x=>x.id===r.id);
     ok(!old||Object.entries(r).every(([k,v])=>(old[k]??null)===v),'曲评冲突，未覆盖');
     if(!old)merged.reviews.push(r);
   }
   if(prior.builtin&&!prior.cover&&!prior.lyrics_text&&!prior.reviews?.length&&!prior.edited){
     Object.assign(merged,{...t,blob:prior.blob,edited:true});
   }else{
     ok(['title','artist','version','lyrics_kind'].every(k=>(prior[k]||'')===(t[k]||''))&&
       (prior.lyrics_text||'')===t.lyrics_text&&JSON.stringify(prior.lyrics)===JSON.stringify(t.lyrics),'曲目资料冲突，未覆盖');
     merged.favorite=!!(prior.favorite||t.favorite);
     if(t.cover){
       if(!prior.cover)merged.crop=t.crop;
       else for(const k of ['x','y','zoom']){
         const fallback=k==='zoom'?1:.5;
         ok(Math.abs((prior.crop?.[k]??fallback)-(t.crop?.[k]??fallback))<1e-6,'封面取景冲突，未覆盖');
       }
     }
     for(const k of ['blob','cover']){
       if(k==='blob'&&t.builtin||!t[k])continue;
       const original=k==='blob'&&prior.handle?await prior.handle.getFile():prior[k];
       if(original)ok((await descriptor(original)).object_sha256===(await descriptor(t[k])).object_sha256,'媒体内容冲突，未覆盖');
       else merged[k]=t[k];
     }
   }
   rows.push(merged);
 }
 for(const p of incoming.playlists){
   const old=current.playlists.find(x=>x.id===p.id);
   ok(!old||old.name===p.name&&JSON.stringify(old.track_ids)===JSON.stringify(p.track_ids),'同名标识的歌单存在冲突，未覆盖');
   if(!old)lists.push(p);
 }
 return {rows,lists,missing:rows.filter(t=>!t.builtin&&!t.blob&&!t.handle).length};
}

// Native has additional local-only modules. Validate only the portable remote
// projection against the server schema, never send local device descriptors.
export function remoteManifest(m){
 const local=new Set(['rest_journal','rest_furniture','notebook']);
 const records=m.records.filter(r=>r.module!=='appearance'&&!local.has(r.module));
 const used=new Set(records.flatMap(r=>[r.record_object,...r.media_objects]));
 return {...m,records,objects:m.objects.filter(d=>used.has(d.object_sha256)),
   modules:m.modules.filter(v=>!local.has(v.module)).map(v=>v.module==='appearance'?{...v,coverage:'unavailable',count:0}:v)};
}
