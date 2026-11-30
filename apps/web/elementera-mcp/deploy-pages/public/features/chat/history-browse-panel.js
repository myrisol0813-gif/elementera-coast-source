import {createSelectedHistoryClient} from './history-selected-client.js';
function browserStorage(){return globalThis.localStorage;}
// Independent read-only surface; no history cache, composer or save callback.
export function createHistoryBrowsePanel({readerFactory=null,clientFactory=createSelectedHistoryClient,storageFactory=browserStorage,documentRef=document}={}){
  let active=null;
  function close(){if(!active)return;const a=active;active=null;a.controller.abort();if(a.dialog.open)a.dialog.close();a.dialog.remove();}
  function el(tag,text,cls){const node=documentRef.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;}
  function button(text,action){const b=el('button',text);b.type='button';b.addEventListener('click',action);return b;}
  async function open(conversationId,title,hit=null){
    close();let client=null,storageUnavailable=false;
    if(!readerFactory)try{const storage=storageFactory();if(!storage)throw Error('storage unavailable');client=clientFactory(conversationId,{storage});}catch{storageUnavailable=true;}
    const reader=readerFactory?readerFactory(conversationId):client||clientFactory(conversationId),controller=new AbortController(),signal=controller.signal;
    const dialog=el('dialog',undefined,'rikka-import-preview history-browse-panel');dialog.setAttribute('aria-label','只读历史浏览');
    const a={dialog,controller};active=a;let page=null,busy=false;
    const heading=el('h3',title||'聊天历史'),note=el('p','浏览已保存的版本，不覆盖聊天、分支或草稿。单页20轮，单轮上限16 MiB。');
    const status=el('p','正在读取目录…');status.setAttribute('role','status');
    const rows=el('div',undefined,'rikka-preview-rows'),detail=el('section',undefined,'history-browse-detail'),actions=el('div',undefined,'rikka-preview-actions');
    const older=button('更早的记录',()=>void load(page?.next_before??null)),restart=button('重新读取最新',()=>void load(null)),exit=button('关闭',close);
    const recovery=el('section',undefined,'history-browse-detail'),recoveryRows=el('div',undefined,'rikka-preview-rows'),recoveryStatus=el('p'),original=el('pre');
    recovery.hidden=true;original.hidden=true;recoveryStatus.setAttribute('role','status');
    recovery.append(el('h4','本机待确认保存'),el('p','原请求保存在本浏览器。保存可以重试，生成仅查询状态；不会自动调用模型。'),recoveryStatus,recoveryRows,original);
    actions.append(older,restart,exit);dialog.append(heading,note,status,recovery,rows,actions,detail);
    const alive=()=>active===a&&!signal.aborted;
    function sync(){older.disabled=busy||!page||page.next_before===null;restart.disabled=busy;for(const b of rows.querySelectorAll('button'))b.disabled=busy;for(const b of recoveryRows.querySelectorAll('button'))b.disabled=busy||(b.dataset.retry==='true'&&page?.write_contract?.version!==1);}
    function failure(e){if(alive())status.textContent=e?.type==='history_changed'?'历史已变化，请重新读取最新目录。':'读取失败：'+(e?.message||'校验未通过');}
    async function show(meta,target=null){
      if(busy||!page||!alive())return;busy=true;sync();detail.replaceChildren();status.textContent='正在验证第 '+(meta.position+1)+' 轮…';
      try{
        const turn=await reader.turn(meta,page.history_revision,{signal});if(!alive())return;
        detail.append(el('h4','第 '+(meta.position+1)+' 轮 · 全部分支'));
        let located=null;
        const append=(label,v)=>{const card=el('article',undefined,'rikka-preview-row history-browse-message'),body=el('div');if(target&&v?.id===target.message_id&&v.hidden!==true){card.classList.add('coast-search-target');located=card;}body.append(el('strong',label),el('p',typeof v?.content==='string'?v.content:''));const count=Array.isArray(v?.attachments)?v.attachments.length:0;if(count)body.append(el('small','附件引用：'+count+' 项（此处不加载原件）'));card.append(body);detail.append(card);};
        for(const [i,v] of (turn.user?.variants||[]).entries())append('屋主版本 '+(i+1),v);
        for(const [key,variants] of Object.entries(turn.assistant?.variantsByUserVariant||{}))for(const [i,v] of variants.entries())append('回复分支 '+(Number(key)+1)+' · 版本 '+(i+1),v);
        if(target&&!located){detail.replaceChildren();status.textContent='原消息已不存在或隐藏，请重新搜索。';return false;}
        status.textContent=target?'已定位原消息版本；未修改任何分支。':'本轮校验通过。仅显示已保存正文与附件引用。';
        located?.scrollIntoView?.({block:'center'});return true;
      }catch(e){failure(e);}finally{if(alive()){busy=false;sync();}}
    }
    async function refreshRecovery(){
      if(!alive())return;
      recoveryRows.replaceChildren();original.hidden=true;original.textContent='';
      if(storageUnavailable){recovery.hidden=false;recoveryStatus.textContent='本机存储不可读取，无法确认是否有待保存记录。';return;}
      if(!client?.pending)return;
      try{
        const pending=await client.pending();if(!alive())return;
        recovery.hidden=pending.length===0;
        recoveryStatus.textContent=page?.write_contract?.version===1?'请选择需要确认的原保存请求。':'当前窗口未开放分段写入，仅可查看原请求。';
        for(const item of pending){
          const row=el('article',undefined,'rikka-preview-row'),body=el('div'),buttons=el('div',undefined,'rikka-preview-actions');
          body.append(el('strong',({append:'新增轮次',replace:'替换轮次',delete:'删除轮次',generate:'待确认生成'})[item.kind]),el('small','操作 '+item.operationId));
          const inspect=button('查看原请求',async()=>{if(busy||!alive())return;busy=true;sync();try{const op=await client.recover(item.operationId);if(alive()){original.textContent=op.body;original.hidden=false;}}catch(e){if(alive())recoveryStatus.textContent=e.message||'原请求校验失败。';}finally{if(alive()){busy=false;sync();}}});
          const retry=button(item.kind==='generate'?'查询生成状态':'重试原保存',async()=>{
            if(item.kind==='generate'){
              if(busy||!alive())return;busy=true;sync();
              let result=null;
              try{result=await client.inspectGeneration(await client.recover(item.operationId),{signal});}
              catch(e){if(alive())recoveryStatus.textContent=e.message||'生成状态未确认。';}
              finally{if(alive()){busy=false;sync();}}
              if(!alive()||!result)return;
              if(result.status==='completed'){
                await load(null);
                if(alive()){recovery.hidden=false;recoveryStatus.textContent=result.recovery_pending?'生成已保存，本机清理未完成。':'原生成已保存，未再次调用模型。';}
              }else recoveryStatus.textContent=result.status==='not_claimed'?'尚未查到生成认领，原请求保留；未重新调用模型。':'原生成已认领，结果尚未确认；未重新调用模型。';
              return;
            }
            if(busy||!alive()||page?.write_contract?.version!==1)return;
            busy=true;sync();recoveryStatus.textContent='正在确认原保存请求…';
            let receipt=null;
            try{const op=await client.recover(item.operationId);receipt=await client.submit(op,{signal});}
            catch(e){if(alive())recoveryStatus.textContent=e?.type==='history_changed'?'历史版本已变化，原请求仍保留。':'保存未确认，原请求仍保留：'+(e?.message||'未知错误');}
            finally{if(alive()){busy=false;sync();}}
            if(!alive()||!receipt)return;
            await load(null);
            if(alive()){
              recovery.hidden=false;
              recoveryStatus.textContent=receipt.recovery_pending?'服务端已确认，本机清理未完成。':'原保存已确认，未重复新增消息。';
            }
          });
          retry.dataset.retry=item.kind==='generate'?'false':'true';buttons.append(inspect,retry);body.append(buttons);row.append(body);recoveryRows.append(row);
        }
      }catch(e){if(alive()){recovery.hidden=false;recoveryStatus.textContent='本机待确认记录无法校验，未重发：'+(e?.message||'未知错误');}}
    }
    async function load(before,revision=null){
      if(busy||!alive())return;busy=true;sync();status.textContent='正在读取目录…';
      try{const next=await reader.page({limit:20,...(before!==null?{before,revision:revision||page.history_revision}:{}),signal});if(!alive())return;
        page=next;rows.replaceChildren();detail.replaceChildren();
        for(const meta of page.turns)rows.append(button('第 '+(meta.position+1)+' 轮 · '+Math.ceil(meta.byte_length/1024)+' KiB',()=>void show(meta)));
        status.textContent=page.turns.length?'第 '+(page.turns[0].position+1)+'–'+(page.turns.at(-1).position+1)+' 轮，共 '+page.total_turns+' 轮。':'此窗口暂无历史。';
      }catch(e){failure(e);return false;}finally{if(alive()){await refreshRecovery();if(alive()){busy=false;sync();}}}
      return alive();
    }
    dialog.addEventListener('cancel',e=>{e.preventDefault();close();});dialog.addEventListener('close',()=>{if(active===a)close();});
    documentRef.body.append(dialog);dialog.showModal();
    if(hit){
      if(hit.conversation_id!==conversationId||hit.history_source!=='d1-segmented-v1'||!Number.isSafeInteger(hit.history_position)||hit.history_position<0||hit.history_position>=Number.MAX_SAFE_INTEGER||!/^[a-f0-9]{64}$/.test(hit.history_revision||'')||typeof hit.turn_id!=='string'||typeof hit.message_id!=='string'){status.textContent='搜索定位信息无效，请重新搜索。';return false;}
      if(!await load(hit.history_position+1,hit.history_revision))return false;
      if(!alive()||page.history_revision!==hit.history_revision){if(alive())status.textContent='历史版本已变化，请重新搜索。';return false;}
      const meta=page.turns.find(t=>t.position===hit.history_position&&t.turn_id===hit.turn_id);
      if(!meta){status.textContent='原轮次已不存在，请重新搜索。';return false;}
      return await show(meta,hit)===true;
    }
    return await load(null);
  }
  return {open,close};
}
