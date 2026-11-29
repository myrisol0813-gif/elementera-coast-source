package com.elementeracoast.app.feature.shell

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.ui.theme.snowLetterSheetContainerColor

/** Theme-derived containers for migration/project controls, without default tonal overlays. */
@Composable
internal fun MigrationAction(onClick:()->Unit,enabled:Boolean=true,modifier:Modifier=Modifier,content:@Composable RowScope.()->Unit){
    val colors=MaterialTheme.colorScheme
    OutlinedButton(onClick=onClick,enabled=enabled,modifier=modifier,shape=RoundedCornerShape(10.dp),
        colors=ButtonDefaults.outlinedButtonColors(containerColor=colors.surface,contentColor=colors.onSurface,disabledContainerColor=colors.surface.copy(alpha=.5f),disabledContentColor=colors.onSurface.copy(alpha=.38f)),
        border=BorderStroke(1.dp,colors.outlineVariant.copy(alpha=if(enabled).72f else .32f)),
        contentPadding=PaddingValues(horizontal=10.dp,vertical=7.dp),content=content)
}
@Composable
internal fun MigrationDialog(onDismissRequest:()->Unit,title:@Composable ()->Unit,text:@Composable ()->Unit,confirmButton:@Composable ()->Unit,dismissButton:(@Composable ()->Unit)?=null){
    AlertDialog(onDismissRequest=onDismissRequest,title=title,text=text,confirmButton=confirmButton,dismissButton=dismissButton,
        containerColor=snowLetterSheetContainerColor(),titleContentColor=MaterialTheme.colorScheme.onBackground,
        textContentColor=MaterialTheme.colorScheme.onBackground,shape=RoundedCornerShape(22.dp),tonalElevation=0.dp)
}
