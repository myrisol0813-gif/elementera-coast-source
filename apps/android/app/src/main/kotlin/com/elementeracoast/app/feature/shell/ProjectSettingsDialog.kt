package com.elementeracoast.app.feature.shell

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.feature.daily.SideRoomsRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

@Composable
internal fun ProjectSettingsDialog(repository:SideRoomsRepository,id:String,name:String,onDismiss:()->Unit,onSaved:()->Unit){
    val scope=rememberCoroutineScope()
    var loaded by remember(id){mutableStateOf(false)}
    var busy by remember(id){mutableStateOf(true)}
    var instructions by remember(id){mutableStateOf("")}
    var mode by remember(id){mutableStateOf("inherit")}
    var original by remember(id){mutableStateOf("" to "inherit")}
    var error by remember(id){mutableStateOf("")}
    var discard by remember(id){mutableStateOf(false)}
    LaunchedEffect(repository,id){
        try{
            val s=repository.projectSettings(id).getValue("settings").jsonObject
            require(s["project_id"]?.jsonPrimitive?.contentOrNull==id)
            instructions=s["instructions"]?.jsonPrimitive?.contentOrNull.orEmpty()
            mode=s["instruction_mode"]?.jsonPrimitive?.contentOrNull?:"inherit"
            original=instructions to mode;loaded=true
        }catch(e:CancellationException){throw e}
        catch(e:Exception){error=e.message?:"项目设置读取失败。"}
        finally{busy=false}
    }
    fun close(){if(!busy){if(!loaded||original==(instructions to mode)||discard)onDismiss() else discard=true}}
    MigrationDialog(onDismissRequest={close()},title={Text("项目设置 · "+name)},
        text={Column(Modifier.heightIn(max=480.dp).verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(8.dp)){
            Text("仅影响此项目之后的生成，不改写全局自定义、画像或历史对话。")
            if(busy&&!loaded)CircularProgressIndicator()
            if(loaded){
                listOf("inherit" to "继承全局，再追加项目指令","project_only" to "仅使用项目指令").forEach{(key,label)->
                    Row{RadioButton(selected=mode==key,enabled=!busy,onClick={mode=key;discard=false});MigrationAction(enabled=!busy,onClick={mode=key;discard=false}){Text(label)}}
                }
                TextField(instructions,{instructions=it;discard=false},enabled=!busy,minLines=6,maxLines=12,label={Text("项目自定义指令")},modifier=Modifier.fillMaxWidth())
                Text(instructions.length.toString()+" / 12000 字符；全文参与上下文预算。",style=MaterialTheme.typography.bodySmall)
                if(mode=="project_only"&&instructions.isBlank())Text("仅项目模式需要非空指令。",color=MaterialTheme.colorScheme.error)
            }
            if(discard)Text("有未保存的修改，再次选择放弃即可关闭。",color=MaterialTheme.colorScheme.error)
            if(error.isNotBlank())Text(error,color=MaterialTheme.colorScheme.error)
        }},
        confirmButton={MigrationAction(enabled=loaded&&!busy&&instructions.length<=12000&&(mode!="project_only"||instructions.isNotBlank()),onClick={
            busy=true;error=""
            scope.launch{
                try{
                    val saved=repository.saveProjectSettings(id,instructions,mode).getValue("settings").jsonObject
                    require(saved["project_id"]?.jsonPrimitive?.contentOrNull==id)
                    onSaved()
                }catch(e:CancellationException){throw e}
                catch(e:Exception){error=e.message?:"项目设置未确认保存。"}
                finally{busy=false}
            }
        }){Text("保存")}},dismissButton={MigrationAction(enabled=!busy,onClick={close()}){Text(if(discard)"放弃修改"else "取消")}})
}
