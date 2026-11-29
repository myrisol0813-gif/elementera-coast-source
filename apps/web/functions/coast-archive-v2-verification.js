import { validateArchiveManifest } from './coast-archive-v2-manifest.js';
import { digestBytes } from './coast-archive-v2-chunks.js';
import { ensureArchiveStage,verifyStagedArchiveObject,preflightArchiveSession } from './coast-archive-v2-stage.js';
const MAX_BATCH_OBJECTS=8,MAX_BATCH_BYTES=16*1024*1024;
const check=(ok,message,status=409)=>{if(!ok)throw Object.assign(Error(message),{status});};
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
export const ARCHIVE_VERIFICATION_LIMITS=Object.freeze({objects_per_batch:MAX_BATCH_OBJECTS,bytes_per_batch:MAX_BATCH_BYTES});
async function ensureLedger(db){
  await ensureArchiveStage(db);
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_archive_verified_objects (session_id TEXT NOT NULL, manifest_hash TEXT NOT NULL, object_hash TEXT NOT NULL, verified_at INTEGER NOT NULL, PRIMARY KEY(session_id,manifest_hash,object_hash), FOREIGN KEY(session_id,object_hash) REFERENCES coast_archive_objects(session_id,object_hash) ON DELETE CASCADE)').run();
}
async function identify(db,id,manifest){
  await validateArchiveManifest(manifest);
  const preflight=await preflightArchiveSession(db,id,manifest);
  check(preflight.ready_for_byte_verification,'archive staging incomplete or contains unexpected objects');
  await ensureLedger(db);
  const hash=await digestBytes(new TextEncoder().encode(JSON.stringify(canonical(manifest))));
  return {hash,objects:new Map(manifest.objects.map(o=>[o.object_sha256,o]))};
}
async function report(db,id,hash,objects){
  const rows=(await db.prepare('SELECT object_hash FROM coast_archive_verified_objects WHERE session_id=? AND manifest_hash=?').bind(id,hash).all()).results||[];
  const verified=new Set(rows.map(r=>r.object_hash));
  const pending=[...objects.keys()].filter(h=>!verified.has(h));
  const verifiedBytes=[...objects].reduce((n,[h,o])=>n+(verified.has(h)?o.size:0),0);
  return {manifest_hash:hash,verified_objects:objects.size-pending.length,total_objects:objects.size,verified_bytes:verifiedBytes,total_bytes:[...objects.values()].reduce((n,o)=>n+o.size,0),pending_objects:pending,all_objects_verified:pending.length===0,publication_pending:true,limits:ARCHIVE_VERIFICATION_LIMITS};
}
export async function archiveVerificationStatus(db,id,manifest){
  const {hash,objects}=await identify(db,id,manifest);
  return report(db,id,hash,objects);
}
export async function verifyArchiveObjectBatch(db,id,manifest,hashes){
  const {hash,objects}=await identify(db,id,manifest);
  check(Array.isArray(hashes)&&hashes.length>0&&hashes.length<=MAX_BATCH_OBJECTS&&new Set(hashes).size===hashes.length&&hashes.every(h=>objects.has(h)),'invalid verification batch',400);
  const bytes=hashes.reduce((n,h)=>n+objects.get(h).size,0);
  // A single large object can be read as a stream; multi-object requests are bounded.
  check(hashes.length===1||bytes<=MAX_BATCH_BYTES,'verification batch exceeds byte budget',413);
  for(const objectHash of hashes){
    // Never trust a prior receipt instead of the actual bytes on explicit retry.
    await verifyStagedArchiveObject(db,id,objectHash);
    const row=await db.prepare('INSERT INTO coast_archive_verified_objects(session_id,manifest_hash,object_hash,verified_at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM coast_archive_objects o JOIN coast_archive_sessions s ON s.id=o.session_id WHERE o.session_id=? AND o.object_hash=? AND s.expires_at>?) ON CONFLICT(session_id,manifest_hash,object_hash) DO UPDATE SET verified_at=excluded.verified_at').bind(id,hash,objectHash,Date.now(),id,objectHash,Date.now()).run();
    check(row.meta?.changes===1,'archive verification receipt was not confirmed');
  }
  return report(db,id,hash,objects);
}
