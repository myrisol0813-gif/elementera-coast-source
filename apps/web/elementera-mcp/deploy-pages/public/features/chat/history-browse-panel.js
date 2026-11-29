import {createSegmentedHistoryReader} from './history-segment-reader.js';
// Independent read-only surface; no history cache, composer or save callback.
export function createHistoryBrowsePanel({readerFactory=createSegmentedHistoryReader,documentRef=document}={}){
  let active=null;
  function close(){if(!active)return;const a=active;active=null;a.controller.abort();if(a.dialog.open)a.dialog.close();a.dialog.remove();}
  function el(tag,text,cls){const node=documentRef.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;}
  function button(text,action){const b=el('button',text);b.type='button';b.addEventListener('click',action);return b;}
  async function open(conversationId,title){
    close();const reader=readerFactory(conversationId),controller=new AbortController(),signal=controller.signal;
    const dialog=el('dialog',undefined,'rikka-import-preview history-browse-panel');dialog.setAttribute('aria-label','只读历史浏览');
    const a={dialog,controller};active=a;let page=null,busy=false;
    const heading=el('h3',title||'聊天历史'),note=el('p','只读浏览已保存的版本，不修改聊天、分支或草稿。单页20轮，单轮上限16 MiB。');
    const status=el('p','正在读取目录…');status.setAttribute('role','status');
    const rows=el('div',undefined,'rikka-preview-rows'),detail=el('section',undefined,'history-browse-detail'),actions=el('div',undefined,'rikka-preview-actions');
    const older=button('更早的记录',()=>void load(page?.next_before??null)),restart=button('重新读取最新',()=>void load(null)),exit=button('关闭',close);
    actions.append(older,restart,exit);dialog.append(heading,note,status,rows,actions,detail);
    const alive=()=>active===a&&!signal.aborted;
    function sync(){older.disabled=busy||!page||page.next_before===null;restart.disabled=busy;for(const b of rows.querySelectorAll('button'))b.disabled=busy;}
    function failure(e){if(alive())status.textContent=e?.type==='history_changed'?'历史已变化，请重新读取最新目录。':'读取失败：'+(e?.message||'校验未通过');}
    async function show(meta){
      if(busy||!page||!alive())return;busy=true;sync();detail.replaceChildren();status.textContent='正在验证第 '+(meta.position+1)+' 轮…';
      try{
        const turn=await reader.turn(meta,page.history_revision,{signal});if(!alive())return;
        detail.append(el('h4','第 '+(meta.position+1)+' 轮 · 全部分支'));
        const append=(label,v)=>{const card=el('article',undefined,'rikka-preview-row history-browse-message'),body=el('div');body.append(el('strong',label),el('p',typeof v?.content==='string'?v.content:''));const count=Array.isArray(v?.attachments)?v.attachments.length:0;if(count)body.append(el('small','附件引用：'+count+' 项（此处不加载原件）'));card.append(body);detail.append(card);};
        for(const [i,v] of (turn.user?.variants||[]).entries())append('屋主版本 '+(i+1),v);
        for(const [key,variants] of Object.entries(turn.assistant?.variantsByUserVariant||{}))for(const [i,v] of variants.entries())append('回复分支 '+(Number(key)+1)+' · 版本 '+(i+1),v);
        status.textContent='本轮校验通过。仅显示已保存正文与附件引用。';
      }catch(e){failure(e);}finally{if(alive()){busy=false;sync();}}
    }
    async function load(before){
      if(busy||!alive())return;busy=true;sync();status.textContent='正在读取目录…';
      try{const next=await reader.page({limit:20,...(before!==null?{before,revision:page.history_revision}:{}),signal});if(!alive())return;
        page=next;rows.replaceChildren();detail.replaceChildren();
        for(const meta of page.turns)rows.append(button('第 '+(meta.position+1)+' 轮 · '+Math.ceil(meta.byte_length/1024)+' KiB',()=>void show(meta)));
        status.textContent=page.turns.length?'第 '+(page.turns[0].position+1)+'–'+(page.turns.at(-1).position+1)+' 轮，共 '+page.total_turns+' 轮。':'此窗口暂无历史。';
      }catch(e){failure(e);}finally{if(alive()){busy=false;sync();}}
    }
    dialog.addEventListener('cancel',e=>{e.preventDefault();close();});dialog.addEventListener('close',()=>{if(active===a)close();});
    documentRef.body.append(dialog);dialog.showModal();await load(null);
  }
  return {open,close};
}
