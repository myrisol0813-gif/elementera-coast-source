// EC-27 read-only client. Never pass a partial page to saveHistory.
import {API,ApiError} from '../../core/api.js';
export const HISTORY_READ_LIMITS=Object.freeze({partBytes:256*1024,turnBytes:16*1024*1024,pageTurns:100});
const hashPattern=/^[a-f0-9]{64}$/;
const validHash=x=>typeof x==='string'&&hashPattern.test(x);
const requireValue=(ok)=>{if(!ok)throw new ApiError('历史分片校验失败；未替换现有记录。',{type:'history_integrity_failed',status:409});};
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),x=>x.toString(16).padStart(2,'0')).join('');
function validMeta(t){
  return typeof t?.turn_id==='string'&&t.turn_id.length>0&&t.turn_id.length<=200&&Number.isSafeInteger(t.position)&&t.position>=0&&Number.isSafeInteger(t.byte_length)&&t.byte_length>0&&t.byte_length<=HISTORY_READ_LIMITS.turnBytes&&validHash(t.sha256)&&t.part_count===Math.ceil(t.byte_length/HISTORY_READ_LIMITS.partBytes);
}
export function createSegmentedHistoryReader(conversationId,{fetcher=(...args)=>fetch(...args)}={}){
  requireValue(typeof conversationId==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(conversationId));
  async function get(params,signal,binary=false){
    signal?.throwIfAborted();
    const url=API.history+'?'+new URLSearchParams({conversation_id:conversationId,...params});
    const r=await fetcher(url,{credentials:'same-origin',cache:'no-store',signal,headers:{Accept:binary?'application/octet-stream':'application/json'}});
    if(!r.ok){
      const d=await r.json().catch(()=>({}));
      throw new ApiError(d.error?.message||'历史读取失败',{type:d.error?.type||'history_read_failed',status:r.status});
    }
    return r;
  }
  function common(p,revision){
    requireValue(p?.ok===true&&p.contract_version===1&&p.conversation_id===conversationId&&validHash(p.history_revision)&&(!revision||p.history_revision===revision)&&p.part_bytes===HISTORY_READ_LIMITS.partBytes);
  }
  async function page({revision=null,before=null,limit=50,signal}={}){
    requireValue(Number.isSafeInteger(limit)&&limit>=1&&limit<=HISTORY_READ_LIMITS.pageTurns&&(revision===null||validHash(revision))&&(before===null||(validHash(revision)&&Number.isSafeInteger(before)&&before>=0)));
    const p=await (await get({view:'page',limit:String(limit),...(revision?{revision}:{}),...(before!==null?{before:String(before)}:{})},signal)).json();
    common(p,revision);
    requireValue(Number.isSafeInteger(p.total_turns)&&p.total_turns>=0&&p.header?.version===4&&Array.isArray(p.turns)&&!Object.hasOwn(p.header,'turns'));
    const end=before??p.total_turns,start=Math.max(0,end-limit);
    requireValue(end<=p.total_turns&&p.turns.length===end-start&&p.next_before===(start>0?start:null));
    requireValue(p.turns.every((t,i)=>validMeta(t)&&t.position===start+i)&&new Set(p.turns.map(t=>t.turn_id)).size===p.turns.length);
    signal?.throwIfAborted();
    return {...p,read_only:true,complete:false};
  }
  async function turn(meta,revision,{signal}={}){
    requireValue(validMeta(meta)&&validHash(revision));
    const params={revision,turn_id:meta.turn_id};
    const m=await (await get({...params,view:'manifest'},signal)).json();
    common(m,revision);
    requireValue(m.turn_id===meta.turn_id&&m.byte_length===meta.byte_length&&m.sha256===meta.sha256&&Array.isArray(m.part_hashes)&&m.part_hashes.length===meta.part_count&&m.part_hashes.every(validHash));
    const data=new Uint8Array(meta.byte_length);
    for(let i=0;i<m.part_hashes.length;i++){
      const r=await get({...params,view:'part',part_index:String(i)},signal,true);
      const expected=Math.min(HISTORY_READ_LIMITS.partBytes,meta.byte_length-i*HISTORY_READ_LIMITS.partBytes);
      requireValue(r.headers.get('Content-Type')?.split(';')[0]==='application/octet-stream'&&r.headers.get('Content-Length')===String(expected)&&r.headers.get('X-Coast-History-Revision')===revision&&r.headers.get('X-Coast-Part-Index')===String(i)&&r.headers.get('X-Coast-Part-Sha256')===m.part_hashes[i]);
      // Bound the bytes actually consumed, not merely the advertised header.
      requireValue(r.body?.getReader);
      const reader=r.body.getReader();let offset=0;
      try{
        for(;;){signal?.throwIfAborted();const {done,value}=await reader.read();if(done)break;requireValue(offset+value.byteLength<=expected);data.set(value,i*HISTORY_READ_LIMITS.partBytes+offset);offset+=value.byteLength;}
      }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
      requireValue(offset===expected&&await hash(data.subarray(i*HISTORY_READ_LIMITS.partBytes,i*HISTORY_READ_LIMITS.partBytes+expected))===m.part_hashes[i]);
    }
    requireValue(await hash(data)===meta.sha256);
    let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));}catch{requireValue(false);}
    requireValue(value?.id===meta.turn_id&&Array.isArray(value.user?.variants)&&value.assistant?.variantsByUserVariant&&typeof value.assistant.variantsByUserVariant==='object');
    signal?.throwIfAborted();
    return value;
  }
  return {page,turn};
}
