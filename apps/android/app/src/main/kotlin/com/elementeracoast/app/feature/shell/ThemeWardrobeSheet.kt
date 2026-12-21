package com.elementeracoast.app.feature.shell

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.ui.theme.CoastThemePreset
import com.elementeracoast.app.ui.theme.CreamPaperStyle
import com.elementeracoast.app.ui.theme.LocalCoastAppearance
import com.elementeracoast.app.ui.theme.SnowLetterVisualSettings
import com.elementeracoast.app.ui.theme.creamPaperFrame
import com.elementeracoast.app.ui.theme.palette

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ThemeWardrobeSheet(
    store: com.elementeracoast.app.feature.wolf.WolfStore,
    snowLetterVisuals: SnowLetterVisualSettings = SnowLetterVisualSettings(),
    onSnowLetterVisualsChange: (SnowLetterVisualSettings) -> Unit = {},
    onSelect: (CoastThemePreset) -> Unit,
    onDismiss: () -> Unit
) {
    val state by store.state.collectAsState()
    val context = androidx.compose.ui.platform.LocalContext.current
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Box(Modifier.fillMaxWidth().heightIn(max = 640.dp)) {
            com.elementeracoast.app.feature.wolf.AppearanceScreen(
                state, store, { message -> android.widget.Toast.makeText(context, message, android.widget.Toast.LENGTH_SHORT).show() }, onSelect, snowLetterVisuals, onSnowLetterVisualsChange
            )
        }
    }
}

@Composable
internal fun ThemePalettePanel(current: CoastThemePreset, onSelect: (CoastThemePreset) -> Unit,
    snowLetterVisuals: SnowLetterVisualSettings? = null,
    onSnowLetterVisualsChange: (SnowLetterVisualSettings) -> Unit = {}
) {
    val special = CoastThemePreset.entries.filter { it.name in setOf("SnowLetter", "CreamPaper", "StarryCoast", "Orbit") }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("全局配色", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
        CoastThemePreset.entries.filterNot { it in special }.forEach { preset ->
            ThemePresetBubble(preset, preset == current) { onSelect(preset) }
        }
        Spacer(Modifier.height(8.dp))
        Text("特殊主题 · 纸页与气泡", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
        special.forEach { preset ->
            ThemePresetBubble(preset, preset == current) { onSelect(preset) }
        }
        if (current == CoastThemePreset.SnowLetter && snowLetterVisuals != null) {
            SnowLetterDebugPanel(snowLetterVisuals, onSnowLetterVisualsChange)
        }
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun ThemePresetBubble(
    preset: CoastThemePreset,
    selected: Boolean,
    onClick: () -> Unit
) {
    val palette = preset.palette()
    val paper = preset == CoastThemePreset.CreamPaper ||
        LocalCoastAppearance.current.preset == CoastThemePreset.CreamPaper
    val shape = if (paper) CreamPaperStyle.CardShape else RoundedCornerShape(20.dp)
    val secondaryText = if (paper) CreamPaperStyle.Muted else MaterialTheme.colorScheme.onSurfaceVariant
    Surface(
        modifier = Modifier.fillMaxWidth()
            .then(if (paper) Modifier.creamPaperFrame(
                if (selected) CreamPaperStyle.Pink else CreamPaperStyle.Surface, shape
            ) else Modifier)
            .clickable(onClick = onClick)
            .testTag("coast_theme_"+preset.name).semantics{
                testTagsAsResourceId=true;stateDescription=if(selected)"selected" else "available"
            },
        shape = shape,
        color = if (paper) Color.Transparent else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = if (selected) .92f else .56f),
        contentColor = if (paper) CreamPaperStyle.Ink else MaterialTheme.colorScheme.onSurface,
        tonalElevation = if (selected && !paper) 2.dp else 0.dp,
        border = if (paper) null else if (selected) BorderStroke(1.5.dp, MaterialTheme.colorScheme.primary)
        else BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                ThemeSwatch(palette.background)
                ThemeSwatch(palette.primary)
                ThemeSwatch(palette.accent)
            }
            Spacer(Modifier.size(12.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(preset.label, fontWeight = FontWeight.SemiBold)
                Text(preset.tag, color = secondaryText, style = MaterialTheme.typography.bodySmall)
            }
            Text(
                if (selected) "已穿上" else "换上",
                color = if (paper) CreamPaperStyle.Outline else if (selected) MaterialTheme.colorScheme.primary else secondaryText,
                style = MaterialTheme.typography.labelMedium
            )
        }
    }
}

@Composable
private fun SnowLetterDebugPanel(
    settings: SnowLetterVisualSettings,
    onChange: (SnowLetterVisualSettings) -> Unit
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(20.dp),
        color = MaterialTheme.colorScheme.surface.copy(alpha = .92f),
        tonalElevation = 1.dp,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
    ) {
        Column(Modifier.fillMaxWidth().padding(14.dp)) {
            Text("雪地来信透明度", fontWeight = FontWeight.SemiBold)
            Text(
                "只调主聊天衣服透明度，不改按钮、导航和数据。",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )
            Spacer(Modifier.height(10.dp))
            SnowLetterSlider(
                label = "主聊天底图",
                value = settings.chatBackgroundAlpha,
                onValueChange = { onChange(settings.copy(chatBackgroundAlpha = it)) }
            )
            SnowLetterSlider(
                label = "爪印和小动物",
                value = settings.decorationAlpha,
                onValueChange = { onChange(settings.copy(decorationAlpha = it)) }
            )
            SnowLetterSlider(
                label = "皱纸纹理",
                value = settings.paperTextureAlpha,
                onValueChange = { onChange(settings.copy(paperTextureAlpha = it)) }
            )
        }
    }
}

@Composable
private fun SnowLetterSlider(
    label: String,
    value: Float,
    onValueChange: (Float) -> Unit
) {
    val clamped = value.coerceIn(0f, 1f)
    Column(Modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            Text("${(clamped * 100).toInt()}%", color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelSmall)
        }
        Slider(value = clamped, onValueChange = { onValueChange(it.coerceIn(0f, 1f)) }, valueRange = 0f..1f)
    }
}

@Composable
private fun ThemeSwatch(color: androidx.compose.ui.graphics.Color) {
    Box(
        modifier = Modifier
            .size(20.dp)
            .clip(CircleShape)
            .background(color)
    )
}
