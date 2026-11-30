import {appendTurn} from '../chat-state.js';
import {API} from '../../core/api.js';
import {createSelectedHistoryClient} from './history-selected-client.js';
function browserStorage(){return globalThis.localStorage;}
// Independent paged surface. No full history cache or legacy save callback.
export function createHistoryBrowsePanel({readerFactory=null,clientFactory=createSelectedHistoryClient,storageFactory=browserStorage,documentRef=document,generationOptions=()=>null}={}){
  let active=null;
  function close(){if(!active)return;const a=active;active=null;a.controller.abort();if(a.dialog.open)a.dialog.close();a.dialog.remove();}
  function el(tag,text,cls){const node=documentRef.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;}
  function button(text,action){const b=el('button',text);b.type='button';b.addEventListener('click',action);return b;}
  async function open(conversationId,title,hit=null){
    close();let client=null,storageUnavailable=false;
    if(!readerFactory)try{const storage=storageFactory();if(!storage)throw Error('storage unavailable');client=clientFactory(conversationId,{storage});}catch{storageUnavailable=true;}
    const reader=readerFactory?readerFactory(conversationId):client||clientFactory(conversationId),controller=new AbortController(),signal=controller.signal;
    const dialog=el('dialog',undefined,'rikka-import-preview history-browse-panel');dialog.setAttribute('aria-label','只读历史浏览');
    const a={dialog,controller};active=a;let page=null,busy=false,latest=false,pendingCount=null,latestTurn=null;
    const heading=el('h3',title||'聊天历史'),note=el('p','浏览已保存的版本，不覆盖聊天、分支或草稿。单页20轮，单轮上限16 MiB。');
    const status=el('p','正在读取目录…');status.setAttribute('role','status');
    const rows=el('div',undefined,'rikka-preview-rows'),detail=el('section',undefined,'history-browse-detail'),actions=el('div',undefined,'rikka-preview-actions');
    const older=button('更早的记录',()=>void load(page?.next_before??null)),restart=button('重新读取最新',()=>void load(null)),exit=button('关闭',close);
    const recovery=el('section',undefined,'history-browse-detail'),recoveryRows=el('div',undefined,'rikka-preview-rows'),recoveryStatus=el('p'),original=el('pre');
    recovery.hidden=true;original.hidden=true;recoveryStatus.setAttribute('role','status');
    recovery.append(el('h4','本机待确认保存'),el('p','原请求保存在本浏览器。保存可以重试，生成仅查询状态；不会自动调用模型。'),recoveryStatus,recoveryRows,original);
    const compose=el('section',undefined,'history-browse-detail'),composeStatus=el('p'),draft=el('textarea'),modelLabel=el('p');
    const draftKey='coast.history.selected.draft.v1.'+encodeURIComponent(conversationId);
    let draftStore=null;
    compose.hidden=true;composeStatus.setAttribute('role','status');draft.placeholder='写一条纯文字消息';draft.setAttribute('aria-label','分段聊天草稿');
    if(client&&!storageUnavailable)try{draftStore=storageFactory();draft.value=draftStore.getItem(draftKey)||'';}catch{draftStore=null;}
    draft.addEventListener('input',()=>{try{if(draft.value)draftStore.setItem(draftKey,draft.value);else draftStore.removeItem(draftKey);}catch{composeStatus.textContent='本机草稿保存失败，请勿关闭。';}sync();});
    const saveText=button('保存用户消息',async()=>{
      if(!canCompose()||!draft.value.trim()||!alive()||pendingUser())return;
      busy=true;sync();const text=draft.value;
      try{
        const {turn}=appendTurn({},text,{message_source:'xiaohan_web'});
        const operation=client.prepare(page,{kind:'append',turnId:turn.id,turn});
        const receipt=await client.submit(operation,{signal});
        if(!alive())return;
        if(draft.value===text){draft.value='';try{draftStore.removeItem(draftKey);}catch{composeStatus.textContent='消息已保存，但本机草稿未清除。';}}
        composeStatus.textContent=receipt.recovery_pending?'消息已保存，本机待确认记录尚未清除。':'用户消息已保存，请明确选择生成回复。';
      }catch(e){if(alive())composeStatus.textContent='保存未确认，原草稿保留：'+(e.message||'未知错误');}
      finally{if(alive()){busy=false;await load(null);}}
    });
    const generateText=button('生成回复',async()=>{
      const user=pendingUser(),options=generationOptions(conversationId);
      if(!canCompose()||!user||!options||!alive())return;
      busy=true;sync();composeStatus.textContent='正在生成，关闭页面后可查询原生成状态。';
      try{
        const operation=client.prepareGeneration(page,{turnId:latestTurn.id,userVariantId:user.id,model:options.model,settings:options.settings||{}});
        const receipt=await client.submitGeneration(operation,{signal});
        if(alive())composeStatus.textContent=receipt.recovery_pending?'回复已保存，本机清理未完成。':'回复已保存。';
      }catch(e){if(alive())composeStatus.textContent='生成未确认，请查询原状态：'+(e.message||'未知错误');}
      finally{if(alive()){busy=false;await load(null);}}
    });
    compose.append(el('h4','分段纯文字聊天 · 演练'),el('p','先保存文字，再明确生成回复。暂不支持流式、附件、工具和套餐模型。'),modelLabel,draft,saveText,generateText,composeStatus);
    const voiceBox=el('section',undefined,'history-browse-detail');voiceBox.hidden=true;
    const voiceStatus=el('p');voiceStatus.setAttribute('role','status');
    const voiceRows=el('div',undefined,'rikka-preview-rows');voiceBox.append(el('h4','窗口语音原件'),voiceStatus,voiceRows);
    const voices=button('查看语音',async()=>{
      if(!alive()||voices.disabled)return;voices.disabled=true;voiceBox.hidden=false;voiceStatus.textContent='正在读取语音目录…';voiceRows.replaceChildren();
      try{
        const response=await fetch(API.voiceClips+'?'+new URLSearchParams({conversation_id:conversationId}),{credentials:'same-origin',cache:'no-store',signal});
        const payload=await response.json();if(!response.ok||!payload.ok||!Array.isArray(payload.clips))throw Error('语音目录读取失败');
        if(!alive())return;
        for(const item of payload.clips){
          if(item.conversation_id!==conversationId||typeof item.id!=='string'||!/^[-\\w]+$/.test(item.id))throw Error('语音归属校验失败');
          const article=el('article',undefined,'rikka-preview-row'),body=el('div');
          body.append(el('p',item.text||'语音原件'),el('small',item.message_id?'来源消息：'+item.message_id:'独立语音'));
          const link=el('a','播放原件');link.href=API.voiceClips+'/'+encodeURIComponent(item.id)+'/audio';link.target='_blank';link.rel='noopener noreferrer';body.append(link);article.append(body);voiceRows.append(article);
        }
        voiceStatus.textContent=payload.clips.length?'已保存 '+payload.clips.length+' 段语音。':'本窗口暂无语音。';
      }catch(e){if(alive()){voiceRows.replaceChildren();voiceStatus.textContent=e?.message||'语音读取失败';}}
      finally{if(alive())voices.disabled=false;}
    });
    const relatedBox=el('section',undefined,'history-browse-detail');relatedBox.hidden=true;
    const relatedStatus=el('p');relatedStatus.setAttribute('role','status');
    const relatedRows=el('div',undefined,'rikka-preview-rows');relatedBox.append(el('h4','历史纸条与私密快照'),relatedStatus,relatedRows);
    const relatedButton=button('查看历史纸条',async()=>{
      if(!alive()||relatedButton.disabled)return;relatedButton.disabled=true;relatedBox.hidden=false;relatedRows.replaceChildren();relatedStatus.textContent='读取只读历史目录…';
      const base='/api/archive/v2/records/chat/'+encodeURIComponent(conversationId)+'/related';
      const get=async path=>{const r=await fetch(path,{credentials:'same-origin',cache:'no-store',signal});const d=await r.json();if(!r.ok||!d.ok)throw Error(d.error?.message||'历史记录读取失败');return d;};
      try{
        const d=await get(base);if(!alive())return;
        if(d.conversation_id!==conversationId||d.read_only!==true||!Array.isArray(d.records)||d.records.length>80)throw Error('历史目录校验失败');
        for(const key of d.records){
          const parts=typeof key==='string'?key.split('/'):[],[module,rid]=parts;
          const labels={thinking_soil:'归档思维壤',thinking_soil_history:'历史思维壤纸条',dogtalk_records:'私密记录',dogtalk_snapshots:'私密快照'};
          if(parts.length!==2||!Object.hasOwn(labels,module)||!/^[A-Za-z0-9_.:-]{1,160}$/.test(rid))throw Error('历史身份校验失败');
          const row=el('article',undefined,'rikka-preview-row'),body=el('div'),content=el('pre');content.hidden=true;
          const read=button(labels[module],async()=>{if(!alive()||read.disabled)return;if(!content.hidden){content.hidden=true;return;}read.disabled=true;try{
            const item=await get(base+'/'+encodeURIComponent(module)+'/'+encodeURIComponent(rid));if(!alive())return;
            if(item.id!==rid||item.module!==module||item.data?.conversation_id!==conversationId||item.read_only!==true)throw Error('历史记录归属校验失败');
            content.textContent=JSON.stringify(item.data,null,2);content.hidden=false;
          }catch(e){if(alive()){content.textContent=e?.message||'读取失败';content.hidden=false;}}finally{if(alive())read.disabled=false;}});
          body.append(read,content);row.append(body);relatedRows.append(row);
        }
        relatedStatus.textContent=d.records.length?'已保存 '+d.records.length+' 份历史记录；只读，不参与自动记忆。':'本档案暂无历史纸条。';
      }catch(e){if(alive()){relatedRows.replaceChildren();relatedStatus.textContent=e?.message||'读取失败';}}finally{if(alive())relatedButton.disabled=false;}
    });
    const wakeBox=el('section',undefined,'history-browse-detail');wakeBox.hidden=true;
    const wakeStatus=el('p');wakeStatus.setAttribute('role','status');const wakeRows=el('div',undefined,'rikka-preview-rows');
    wakeBox.append(el('h4','历史自主活动'),wakeStatus,wakeRows);
    const wakeButton=button('查看历史活动',async()=>{
      if(!alive()||wakeButton.disabled)return;wakeButton.disabled=true;wakeBox.hidden=false;wakeRows.replaceChildren();wakeStatus.textContent='读取历史活动凭证…';
      try{
        const response=await fetch('/api/archive/v2/records/chat/'+encodeURIComponent(conversationId)+'/wake-evidence',{credentials:'same-origin',cache:'no-store',signal});
        const data=await response.json();if(!response.ok||!data.ok)throw Error(data.error?.message||'活动读取失败');
        if(!alive())return;
        if(data.conversation_id!==conversationId||data.read_only!==true||data.authorization_restored!==false)throw Error('活动凭证归属校验失败');
        const evidence=data.dream_tide;
        if(!evidence){wakeStatus.textContent='本档案没有自主活动记录。';return;}
        if(evidence.version!==1||!['runs','steps','tools','notes','replies'].every(k=>Array.isArray(evidence[k])))throw Error('活动凭证格式错误');
        wakeStatus.textContent='保存 '+evidence.runs.length+' 次历史活动、'+evidence.notes.length+' 张小笺；不会重新唤醒或调用模型。';
        const states={completed:'完成',failed:'失败',cancelled:'取消',interrupted:'中断'};
        for(const run of evidence.runs){
          const article=el('article',undefined,'rikka-preview-row'),body=el('div');
          body.append(el('strong',(states[run.status]||run.status)+' · '+run.local_day),el('small',run.model_id));
          for(const n of evidence.notes.filter(n=>n.claim_id===run.claim_id)){
            body.append(el('p',n.body));
            for(const reply of evidence.replies.filter(r=>r.claim_id===run.claim_id))body.append(el('p','屋主回复：'+reply.body));
          }
          const details=el('details'),summary=el('summary','查看历史执行凭证'),pre=el('pre');
          details.addEventListener('toggle',()=>{if(details.open&&!pre.textContent)pre.textContent=JSON.stringify({run,steps:evidence.steps.filter(r=>r.claim_id===run.claim_id),tools:evidence.tools.filter(r=>r.claim_id===run.claim_id)},null,2);});
          details.append(summary,pre);body.append(details);article.append(body);wakeRows.append(article);
        }
        if(evidence.settings){const settings=el('details');settings.append(el('summary','原活动设置 · 仅供查看'),el('pre',JSON.stringify(evidence.settings,null,2)));wakeRows.append(settings);}
      }catch(e){if(alive()){wakeRows.replaceChildren();wakeStatus.textContent=e?.message||'活动读取失败';}}finally{if(alive())wakeButton.disabled=false;}
    });
    actions.append(older,restart,voices,relatedButton,wakeButton,exit);dialog.append(heading,note,status,recovery,rows,actions,detail,voiceBox,relatedBox,wakeBox,compose);
    function pendingUser(){
      const t=latestTurn,k=String(t?.user?.active??0),u=t?.user?.variants?.[Number(k)],list=t?.assistant?.variantsByUserVariant?.[k];
      return t&&!t.turn_type&&u&&!u.hidden&&typeof u.content==='string'&&u.content.trim()&&!u.attachments?.length&&Array.isArray(list)&&list.length===0?u:null;
    }
    function canCompose(){return !busy&&latest&&pendingCount===0&&!!draftStore&&page?.write_contract?.generation==='single-text-v1'&&!!generationOptions(conversationId)&&typeof client?.prepareGeneration==='function';}
    const alive=()=>active===a&&!signal.aborted;
    function sync(){const options=generationOptions(conversationId);compose.hidden=!latest||page?.write_contract?.generation!=='single-text-v1'||!options||!draftStore||typeof client?.prepareGeneration!=='function';modelLabel.textContent=options?'当前模型：'+options.model:'';draft.disabled=busy||!!pendingUser()||pendingCount!==0;saveText.disabled=!canCompose()||!!pendingUser()||!draft.value.trim();generateText.disabled=!canCompose()||!pendingUser();older.disabled=busy||!page||page.next_before===null;restart.disabled=busy;for(const b of rows.querySelectorAll('button'))b.disabled=busy;for(const b of recoveryRows.querySelectorAll('button'))b.disabled=busy||(b.dataset.retry==='true'&&page?.write_contract?.version!==1);}
    function failure(e){if(alive())status.textContent=e?.type==='history_changed'?'历史已变化，请重新读取最新目录。':'读取失败：'+(e?.message||'校验未通过');}
    async function show(meta,target=null){
      if(busy||!page||!alive())return;busy=true;sync();detail.replaceChildren();status.textContent='正在验证第 '+(meta.position+1)+' 轮…';
      try{
        const turn=await reader.turn(meta,page.history_revision,{signal});if(!alive())return;
        detail.append(el('h4','第 '+(meta.position+1)+' 轮 · 全部分支'));
        let located=null;
        const append=(label,v)=>{const card=el('article',undefined,'rikka-preview-row history-browse-message'),body=el('div');if(target&&v?.id===target.message_id&&v.hidden!==true){card.classList.add('coast-search-target');located=card;}body.append(el('strong',label),el('p',typeof v?.content==='string'?v.content:''));const count=Array.isArray(v?.attachments)?v.attachments.length:0;if(count){body.append(el('small','附件原件：'+count+' 项（点击读取）'));for(const item of v.attachments){if(typeof item?.id!=='string'||!/^[A-Za-z0-9_.:-]{1,160}$/.test(item.id))continue;const link=el('a',item.name||'查看原件');link.href=API.attachments+'/'+encodeURIComponent(item.id)+'?'+new URLSearchParams({conversation_id:conversationId});link.target='_blank';link.rel='noopener noreferrer';body.append(link);}}card.append(body);detail.append(card);};
        for(const [i,v] of (turn.user?.variants||[]).entries())append('屋主版本 '+(i+1),v);
        for(const [key,variants] of Object.entries(turn.assistant?.variantsByUserVariant||{}))for(const [i,v] of variants.entries())append('回复分支 '+(Number(key)+1)+' · 版本 '+(i+1),v);
        if(target&&!located){detail.replaceChildren();status.textContent='原消息已不存在或隐藏，请重新搜索。';return false;}
        status.textContent=target?'已定位原消息版本；未修改任何分支。':'本轮校验通过。原件按需读取，不修改已保存内容。';
        located?.scrollIntoView?.({block:'center'});return true;
      }catch(e){failure(e);}finally{if(alive()){busy=false;sync();}}
    }
    async function refreshRecovery(){
      if(!alive())return;pendingCount=null;
      recoveryRows.replaceChildren();original.hidden=true;original.textContent='';
      if(storageUnavailable){recovery.hidden=false;recoveryStatus.textContent='本机存储不可读取，无法确认是否有待保存记录。';return;}
      if(!client?.pending)return;
      try{
        const pending=await client.pending();if(!alive())return;pendingCount=pending.length;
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
              if(['completed','abandoned'].includes(result.status)){
                await load(null);
                if(alive()){recovery.hidden=false;recoveryStatus.textContent=result.status==='abandoned'?'原生成已放弃，用户消息仍保留。':result.recovery_pending?'生成已保存，本机清理未完成。':'原生成已保存，未再次调用模型。';}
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
          retry.dataset.retry=item.kind==='generate'?'false':'true';buttons.append(inspect,retry);
          if(item.kind==='generate'&&typeof client.abandonGeneration==='function'){
            let armed=false;
            const abandon=button('放弃原生成',async()=>{
              if(busy||!alive()||page?.write_contract?.version!==1)return;
              if(!armed){armed=true;abandon.textContent='确认放弃';recoveryStatus.textContent='保留用户消息；仅放弃原生成身份。已经消耗的额度无法退回。再次点击确认。';return;}
              busy=true;sync();let receipt=null;
              try{receipt=await client.abandonGeneration(await client.recover(item.operationId),{signal});}
              catch(e){if(alive())recoveryStatus.textContent=e.message||'放弃未确认。';}
              finally{if(alive()){busy=false;sync();}}
              if(alive()&&receipt){await load(null);if(alive()){recovery.hidden=false;recoveryStatus.textContent=receipt.recovery_pending?'原生成已放弃，本机清理未完成。':'原生成已放弃，用户消息保留；可以明确发起新生成。';}}
            });
            abandon.dataset.retry='true';buttons.append(abandon);
          }
          body.append(buttons);row.append(body);recoveryRows.append(row);
        }
      }catch(e){if(alive()){recovery.hidden=false;recoveryStatus.textContent='本机待确认记录无法校验，未重发：'+(e?.message||'未知错误');}}
    }
    async function load(before,revision=null){
      if(busy||!alive())return;busy=true;sync();status.textContent='正在读取目录…';
      try{const next=await reader.page({limit:20,...(before!==null?{before,revision:revision||page.history_revision}:{}),signal});if(!alive())return;
        page=next;latest=before===null;latestTurn=null;rows.replaceChildren();detail.replaceChildren();
        if(latest&&page.write_contract?.generation==='single-text-v1'&&page.turns.length&&generationOptions(conversationId)&&client?.prepareGeneration){
          latestTurn=await reader.turn(page.turns.at(-1),page.history_revision,{signal});
          if(!alive())return;
        }
        for(const meta of page.turns)rows.append(button('第 '+(meta.position+1)+' 轮 · '+Math.ceil(meta.byte_length/1024)+' KiB',()=>void show(meta)));
        status.textContent=page.turns.length?'第 '+(page.turns[0].position+1)+'–'+(page.turns.at(-1).position+1)+' 轮，共 '+page.total_turns+' 轮。':'此窗口暂无历史。';
      }catch(e){latest=false;failure(e);return false;}finally{if(alive()){await refreshRecovery();if(alive()){busy=false;sync();}}}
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
