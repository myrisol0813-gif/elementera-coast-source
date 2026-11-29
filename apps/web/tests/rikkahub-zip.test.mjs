import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateRawSync} from 'node:zlib';
import {readRikkaHubZip,openRikkaZip} from '../elementera-mcp/deploy-pages/public/features/chat/rikkahub-zip.js';
const t=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
function crc(b){let n=0xffffffff;for(const x of b)n=t[(n^x)&255]^(n>>>8);return(n^0xffffffff)>>>0;}
function zip(entries){
  const chunks=[],central=[];let offset=0;
  for(const [name,original] of entries){
    const n=Buffer.from(name),b=Buffer.from(original),packed=deflateRawSync(b),h=Buffer.alloc(30),c=Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt16LE(8,8);h.writeUInt32LE(crc(b),14);h.writeUInt32LE(packed.length,18);h.writeUInt32LE(b.length,22);h.writeUInt16LE(n.length,26);
    c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt16LE(8,10);c.writeUInt32LE(crc(b),16);c.writeUInt32LE(packed.length,20);c.writeUInt32LE(b.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
    chunks.push(h,n,packed);central.push(c,n);offset+=h.length+n.length+packed.length;
  }
  const dir=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...chunks,dir,end]);
}
const dir=mkdtempSync(join(tmpdir(),'rikka-zip-test-'));const path=join(dir,'rikka_hub.db'),db=new DatabaseSync(path);
try{
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE ConversationEntity ("id" TEXT PRIMARY KEY,"title" TEXT,"create_at" INTEGER,"update_at" INTEGER,"nodes" TEXT,"folder_id" TEXT); CREATE TABLE message_node ("id" TEXT PRIMARY KEY,"conversation_id" TEXT,"node_index" INTEGER,"messages" TEXT,"select_index" INTEGER);');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.prepare('INSERT INTO ConversationEntity VALUES (?,?,?,?,?,?)').run('window1','合成窗口',1000,2000,'[]',null);
  const long='原文'.repeat(10000);
  const first={id:'u1',role:'user',parts:[{type:'text',text:long}],createdAt:'2026-01-01T08:00:00.123456'};
  const selected={id:'a2',role:'assistant',parts:[{type:'text',text:'回复'},{type:'image',url:'file:///fake/fixture.png'},{type:'reasoning',text:'不迁入'}],createdAt:'2026-01-01T08:00:01',modelId:'fixture-model'};
  db.prepare('INSERT INTO message_node VALUES (?,?,?,?,?)').run('n1','window1',0,JSON.stringify([first]),0);
  db.prepare('INSERT INTO message_node VALUES (?,?,?,?,?)').run('n2','window1',1,JSON.stringify([{...selected,id:'a1'},selected]),1);
  const entries=[['rikka_hub.db',readFileSync(path)],['rikka_hub-wal',readFileSync(path+'-wal')],['settings.json',Buffer.from('not parsed')],['upload/fixture.png',Buffer.from([1,2,3])]];
  const windows=await readRikkaHubZip(zip(entries));
  assert.equal(windows.length,1);assert.equal(windows[0].messages[0].content,long);assert.equal(windows[0].messages[0].created_at,first.createdAt);
  assert.equal(windows[0].messages[1].id,'a2');assert.equal(windows[0].attachments[0].data_base64,'AQID');assert.equal(windows[0].conversion_warnings.length,2);
  assert.deepEqual(windows[0].conversion_errors,[]);
  const missing=await readRikkaHubZip(zip(entries.slice(0,3)));assert.ok(missing[0].conversion_errors.some(x=>x.includes('图片')));
  assert.throws(()=>openRikkaZip(zip([['../bad',Buffer.from('x')]])),/路径/);
  assert.throws(()=>openRikkaZip(zip([['a',Buffer.from('x')],['a',Buffer.from('y')]])),/重复/);
}finally{db.close();rmSync(dir,{recursive:true,force:true});}
console.log('RikkaHub ZIP/WAL parser: ok');
