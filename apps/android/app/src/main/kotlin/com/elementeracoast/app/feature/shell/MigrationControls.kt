package com.elementeracoast.app.feature.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.ui.theme.snowLetterSheetContainerColor

/** Shared, theme-derived surfaces for project and migration controls. */
@Composable
internal fun MigrationAction(onClick:()->Unit,enabled:Boolean=true,modifier:Modifier=Modifier,content:@Composable RowScope.()->Unit){
    val colors=MaterialTheme.colorScheme
    Button(onClick=onClick,enabled=enabled,modifier=modifier,shape=RoundedCornerShape(12.dp),
        colors=ButtonDefaults.buttonColors(containerColor=colors.surfaceVariant,contentColor=colors.onSurface,disabledContainerColor=colors.surfaceVariant.copy(alpha=.45f),disabledContentColor=colors.onSurface.copy(alpha=.38f)),
        contentPadding=PaddingValues(horizontal=12.dp,vertical=7.dp),content=content)
}
@Composable
internal fun MigrationTextField(value:String,onValueChange:(String)->Unit,label:String,modifier:Modifier=Modifier,enabled:Boolean=true,singleLine:Boolean=true,minLines:Int=1,maxLines:Int=if(singleLine)1 else Int.MAX_VALUE){
    val colors=MaterialTheme.colorScheme
    OutlinedTextField(value=value,onValueChange=onValueChange,label={Text(label)},modifier=modifier.fillMaxWidth(),enabled=enabled,
        singleLine=singleLine,minLines=minLines,maxLines=maxLines,shape=RoundedCornerShape(14.dp),
        colors=OutlinedTextFieldDefaults.colors(focusedContainerColor=colors.surfaceVariant,unfocusedContainerColor=colors.surfaceVariant,
            disabledContainerColor=colors.surfaceVariant.copy(alpha=.5f),focusedBorderColor=Color.Transparent,unfocusedBorderColor=Color.Transparent,disabledBorderColor=Color.Transparent))
}
@Composable
internal fun MigrationChoice(value:String,options:List<Pair<String,String>>,onChoice:(String)->Unit,label:String,enabled:Boolean=true){
    var expanded by remember { mutableStateOf(false) }
    val colors=MaterialTheme.colorScheme
    Column(verticalArrangement=Arrangement.spacedBy(5.dp)){
        Text(label,style=MaterialTheme.typography.labelLarge)
        Box(Modifier.fillMaxWidth()){
            Row(Modifier.fillMaxWidth().background(colors.surfaceVariant,RoundedCornerShape(14.dp)).clickable(enabled=enabled){expanded=true}.padding(horizontal=14.dp,vertical=12.dp),verticalAlignment=Alignment.CenterVertically){
                Text(options.firstOrNull{it.first==value}?.second?:label,modifier=Modifier.weight(1f),maxLines=2,overflow=TextOverflow.Ellipsis)
                Icon(Icons.Default.KeyboardArrowDown,"展开选项",tint=colors.onSurfaceVariant)
            }
            DropdownMenu(expanded=expanded,onDismissRequest={expanded=false},modifier=Modifier.heightIn(max=360.dp),containerColor=colors.background){
                options.forEach{(key,title)->DropdownMenuItem(text={Text(title)},onClick={expanded=false;onChoice(key)})}
            }
        }
    }
}
@Composable
internal fun MigrationDialog(onDismissRequest:()->Unit,title:@Composable ()->Unit,text:@Composable ()->Unit,confirmButton:@Composable ()->Unit,dismissButton:(@Composable ()->Unit)?=null){
    AlertDialog(onDismissRequest=onDismissRequest,title=title,text=text,confirmButton=confirmButton,dismissButton=dismissButton,
        containerColor=snowLetterSheetContainerColor(),titleContentColor=MaterialTheme.colorScheme.onBackground,
        textContentColor=MaterialTheme.colorScheme.onBackground,shape=RoundedCornerShape(22.dp),tonalElevation=0.dp)
}
