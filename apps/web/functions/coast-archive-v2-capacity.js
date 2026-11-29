import { digestBytes } from './coast-archive-v2-chunks.js';
export const RESTORE_CAPACITY=Object.freeze({chat_records:80,book_records:89,group_bytes:16*1024*1024,record_bytes:1800000,statement_count:90,request_bytes:2*1024*1024});
const CHAT_CHILDREN=new Set(['attachments','voice','dogtalk_records','dogtalk_snapshots','thinking_soil','thinking_soil_history']);
export async function archiveRestoreCapacity(manifest,kind,id){
  if(!['chat','book','record'].includes(kind)||typeof id!=='string'||!id.length||id.length>200)throw Object.assign(Error('invalid restore selection'),{status:400});
  const records=manifest.records,objects=new Map(manifest.objects.map(o=>[o.object_sha256,o]));
  const key=r=>r.module+'/'+r.id;
  let group,root,limit;
  if(kind==='chat'){
    const rootKey='chat/'+id;
    root=records.find(r=>key(r)===rootKey);
    group=records.filter(r=>r===root||(CHAT_CHILDREN.has(r.module)&&r.dependencies.includes(rootKey)));
    limit=RESTORE_CAPACITY.chat_records;
  }else if(kind==='book'){
    const rootKey='library/library_books:'+await digestBytes(new TextEncoder().encode(JSON.stringify([id])));
    root=records.find(r=>key(r)===rootKey);
    group=records.filter(r=>r.module==='library'&&(r===root||r.dependencies.includes(rootKey)));
    limit=RESTORE_CAPACITY.book_records;
  }else{
    root=records.find(r=>key(r)===id);
    group=root?[root]:[];
    limit=null;
  }
  const blockers=[];
  if(!root)blockers.push({code:'missing_root'});
  const hashes=new Set(group.flatMap(r=>[r.record_object,...r.media_objects]));
  const bytes=[...hashes].reduce((n,h)=>n+(objects.get(h)?.size||0),0);
  const recordMax=Math.max(0,...group.map(r=>objects.get(r.record_object)?.size||0));
  const groupKeys=new Set(group.map(key));
  if(kind==='chat'&&group.some(r=>r.dependencies.some(d=>!groupKeys.has(d))))blockers.push({code:'missing_group_dependency'});
  if(limit!==null&&group.length>limit)blockers.push({code:'group_records',actual:group.length,maximum:limit});
  if(kind!=='record'&&bytes>RESTORE_CAPACITY.group_bytes)blockers.push({code:'group_bytes',actual:bytes,maximum:RESTORE_CAPACITY.group_bytes});
  if(recordMax>RESTORE_CAPACITY.record_bytes)blockers.push({code:'record_bytes',actual:recordMax,maximum:RESTORE_CAPACITY.record_bytes});
  const requestBytes=new TextEncoder().encode(JSON.stringify({manifest,confirm:false})).length;
  if(requestBytes>RESTORE_CAPACITY.request_bytes)blockers.push({code:'request_bytes',actual:requestBytes,maximum:RESTORE_CAPACITY.request_bytes});
  return {kind,records:group.length,bytes,record_max_bytes:recordMax,request_bytes:requestBytes,limits:RESTORE_CAPACITY,blockers,within_known_limits:blockers.length===0,byte_verification_pending:true,statement_budget_pending:true};
}
