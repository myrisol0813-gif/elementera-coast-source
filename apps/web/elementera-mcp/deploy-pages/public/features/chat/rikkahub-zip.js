// Read-only RikkaHub ZIP32/SQLite adapter. Never loads settings.json, executes SQL,
// follows remote URLs or writes into the source database. No third-party runtime.
const MAX=128*1024*1024, td=new TextDecoder('utf-8',{fatal:true});
function check(ok,msg){if(!ok)throw new Error(msg);}
const view=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);
const u16=(b,p)=>view(b).getUint16(p),u32=(b,p)=>view(b).getUint32(p);
const eq=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const crcTable=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
function crc(b){let n=0xffffffff;for(const x of b)n=crcTable[(n^x)&255]^(n>>>8);return(n^0xffffffff)>>>0;}
export function openRikkaZip(raw){
  const b=raw instanceof Uint8Array?raw:new Uint8Array(raw),v=view(b);
  const w=p=>v.getUint16(p,true),d=p=>v.getUint32(p,true);
  check(b.length<=MAX&&b.length>=22,'ZIP 文件大小无效或超过 128 MiB。');
  let end=-1;
  for(let p=b.length-22;p>=Math.max(0,b.length-65557);p--)if(d(p)===0x06054b50&&p+22+w(p+20)===b.length){end=p;break;}
  check(end>=0,'找不到完整 ZIP 目录。');
  const count=w(end+10),size=d(end+12),start=d(end+16);
  check(w(end+4)===0&&w(end+6)===0&&w(end+8)===count&&count<=10000&&start+size===end,'不支持分卷、ZIP64 或超限目录。');
  let p=start,total=0;const files=new Map();
  for(let i=0;i<count;i++){
    check(p+46<=end&&d(p)===0x02014b50,'ZIP 目录损坏。');
    const flag=w(p+8),method=w(p+10),hash=d(p+16),packed=d(p+20),plain=d(p+24),nl=w(p+28),extra=w(p+30),comment=w(p+32),off=d(p+42);
    check(w(p+34)===0&&p+46+nl+extra+comment<=end&&off+30<=start,'ZIP 记录边界错误。');
    const name=td.decode(b.subarray(p+46,p+46+nl));
    check(name&&name.length<=1000&&!name.startsWith('/')&&!name.includes('\\')&&!name.includes('\0')&&!name.split('/').includes('..')&&!files.has(name),'ZIP 路径不安全或重复。');
    check(!(flag&1)&&(method===0||method===8)&&plain<=MAX&&packed<=MAX,'不支持加密或其他 ZIP 压缩格式。');
    total+=plain;check(total<=MAX,'ZIP 解压总大小超过 128 MiB。');
    check(d(off)===0x04034b50&&w(off+8)===method&&w(off+6)===flag,'ZIP 本地文件头不匹配。');
    const lnl=w(off+26),lex=w(off+28),at=off+30+lnl+lex;
    check(at+packed<=start&&td.decode(b.subarray(off+30,off+30+lnl))===name,'ZIP 本地文件名或边界不匹配。');
    files.set(name,{method,hash,packed,plain,at});p+=46+nl+extra+comment;
  }
  check(p===end,'ZIP 目录长度不一致。');
  return {names:[...files.keys()],async get(name){
    const f=files.get(name);if(!f)return null;
    const bytes=b.subarray(f.at,f.at+f.packed);let out;
    if(f.method===0){check(f.packed===f.plain,'ZIP 原件长度不符。');out=bytes;}
    else{
      check(typeof DecompressionStream==='function','当前浏览器不支持本机 ZIP 解压，请使用新版浏览器或兼容 JSON。');
      let reader;try{reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();}catch{throw Error('当前浏览器不支持原始 DEFLATE，请使用兼容 JSON。');}
      out=new Uint8Array(f.plain);let at=0;
      try{for(;;){const next=await reader.read();if(next.done)break;check(at+next.value.length<=out.length,'ZIP 解压超过声明大小。');out.set(next.value,at);at+=next.value.length;}check(at===out.length,'ZIP 解压长度不符。');}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    }
    check(crc(out)===f.hash,'ZIP 原件 CRC 校验失败。');return out;
  }};
}
function checksum(b,le,s=[0,0]){const d=view(b);let [a,c]=s;check(b.length%8===0,'WAL 校验长度错误。');for(let i=0;i<b.length;i+=8){a=(a+d.getUint32(i,le)+c)>>>0;c=(c+d.getUint32(i+4,le)+a)>>>0;}return[a,c];}
export function openRikkaDatabase(raw,wal){
  check(raw.length>=100&&td.decode(raw.slice(0,16))==='SQLite format 3\0','不是 SQLite 3 数据库。');
  let ps=u16(raw,16);if(ps===1)ps=65536;
  check(ps>=512&&ps<=65536&&(ps&(ps-1))===0&&raw.length%ps===0&&raw.length<=MAX,'SQLite 页大小或长度无效。');
  check(u32(raw,56)===1,'目前仅支持 UTF-8 SQLite。');
  let max=raw.length/ps,commits=0;const pages=new Map(),pending=new Map();
  if(wal&&wal.length){
    check(wal.length>=32,'WAL 文件不完整。');const magic=u32(wal,0),le=magic===0x377f0682;
    check((le||magic===0x377f0683)&&u32(wal,8)===ps,'WAL 标识或页大小错误。');
    let s=checksum(wal.slice(0,24),le);check(s[0]===u32(wal,24)&&s[1]===u32(wal,28),'WAL 头校验失败。');
    for(let off=32;off+24+ps<=wal.length;off+=24+ps){
      if(!eq(wal.slice(off+8,off+16),wal.slice(16,24)))break;
      const n=u32(wal,off),size=u32(wal,off+4);check(n>0&&n<=MAX/ps,'WAL 页号超限。');
      const body=wal.subarray(off+24,off+24+ps),next=checksum(body,le,checksum(wal.subarray(off,off+8),le,s));
      if(next[0]!==u32(wal,off+16)||next[1]!==u32(wal,off+20))break;
      s=next;pending.set(n,body);
      if(size){check(size<=MAX/ps,'WAL 提交超限。');for(const [k,v]of pending)pages.set(k,v);pending.clear();max=size;for(const k of pages.keys())if(k>max)pages.delete(k);commits++;}
    }
    check(commits>0||pending.size===0,'WAL 没有完整提交，请重新备份。');
  }
  const usable=ps-raw[20];check(usable>=480,'SQLite 保留页异常。');
  function page(n){check(Number.isInteger(n)&&n>0&&n<=max,'SQLite 页号错误。');const p=pages.get(n)||raw.subarray((n-1)*ps,n*ps);check(p.length===ps,'SQLite 数据库缺页。');return p;}
  function varint(b,o){let n=0n;for(let i=0;i<9;i++){check(o+i<b.length,'SQLite varint 截断。');const v=b[o+i];if(i===8)return[n*256n+BigInt(v),o+9];n=n*128n+BigInt(v&127);if(!(v&128))return[n,o+i+1];}throw Error('SQLite varint 错误。');}
  function num(n){check(n<=BigInt(Number.MAX_SAFE_INTEGER),'SQLite 整数超限。');return Number(n);}
  let readBytes=0;
  function payload(p,o,n){
    readBytes+=n;check(n<=MAX&&readBytes<=MAX,'SQLite 读取总量超限。');
    const x=usable-35,m=Math.floor((usable-12)*32/255)-23,k=m+(n-m)%(usable-4),local=n<=x?n:k<=x?k:m;
    check(o+local<=usable,'SQLite 记录截断。');if(local===n)return p.subarray(o,o+n);
    const out=new Uint8Array(n);out.set(p.subarray(o,o+local));let next=u32(p,o+local),at=local;const visited=new Set();
    while(at<n){check(!visited.has(next),'SQLite 溢出链循环。');visited.add(next);const q=page(next),take=Math.min(usable-4,n-at);out.set(q.subarray(4,4+take),at);at+=take;next=u32(q,0);}
    return out;
  }
  function record(b){
    let [hs,o]=varint(b,0);const end=num(hs),types=[];check(end>=o&&end<=b.length,'SQLite 记录头异常。');
    while(o<end){const [v,next]=varint(b,o);types.push(num(v));o=next;}check(o===end,'SQLite 记录头异常。');
    let at=end;return types.map(t=>{
      const len=t===0||t===8||t===9?0:t<=6?[0,1,2,3,4,6,8][t]:t===7?8:t>=12?Math.floor((t-12)/2):-1;
      check(len>=0&&at+len<=b.length,'SQLite 字段异常。');const p=b.subarray(at,at+len);at+=len;
      if(t===0)return null;if(t===8||t===9)return t-8;if(t>=13&&t%2)return td.decode(p);if(t>=12)return p;if(t===7)return view(p).getFloat64(0);
      let v=0n;for(const x of p)v=v*256n+BigInt(x);if(p[0]&128)v-=1n<<BigInt(len*8);check(v>=BigInt(Number.MIN_SAFE_INTEGER)&&v<=BigInt(Number.MAX_SAFE_INTEGER),'SQLite 整数超限。');return Number(v);
    });
  }
  function table(r){
    const out=[],visited=new Set();
    function walk(n,depth){check(depth<64&&!visited.has(n),'SQLite B-tree 异常。');visited.add(n);const p=page(n),h=n===1?100:0,t=p[h],count=u16(p,h+3);check(t===5||t===13,'仅支持普通 SQLite 表。');const hdr=t===5?12:8;check(h+hdr+count*2<=usable,'SQLite 页索引异常。');
      for(let i=0;i<count;i++){const at=u16(p,h+hdr+i*2);check(at>=h+hdr+count*2&&at<usable,'SQLite 页指针异常。');if(t===5)walk(u32(p,at),depth+1);else{const[len,q]=varint(p,at),[,o]=varint(p,q);out.push(record(payload(p,o,num(len))));check(out.length<=200000,'SQLite 记录数量超限。');}}
      if(t===5)walk(u32(p,h+8),depth+1);
    }
    walk(r,0);return out;
  }
  const schema=table(1);return {commits,table(name,columns){
    const s=schema.find(r=>r[0]==='table'&&r[1]===name);check(s&&typeof s[4]==='string','找不到 RikkaHub 表 '+name);
    // Room's exported schema quotes each column. Fail closed on unknown layout.
    const names=[...s[4].matchAll(/(?:\(|,)\s*[\x60"]([^\x60"]+)[\x60"]\s+(?:TEXT|INTEGER|REAL|BLOB|NUMERIC)/gi)].map(x=>x[1]);
    check(columns.every(c=>names.includes(c)),'不支持的 RikkaHub 表结构：'+name);
    return table(s[3]).map(row=>Object.fromEntries(columns.map(c=>[c,row[names.indexOf(c)]])));
  }};
}
const MIME={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',avif:'image/avif'};
const safeId=s=>typeof s==='string'&&/^[A-Za-z0-9_.:-]{1,120}$/.test(s);
function base64(b){let s='';for(let i=0;i<b.length;i+=32768)s+=String.fromCharCode(...b.subarray(i,i+32768));return btoa(s);}
async function sha(b){check(globalThis.crypto?.subtle,'浏览器不支持原件校验。');return [...new Uint8Array(await crypto.subtle.digest('SHA-256',b))].map(x=>x.toString(16).padStart(2,'0')).join('');}
export async function readRikkaHubZip(bytes){
  const z=openRikkaZip(bytes),db=await z.get('rikka_hub.db');check(db,'没有找到 RikkaHub 原始数据库 rikka_hub.db。');
  const wal=await z.get('rikka_hub-wal')||await z.get('rikka_hub.db-wal'),sql=openRikkaDatabase(db,wal);
  const convs=sql.table('ConversationEntity',['id','title','create_at','update_at','nodes','folder_id']);
  const nodes=sql.table('message_node',['id','conversation_id','node_index','messages','select_index']);
  check(convs.length<=1000,'每批最多 1000 个窗口。');
  const by=new Map(),windowIds=new Set(convs.map(c=>c.id));
  for(const n of nodes){check(windowIds.has(n.conversation_id),'存在没有所属窗口的消息节点。');if(!by.has(n.conversation_id))by.set(n.conversation_id,[]);by.get(n.conversation_id).push(n);}
  const result=[];let mediaBytes=0;
  for(const c of convs){
    check(safeId(c.id),'窗口 ID 无效。');
    const list=(by.get(c.id)||[]).sort((a,b)=>a.node_index-b.node_index);
    const messages=[],attachments=[],warnings=[],blocking=[];let alternatives=0,nontext=0,empty=0,missing=0;
    const seen=new Set(),positions=new Set();
    if(!list.length&&JSON.parse(c.nodes||'[]').length)blocking.push('旧版内嵌消息格式暂不支持');
    for(const n of list){
      check(Number.isInteger(n.node_index)&&!positions.has(n.node_index),'消息节点排序无效。');positions.add(n.node_index);
      const choices=JSON.parse(n.messages);check(Array.isArray(choices)&&Number.isInteger(n.select_index)&&choices[n.select_index],'消息版本选择无效。');
      alternatives+=choices.length-1;const m=choices[n.select_index];
      check(safeId(m.id)&&!seen.has(m.id),'消息 ID 无效或重复。');seen.add(m.id);
      if(!['user','assistant'].includes(m.role)){blocking.push('存在不支持的消息角色');continue;}
      check(Array.isArray(m.parts),'消息内容结构未知。');
      const content=m.parts.filter(p=>p.type==='text').map(p=>{check(typeof p.text==='string','正文非文本。');return p.text;}).join('');
      const refs=[];
      for(const [i,p] of m.parts.entries()){
        if(p.type==='text')continue;
        if(['reasoning','tool','tool_call','tool_result'].includes(p.type)){nontext++;continue;}
        if(p.type!=='image'){blocking.push('存在当前不支持的附件或消息部件：'+String(p.type).slice(0,60));continue;}
        const name=String(p.url||'').split('/').pop(),mime=MIME[name.split('.').pop()?.toLowerCase()],files=z.names.filter(x=>x.startsWith('upload/')&&x.split('/').pop()===name);
        if(!mime||files.length!==1){missing++;continue;}
        const data=await z.get(files[0]);mediaBytes+=data.length;check(mediaBytes<=MAX,'引用附件总量超限。');
        const id='r_'+m.id+'_'+i,hash=await sha(data);
        attachments.push({id,name,mime_type:mime,byte_length:data.length,sha256:hash,data_base64:base64(data)});refs.push({id,name,mime_type:mime});
      }
      if(!content.trim()&&!refs.length){empty++;continue;}
      messages.push({id:m.id,role:m.role,content,created_at:m.createdAt||null,...(m.modelId?{model_id:m.modelId}:{}),...(refs.length?{attachments:refs}:{})});
    }
    if(alternatives)warnings.push('未选中的历史回复版本 '+alternatives+' 个（保留原 ZIP，不写入当前聊天）');
    if(nontext)warnings.push('思考或工具等非正文部件 '+nontext+' 个（保留原 ZIP，不补造）');
    if(empty)warnings.push('无可迁入正文/附件的节点 '+empty+' 个');
    if(missing)blocking.push('缺失或不支持的图片原件 '+missing+' 个');
    result.push({source_window_id:c.id,title:c.title||'未命名窗口',source_created_at_ms:c.create_at,source_updated_at_ms:c.update_at,source_folder_id:c.folder_id,messages,attachments,conversion_warnings:warnings,conversion_errors:[...new Set(blocking)]});
  }
  return result;
}
