const WINDOW_MS=5*60*1000;
export const LOGIN_RATE_LIMITS=Object.freeze({window_seconds:300,per_client:12,global:60});
const encoder=new TextEncoder();
async function fingerprint(value,secret){
  const key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
}
export async function reserveLoginAttempt(request,env,{now=Date.now(),scope='login'}={}){
  const db=env.COAST_CHAT_DB;
  if(!db?.prepare||!['login','revoke-all'].includes(scope))throw new Error('login_guard_unavailable');
  // Trust only the ingress-supplied CF header on a Cloudflare deployment.
  // Do not accept X-Forwarded-For or a client-submitted identity.
  const ip=request.headers.get('CF-Connecting-IP')||'unknown';
  const client=await fingerprint('login-rate-v1:'+ip,env.COAST_SESSION_SECRET);
  const bucket=Math.floor(now/WINDOW_MS),retryAfter=Math.max(1,Math.ceil(((bucket+1)*WINDOW_MS-now)/1000));
  await db.prepare('CREATE TABLE IF NOT EXISTS coast_login_attempts (scope TEXT NOT NULL, bucket INTEGER NOT NULL, subject TEXT NOT NULL, attempts INTEGER NOT NULL, PRIMARY KEY(scope,bucket,subject))').run();
  await db.prepare('DELETE FROM coast_login_attempts WHERE (scope,bucket,subject) IN (SELECT scope,bucket,subject FROM coast_login_attempts WHERE bucket<? LIMIT 100)').bind(bucket-2).run();
  const take=async(subject,limit)=>{
    const row=await db.prepare('INSERT INTO coast_login_attempts(scope,bucket,subject,attempts) VALUES(?,?,?,1) ON CONFLICT(scope,bucket,subject) DO UPDATE SET attempts=attempts+1 WHERE attempts<? RETURNING attempts').bind(scope,bucket,subject,limit).first();
    return Boolean(row);
  };
  if(!await take(client,LOGIN_RATE_LIMITS.per_client))return {allowed:false,retryAfter};
  if(!await take('global',LOGIN_RATE_LIMITS.global))return {allowed:false,retryAfter};
  return {allowed:true,retryAfter};
}
export function turnstileConfig(env){
  if(String(env.COAST_TURNSTILE_ENABLED||'').toLowerCase()!=='true')return {enabled:false};
  const sitekey=String(env.COAST_TURNSTILE_SITE_KEY||'').trim(),secret=String(env.COAST_TURNSTILE_SECRET_KEY||'').trim();
  const hostname=String(env.COAST_TURNSTILE_HOSTNAME||'').trim().toLowerCase();
  if(!sitekey||!secret||!/^[a-z0-9.-]+$/.test(hostname)||!hostname.includes('.'))throw new Error('turnstile_not_configured');
  return {enabled:true,sitekey,secret,hostname};
}
export async function verifyLoginChallenge(token,config,{fetcher=fetch}={}){
  if(!config.enabled)return true;
  if(typeof token!=='string'||!token||token.length>2048)return false;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),8000);
  try{
    const res=await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
      method:'POST',body:new URLSearchParams({secret:config.secret,response:token}),signal:controller.signal,redirect:'error'});
    if(!res.ok)throw new Error('turnstile_unavailable');
    const result=await res.json();
    return result.success===true&&result.hostname===config.hostname&&result.action==='owner_login';
  }finally{clearTimeout(timer);}
}
