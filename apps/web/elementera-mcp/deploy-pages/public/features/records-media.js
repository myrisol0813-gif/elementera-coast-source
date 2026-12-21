// Keep file handles and raw bytes on this device, outside all request objects.
export async function checkSpace(files){
  const storage=navigator.storage;
  const estimate=await storage?.estimate?.();
  if(estimate && files.reduce((n,f)=>n+f.size,0)>estimate.quota-estimate.usage)
    throw Error('本机空间不足，请清理空间后重试');
}
export async function inspectAudio(file){
  if(!file?.size || (file.type&&!file.type.startsWith('audio/')&&file.type!=='application/ogg'))throw Error('请选择有效的音频文件');
  const url=URL.createObjectURL(file),probe=new Audio();
  try{
    const duration_ms=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>fail(),15000);
      function fail(){clearTimeout(timer);reject(Error('无法读取音频，请检查格式和文件权限'));}
      probe.onerror=fail;
      probe.onloadedmetadata=()=>{
        if(!Number.isFinite(probe.duration)||probe.duration<=0)return fail();
        clearTimeout(timer);resolve(Math.round(probe.duration*1000));
      };
      probe.preload='metadata';probe.src=url;
    });
    const tags=await audioTags(file);
    return {duration_ms,artist:tags.artist,title:(tags.title||file.name?.replace(/\.[^.]+$/,'').trim()||'未命名').slice(0,200)};
  }finally{probe.onerror=probe.onloadedmetadata=null;probe.removeAttribute('src');probe.load();URL.revokeObjectURL(url);}
}
export async function inspectCover(file){
  if(!file?.size||file.size>8*1024*1024||!['image/png','image/jpeg','image/webp'].includes(file.type))
    throw Error('请选择 8 MB 以内的 PNG、JPEG 或 WebP 封面');
  const img=await createImageBitmap(file);
  try{if(img.width*img.height>24000000)throw Error('封面尺寸过大');}finally{img.close();}
}
export function lyricTime(ms){
  const n=Math.max(0,Math.round(ms));
  return '['+String(Math.floor(n/60000)).padStart(2,'0')+':'+String(Math.floor(n/1000)%60).padStart(2,'0')+'.'+String(n%1000).padStart(3,'0')+']';
}
export function lyricsText(t){
  if(t.lyrics_kind!=='timed')return t.lyrics_text||'';
  if(/\[\d+:\d{2}/.test(t.lyrics_text))return t.lyrics_text;
  return t.lyrics.map(l=>lyricTime(l.at_ms)+l.text).join('\n');
}
export function stampLine(field,ms){
  const start=field.value.lastIndexOf('\n',field.selectionStart-1)+1;
  const line=field.value.slice(start).split('\n')[0];
  if(!line.trim())throw Error('请将光标放在歌词行');
  const tag=lyricTime(ms),body=line.replace(/^(?:\[\d+:\d{2}(?:[.:]\d{1,3})?\])+/, '');
  field.setRangeText(tag+body,start,start+line.length);
  const next=start+tag.length+body.length+1;
  field.setSelectionRange(next,next);
}
export function shuffled(ids,current){
  const rest=ids.filter(x=>x!==current);
  for(let i=rest.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [rest[i],rest[j]]=[rest[j],rest[i]];
  }
  return ids.includes(current)?[current,...rest]:rest;
}

// Limit tag reads, including for large original-file references. Unsupported
// tag variants fall back to the file name without blocking audio import.
export async function audioTags(file){
 const bytes=new Uint8Array(await file.slice(0,262144).arrayBuffer());
 const view=new DataView(bytes.buffer);
 const ascii=(i,n)=>String.fromCharCode(...bytes.subarray(i,i+n));
 const clean=s=>s.split('\0')[0].trim().slice(0,200);
 const info={artist:''};
 if(ascii(0,3)==='ID3'&&[3,4].includes(bytes[3])&&!(bytes[5]&192)){
  const size=i=>bytes[i]*2097152+bytes[i+1]*16384+bytes[i+2]*128+bytes[i+3];
  const end=Math.min(bytes.length,10+size(6));
  for(let i=10;i+10<=end;){
   const tag=ascii(i,4),n=bytes[3]===4?size(i+4):view.getUint32(i+4);
   if(!n||i+10+n>end)break;
   const charset=['windows-1252','utf-16','utf-16be','utf-8'][bytes[i+10]];
   if(['TIT2','TPE1'].includes(tag)&&charset&&!bytes[i+9]){
    const data=bytes.subarray(i+11,i+10+n);
    info[tag==='TIT2'?'title':'artist']=clean(new TextDecoder(charset==='utf-16'&&data[0]===254?'utf-16be':charset).decode(data));
   }
   i+=10+n;
  }
 }else if(ascii(0,4)==='RIFF'&&ascii(8,4)==='WAVE'){
  for(let i=12;i+8<=bytes.length;){
   const n=view.getUint32(i+4,true);
   if(ascii(i,4)==='LIST'&&ascii(i+8,4)==='INFO'){
    const end=Math.min(bytes.length,i+8+n);
    for(let j=i+12;j+8<=end;){
     const tag=ascii(j,4),length=view.getUint32(j+4,true);
     if(j+8+length>end)break;
     if(['INAM','IART'].includes(tag))info[tag==='INAM'?'title':'artist']=clean(new TextDecoder().decode(bytes.subarray(j+8,j+8+length)));
     j+=8+length+(length%2);
    }
   }
   i+=8+n+(n%2);
  }
 }
 return info;
}

export async function readLyrics(file){
 if(!file.size||file.size>4000000)throw Error('请选择 4 MB 以内的歌词文本');
 const bytes=new Uint8Array(await file.arrayBuffer());
 const encoding=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
 const text=new TextDecoder(encoding,{fatal:true}).decode(bytes).replace(/\r\n?/g,'\n');
 if(!text.trim()||text.includes('\0')||text.length>1000000)throw Error('歌词文本无效或过长');
 return text;
}
