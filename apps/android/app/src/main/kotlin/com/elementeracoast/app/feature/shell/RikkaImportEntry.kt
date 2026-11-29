package com.elementeracoast.app.feature.shell

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.clickable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.ui.Alignment
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import android.provider.OpenableColumns
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.feature.daily.SideRoomsRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

@Composable
internal fun RikkaImportEntry(repository:SideRoomsRepository,onRefresh:()->Unit,onSnackbar:(String)->Unit,enabled:Boolean,showButton:Boolean=true,request:Int=0,defaultPartition:String?=null,preferExternal:Boolean=false){
    val context=LocalContext.current
    val scope=rememberCoroutineScope()
    var busy by remember(repository){mutableStateOf(false)}
    var windows by remember(repository){mutableStateOf<List<JsonObject>?>(null)}
    var partitions by remember(repository){mutableStateOf<List<JsonObject>>(emptyList())}
    var selected by remember(repository){mutableStateOf<Set<Int>>(emptySet())}
    var destination by remember(repository){mutableStateOf("")}
    var newName by remember(repository){mutableStateOf("")}
    var zone by remember(repository){mutableStateOf("")}
    var progress by remember(repository){mutableStateOf("")}
    var fileName by remember(repository){mutableStateOf("RikkaHub 备份")}
    var outcome by remember(repository){mutableStateOf<String?>(null)}
    fun text(o:JsonObject,k:String)=o[k]?.jsonPrimitive?.contentOrNull.orEmpty()
    val picker=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()){uri->
        if(uri!=null&&!busy){
            busy=true;progress="正在本机读取备份…"
            scope.launch{
                try{
                    fileName=runCatching{context.contentResolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME),null,null,null)?.use{if(it.moveToFirst())it.getString(0) else null}}.getOrNull() ?: "RikkaHub 备份"
                    val list=RikkaBackupReader.read(context,uri)
                    val catalog=repository.chatPartitions()
                    partitions=catalog.getValue("partitions").jsonArray.map{it.jsonObject}
                    windows=list;selected=list.indices.toSet();destination=defaultPartition?.takeIf{pid->partitions.any{text(it,"id")==pid}} ?: if(preferExternal)partitions.firstOrNull()?.let{text(it,"id")} ?: "__new__" else "";newName="";zone=""
                }catch(e:CancellationException){throw e}
                catch(e:Exception){onSnackbar(e.message?:"备份无法读取。")}
                finally{busy=false;progress=""}
            }
        }
    }
    var handled by remember { mutableStateOf(0) }
    LaunchedEffect(request){if(request>handled){handled=request;if(enabled&&!busy)picker.launch(arrayOf("*/*"))}}
    if(showButton)MigrationAction(enabled=enabled&&!busy,modifier=Modifier.fillMaxWidth(),onClick={picker.launch(arrayOf("*/*"))}){Text("导入 RikkaHub 聊天记录")}
    if(progress.isNotEmpty())Text(progress,style=MaterialTheme.typography.bodySmall,modifier=Modifier.padding(8.dp))
    windows?.let{list->
        val resolved=remember(list,zone){list.map{RikkaBackupReader.resolve(it,zone.trim())}}
        val errors=remember(resolved){resolved.map{RikkaBackupReader.issues(it)}}
        val eligible=selected.filter{errors[it].isEmpty()}
        val selectable=errors.indices.filter{errors[it].isEmpty()}.toSet()
        val needsZone=remember(list){list.any{w->(w["messages"] as? JsonArray).orEmpty().any{v->
            val m=v as? JsonObject
            val stamp=m?.let{text(it,"created_at").ifBlank{text(it,"createdAt")}}.orEmpty()
            stamp.isNotBlank()&&runCatching{LocalDateTime.parse(stamp)}.isSuccess
        }}}
        val targets=listOf("" to "普通聊天")+partitions.map{text(it,"id") to text(it,"name")}+listOf("__new__" to "新建分区")
        val deviceOffset=remember{ZoneId.systemDefault().rules.getOffset(Instant.now()).id}
        val zoneOptions=remember(deviceOffset){
            fun label(id:String)=if(id=="Z")"+00:00" else id
            val offsets=(-720..840 step 15).map{ZoneOffset.ofTotalSeconds(it*60).id}.filter{it !in setOf(deviceOffset,"+08:00","Z")}
            listOf("" to "请选择原始记录时区",deviceOffset to "设备当前时区 UTC"+label(deviceOffset)+"（请确认）","+08:00" to "UTC+08:00","Z" to "UTC+00:00").distinctBy{it.first}+offsets.map{it to "UTC"+label(it)}
        }
        var warningsOpen by remember(list){mutableStateOf(false)}
        Dialog(onDismissRequest={if(!busy)windows=null},properties=DialogProperties(usePlatformDefaultWidth=false)){
            Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).imePadding()){
                Row(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=6.dp),verticalAlignment=Alignment.CenterVertically){
                    IconButton(onClick={if(!busy)windows=null}){Icon(Icons.Default.ArrowBack,"返回")}
                    Text("迁入聊天记录",style=MaterialTheme.typography.titleLarge)
                }
                HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal=18.dp,vertical=12.dp),verticalArrangement=Arrangement.spacedBy(12.dp)){
                    Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant,RoundedCornerShape(14.dp)).padding(14.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                        Text(fileName,style=MaterialTheme.typography.titleMedium)
                        Text("解析完成 · "+list.size+" 个窗口 · "+list.sumOf{(it["messages"] as? JsonArray)?.size?:0}+" 条消息",color=MaterialTheme.colorScheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
                    }
                    MigrationChoice(destination,targets,{destination=it},"迁入位置")
                    if(destination=="__new__")MigrationTextField(newName,{newName=it.take(80)},"分区名称（1–80 字符）")
                    if(needsZone){
                        MigrationChoice(zone,zoneOptions,{zone=it},"原始记录时区")
                        Text("仅补全缺少时区的原始时间。设备选项显示当前 UTC 偏移，请确认适用于备份日期；已有时区保持原样。",style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.onSurfaceVariant)
                        if(zone.isBlank())Text("部分窗口需先确认原始时区才能勾选。",color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall)
                    }
                    HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                        Text("选择窗口",modifier=Modifier.weight(1f),style=MaterialTheme.typography.titleMedium)
                        TextButton(enabled=selectable.isNotEmpty(),onClick={selected=if(selectable.all{it in selected})selected-selectable else selected+selectable}){
                            Text(if(selectable.isNotEmpty()&&selectable.all{it in selected})"取消全选" else "全选")
                        }
                    }
                    resolved.forEachIndexed{i,w->
                        var showWarnings by remember(list,i){mutableStateOf(false)}
                        val warnings=(w["conversion_warnings"] as? JsonArray).orEmpty()
                        Row(Modifier.fillMaxWidth().padding(vertical=3.dp),verticalAlignment=Alignment.Top){
                            Checkbox(checked=i in selected&&errors[i].isEmpty(),enabled=errors[i].isEmpty(),onCheckedChange={v->selected=if(v)selected+i else selected-i})
                            Column(Modifier.weight(1f).padding(top=8.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
                                Text(text(w,"title").ifBlank{"未命名窗口"})
                                Text(((w["messages"] as? JsonArray)?.size?:0).toString()+" 条消息",style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.onSurfaceVariant)
                                if(errors[i].isNotEmpty())Text(errors[i].joinToString("；"),color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall)
                                if(warnings.isNotEmpty()){
                                    Text(if(showWarnings)"收起兼容提示" else "兼容提示（"+warnings.size+"）",modifier=Modifier.clickable{showWarnings=!showWarnings}.padding(vertical=5.dp),color=MaterialTheme.colorScheme.primary,style=MaterialTheme.typography.bodySmall)
                                    if(showWarnings)warnings.forEach{Text(it.jsonPrimitive.content,style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.onSurfaceVariant)}
                                }
                            }
                        }
                    }
                    Text(if(warningsOpen)"收起兼容说明" else "兼容说明与限制",modifier=Modifier.clickable{warningsOpen=!warningsOpen}.padding(vertical=7.dp),style=MaterialTheme.typography.labelLarge)
                    if(warningsOpen)Text("重复来源跳过，不覆盖历史。每原件 8 MiB、每窗 40 个引用、单窗请求 14 MiB。缺失资料不会补造；请保留原始备份。",style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.onSurfaceVariant)
                }
                HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
                Column(Modifier.fillMaxWidth().padding(horizontal=18.dp,vertical=10.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
                    Text("已选 "+eligible.size+"/"+list.size+" 个窗口 · 逐窗原子提交",style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                        MigrationAction(modifier=Modifier.weight(1f),onClick={windows=null}){Text("取消")}
                        MigrationAction(modifier=Modifier.weight(2f),enabled=enabled&&!busy&&eligible.isNotEmpty()&&(destination!="__new__"||newName.trim().length in 1..80),onClick={
                val chosen=eligible.map{resolved[it]};val dest=destination;val name=newName.trim();windows=null;busy=true
                scope.launch{
                    var success=0;var skipped=0;val failures=mutableListOf<String>()
                    try{
                        val target=if(dest=="__new__")repository.saveChatPartition(null,name).getValue("partition").jsonObject.getValue("id").jsonPrimitive.content else dest.takeIf{it.isNotEmpty()}
                        for((i,w)in chosen.withIndex()){
                            progress="正在迁入 "+(i+1)+"/"+chosen.size+"…"
                            try{
                                val payload=JsonObject(w+("partition_id" to (target?.let(::JsonPrimitive)?:JsonNull)))
                                val result=repository.importRikkaWindow(payload).getValue("import").jsonObject
                                when(text(result,"status")){"imported"->success++;"skipped"->skipped++;else->error("服务器未确认写入")}
                            }catch(e:CancellationException){throw e}
                            catch(e:Exception){failures.add(text(w,"title")+"："+(e.message?:"请求失败"))}
                        }
                    }catch(e:CancellationException){throw e}
                    catch(e:Exception){failures.add(e.message?:"迁入失败")}
                    finally{busy=false;progress="";onRefresh()}
                    outcome="成功 "+success+" 个窗口，跳过 "+skipped+"，失败 "+failures.size+"。"+if(failures.isNotEmpty())"\n"+failures.joinToString("\n")else ""
                }
                        }){Text("确认迁入")}
                    }
                }
            }
        }
    }
    outcome?.let{value->MigrationDialog(onDismissRequest={outcome=null},title={Text("迁入结果")},text={Text(value,modifier=Modifier.heightIn(max=300.dp).verticalScroll(rememberScrollState()))},confirmButton={MigrationAction(onClick={outcome=null}){Text("关闭")}})}
}
