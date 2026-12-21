// Presentation only. Never include these preferences in playback snapshots.
export const recordSkies = {
  rose: ['暮玫瑰', '#783e52', '#351f32', '#ffc49e', '#ffe4d5'],
  amber: ['壁炉夜', '#844734', '#291923', '#ffb460', '#ffe4bc'],
  lunar: ['月下鸢尾', '#544369', '#201c39', '#c4afff', '#ede0ff'],
  night: ['深蓝星河', '#283f69', '#10172e', '#86ccff', '#d2edff']
};
export const recordSky = id => Object.hasOwn(recordSkies,id) ? id : 'rose';
export const currentSky = () => recordSky(localStorage.getItem('coast.records.sky'));
export const saveSky = id => localStorage.setItem('coast.records.sky',recordSky(id));

// Milliseconds, stable IDs and actual device observations; no media bytes in snapshots.
export function parseLrc(text) {
 const lines=[];
 for(const row of String(text).split(/\r?\n/)){
  const tags=[...row.matchAll(/\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
  const body=row.replace(/\[\d+:\d{2}(?:[.:]\d{1,3})?\]/g,'').trim();
  for(const t of tags) if(body && +t[2]<60) lines.push({at_ms:(+t[1]*60 + +t[2])*1000 + Number((t[3]||'').padEnd(3,'0')),text:body});
 }
 return lines.sort((a,b)=>a.at_ms-b.at_ms);
}
export function lyricWindow(track, position) {
 if(track?.lyrics_kind!=='timed') return null;
 const lines=track.lyrics||[]; let i=-1;
 for(let j=0;j<lines.length&&lines[j].at_ms<=position;j++)i=j;
 return {previous:lines[i-1]||null,current:lines[i]||null,next:lines[i+1]||null};
}
export function playbackSnapshot(track, state, position, duration, captured=Date.now()) {
 const ms=n=>Number.isFinite(n)?Math.max(0,Math.round(n)):null;
 return {schema:1,track_id:track?.id||null,title:track?.title||null,version:track?.version||null,state,position_ms:ms(position),duration_ms:ms(duration),captured_at_ms:captured,lyrics_kind:track?.lyrics_kind||'none',lyrics:lyricWindow(track,position)};
}
