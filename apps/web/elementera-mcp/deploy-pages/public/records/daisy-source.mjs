// Harry Dacre (1860–1922), Daisy Bell, 1892. Public-domain chorus.
// Original arrangement and synthetic waveform; no samples, voice cloning or historical recording.
// Score reference: https://abcnotation.com/tunePage?a=trillian.mit.edu%2F~jc%2Fmusic%2Fabc%2FVintage%2Fwaltz%2FDaisyBell_G%2F0000
// Public-domain original: https://old-digitalcollections.nypl.org/items/5e66b3e8-d1e3-d471-e040-e00a180654d7
export const phrases=[
 [
  "Daisy, Daisy,",
  [
   [
    74,
    3,
    "d:ey"
   ],
   [
    71,
    3,
    "z:iy"
   ],
   [
    67,
    3,
    "d:ey"
   ],
   [
    62,
    3,
    "z:iy"
   ]
  ]
 ],
 [
  "Give me your answer, do!",
  [
   [
    64,
    1,
    "g:ih:v"
   ],
   [
    66,
    1,
    "m:iy"
   ],
   [
    67,
    1,
    "y:or"
   ],
   [
    64,
    2,
    "_:ae:n"
   ],
   [
    67,
    1,
    "s:er"
   ],
   [
    62,
    4,
    "d:uw"
   ],
   [
    0,
    2,
    ""
   ]
  ]
 ],
 [
  "I'm half crazy,",
  [
   [
    69,
    3,
    "_:ay:m"
   ],
   [
    74,
    3,
    "h:ae:f"
   ],
   [
    71,
    3,
    "k:ey"
   ],
   [
    67,
    3,
    "z:iy"
   ]
  ]
 ],
 [
  "All for the love of you!",
  [
   [
    64,
    1,
    "_:aw:l"
   ],
   [
    66,
    1,
    "f:or"
   ],
   [
    67,
    1,
    "th:ax"
   ],
   [
    69,
    2,
    "l:ah:v"
   ],
   [
    71,
    1,
    "_:ah:v"
   ],
   [
    69,
    4,
    "y:uw"
   ],
   [
    0,
    1,
    ""
   ]
  ]
 ],
 [
  "It won't be a stylish marriage,",
  [
   [
    71,
    1,
    "_:ih:t"
   ],
   [
    72,
    1,
    "w:ow:n"
   ],
   [
    71,
    1,
    "b:iy"
   ],
   [
    69,
    1,
    "_:ax"
   ],
   [
    74,
    2,
    "s:ay"
   ],
   [
    71,
    1,
    "sh:ih"
   ],
   [
    69,
    1,
    "m:ae"
   ],
   [
    67,
    3,
    "r:ih:j"
   ],
   [
    0,
    1,
    ""
   ]
  ]
 ],
 [
  "I can't afford a carriage,",
  [
   [
    69,
    1,
    "_:ay"
   ],
   [
    71,
    2,
    "k:ae:n"
   ],
   [
    67,
    1,
    "_:ax"
   ],
   [
    64,
    2,
    "f:or:d"
   ],
   [
    67,
    1,
    "_:ax"
   ],
   [
    64,
    1,
    "k:ae"
   ],
   [
    62,
    3,
    "r:ih:j"
   ],
   [
    0,
    1,
    ""
   ]
  ]
 ],
 [
  "But you'll look sweet on the seat",
  [
   [
    62,
    1,
    "b:ah:t"
   ],
   [
    67,
    2,
    "y:uw:l"
   ],
   [
    71,
    1,
    "l:uh:k"
   ],
   [
    69,
    1,
    "s:iy:t"
   ],
   [
    0,
    2,
    ""
   ],
   [
    67,
    2,
    "_:aw:n"
   ],
   [
    71,
    1,
    "th:ax"
   ],
   [
    69,
    1,
    "s:iy:t"
   ],
   [
    0,
    1,
    ""
   ]
  ]
 ],
 [
  "Of a bicycle built for two!",
  [
   [
    71,
    0.5,
    "_:ah:v"
   ],
   [
    72,
    0.5,
    "_:ax"
   ],
   [
    74,
    1,
    "b:ay"
   ],
   [
    71,
    1,
    "s:ih"
   ],
   [
    67,
    1,
    "k:ax:l"
   ],
   [
    69,
    2,
    "b:ih:t"
   ],
   [
    62,
    1,
    "f:or"
   ],
   [
    67,
    4,
    "t:uw"
   ],
   [
    0,
    2,
    ""
   ]
  ]
 ]
];
export function renderDaisy(voice){
 const rate=16000,beat=voice?.48:.54,tail=1.2;
 const duration=phrases.flatMap(x=>x[1]).reduce((n,x)=>n+x[1]*beat,tail);
 const count=Math.ceil(duration*rate),b=new Uint8Array(44+count),v=new DataView(b.buffer);
 const ascii=(i,s)=>{for(let j=0;j<s.length;j++)b[i+j]=s.charCodeAt(j)};
 ascii(0,'RIFF');v.setUint32(4,b.length-8,true);ascii(8,'WAVEfmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate,true);v.setUint16(32,1,true);v.setUint16(34,8,true);ascii(36,'data');v.setUint32(40,count,true);
 b.fill(128,44);const tau=2*Math.PI, hz=n=>440*2**((n-69)/12);
 const formants={iy:[300,2300,3000],ih:[420,1950,2550],ey:[500,2050,2650],ae:[730,1700,2500],ax:[500,1450,2450],ah:[650,1200,2500],aw:[550,1000,2400],or:[450,850,2400],ow:[430,900,2400],uw:[300,850,2250],uh:[440,1050,2350],ay:[750,1500,2500],er:[500,1350,1650]};
 let at=0,seed=1729;const lyrics=[];
 for(const [text,notes] of phrases){
   lyrics.push({at_ms:Math.round(at*1000),text});
   for(const [note,beats,phoneme] of notes){
     const dur=beats*beat,start=Math.round(at*rate),end=Math.round((at+dur)*rate);at+=dur;
     if(!note)continue;
     const f=hz(note),[onset,vowel,coda]=phoneme.split(':'),F=formants[vowel]||formants.ax;
     const harmonics=Array.from({length:Math.min(22,Math.floor(7200/f))},(_,i)=>{const k=i+1,x=k*f;return (.11+F.reduce((a,q,j)=>a+Math.exp(-(((x-q)/(j===0?150:260))**2))*(j===0?1:.55),0))/Math.sqrt(k)});
     const norm=harmonics.reduce((a,x)=>a+x,0);
     for(let i=start;i<end;i++){
       const t=(i-start)/rate,env=Math.min(1,t/.035,(dur-t)/.065),phase=tau*f*t;
       let sample;
       if(voice){
         let voiced=0;for(let k=0;k<harmonics.length;k++)voiced+=harmonics[k]*Math.sin((k+1)*phase);
         seed=(Math.imul(seed,1664525)+1013904223)>>>0;
         const noise=seed/2147483648-1,edge=onset!=='_'&&t<.055||coda&&dur-t<.055;
         sample=env*(edge?.20*noise+.20*voiced/norm:.73*voiced/norm);
       }else{
         const bell=(Math.sin(phase)+.34*Math.sin(2*phase)+.12*Math.sin(3*phase))*Math.exp(-t*.85);
         const root=hz(note-12),pad=.17*Math.sin(tau*root*t)+.08*Math.sin(tau*root*1.5*t);
         sample=env*(.48*bell+pad);
       }
       b[44+i]=Math.round(128+Math.max(-1,Math.min(1,sample))*116);
     }
   }
 }
 return {bytes:b,duration_ms:Math.round(count/rate*1000),lyrics:voice?lyrics:[]};
}
