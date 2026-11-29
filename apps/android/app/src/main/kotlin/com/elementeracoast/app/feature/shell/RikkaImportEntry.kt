package com.elementeracoast.app.feature.shell

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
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
    var outcome by remember(repository){mutableStateOf<String?>(null)}
    fun text(o:JsonObject,k:String)=o[k]?.jsonPrimitive?.contentOrNull.orEmpty()
    val picker=rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()){uri->
        if(uri!=null&&!busy){
            busy=true;progress="正在本机读取备份…"
            scope.launch{
                try{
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
        MigrationDialog(onDismissRequest={if(!busy)windows=null},title={Text("迁入聊天记录")},
            text={Column(Modifier.heightIn(max=460.dp).verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(6.dp)){
                Text("选择窗口和分区。重复来源跳过；原 ZIP 中未转换的资料请继续保留。")
                TextField(zone,{zone=it},singleLine=true,label={Text("无时区时间的原始 UTC 偏移（如 +08:00）")})
                Text("迁入位置",style=MaterialTheme.typography.labelLarge)
                val targets=listOf("" to "主分区")+partitions.map{text(it,"id") to text(it,"name")}+listOf("__new__" to "新建分区")
                targets.forEach{(id,label)->Row{RadioButton(selected=destination==id,onClick={destination=id});MigrationAction(onClick={destination=id}){Text(label)}}}
                if(destination=="__new__")TextField(newName,{newName=it},singleLine=true,label={Text("分区名称（1–80 字符）")})
                resolved.forEachIndexed{i,w->
                    Row{Checkbox(checked=i in selected&&errors[i].isEmpty(),enabled=errors[i].isEmpty(),onCheckedChange={v->selected=if(v)selected+i else selected-i})
                        Column(Modifier.weight(1f)){Text(text(w,"title").ifBlank{"未命名窗口"});Text(((w["messages"] as? JsonArray)?.size?:0).toString()+" 条消息",style=MaterialTheme.typography.bodySmall)
                            (w["conversion_warnings"] as? JsonArray)?.forEach{Text(it.jsonPrimitive.content,style=MaterialTheme.typography.bodySmall)}
                            if(errors[i].isNotEmpty())Text(errors[i].joinToString("；"),color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                Text("已选 "+eligible.size+"/"+list.size+" 个窗口；逐窗原子提交，批次可能部分成功。")
            }},
            confirmButton={MigrationAction(enabled=enabled&&!busy&&eligible.isNotEmpty()&&(destination!="__new__"||newName.trim().length in 1..80),onClick={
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
            }){Text("确认迁入")}},dismissButton={MigrationAction(onClick={windows=null}){Text("取消")}})
    }
    outcome?.let{value->MigrationDialog(onDismissRequest={outcome=null},title={Text("迁入结果")},text={Text(value,modifier=Modifier.heightIn(max=300.dp).verticalScroll(rememberScrollState()))},confirmButton={MigrationAction(onClick={outcome=null}){Text("关闭")}})}
}
