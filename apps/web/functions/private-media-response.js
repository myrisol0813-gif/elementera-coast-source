import { securityHeaders } from './http.js';

// MIME and kind are caller-supplied metadata, not proof that bytes are safe
// to render in the authenticated origin. Original bytes are never modified.
const PNG=[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
const JPEG=[0xff,0xd8,0xff];
const at=(bytes,signature,offset=0)=>signature.every((v,i)=>bytes[offset+i]===v);
const ascii=(s)=>Array.from(s,c=>c.charCodeAt(0));
export function privateRasterMime(data,mime) {
  const bytes=data instanceof Uint8Array?data:new Uint8Array(data);
  switch(String(mime||'').toLowerCase()){
    case 'image/png':return at(bytes,PNG)?'image/png':'';
    case 'image/jpeg':return at(bytes,JPEG)?'image/jpeg':'';
    case 'image/webp':return at(bytes,ascii('RIFF'))&&at(bytes,ascii('WEBP'),8)?'image/webp':'';
    case 'image/gif':return at(bytes,ascii('GIF87a'))||at(bytes,ascii('GIF89a'))?'image/gif':'';
    case 'image/bmp':return at(bytes,ascii('BM'))?'image/bmp':'';
    default:return '';
  }
}
function disposition(name,inline){
  const value=String(name||'attachment').replace(/[\u0000-\u001f\u007f/\\"]/g,'_').slice(0,180);
  const fallback=value.replace(/[^\x20-\x7e]/g,'_')||'attachment';
  let encoded;
  try{encoded=encodeURIComponent(value).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());}catch{encoded=encodeURIComponent(fallback);}
  return (inline?'inline':'attachment')+'; filename="'+fallback+'"; filename*=UTF-8\'\''+encoded;
}
export function privateMediaResponse(data,{mime,name,allowInline=true}={}){
  const bytes=data instanceof Uint8Array?data:new Uint8Array(data);
  const raster=allowInline?privateRasterMime(bytes,mime):'';
  return new Response(bytes,{headers:securityHeaders({
    'Content-Type':raster||'application/octet-stream',
    'Content-Length':String(bytes.byteLength),
    'Content-Disposition':disposition(name,Boolean(raster)),
    'Cache-Control':'private, no-store, max-age=0',
    'Vary':'Cookie',
    'Content-Security-Policy':"sandbox; default-src 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Resource-Policy':'same-origin',
    'Referrer-Policy':'no-referrer'
  })});
}
