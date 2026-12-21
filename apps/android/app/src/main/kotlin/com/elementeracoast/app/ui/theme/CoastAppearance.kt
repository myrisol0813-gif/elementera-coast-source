package com.elementeracoast.app.ui.theme

import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily

data class CoastAppearance(
    val preset: CoastThemePreset = CoastThemePreset.CoastDefault,
    val palette: CoastThemePalette = CoastThemePreset.CoastDefault.palette(),
    val userBubbleColor: Color? = null,
    val fontMode: CoastFontMode = CoastFontMode.CoastClassic,
    val paperMode: CoastPaperMode = CoastPaperMode.Wave,
    val cloudOutlineEnabled: Boolean = true,
    val readingWeight: CoastReadingWeight = CoastReadingWeight.Normal,
    val messageSurfaceAlpha: Float = .94f,
    val chatBackgroundImagePath: String = "",
    val chatBackgroundDimAlpha: Float = .18f,
    val readingFontFamily: FontFamily? = null,
    val orbitPalette: OrbitPalette = OrbitPalette.Original,
    val orbitUserBubbleColor: Color? = null,
    val orbitAssistantBubbleColor: Color? = null
)

val LocalCoastAppearance = staticCompositionLocalOf { CoastAppearance() }

fun parseCoastHex(value: String): Color? {
    val clean = value.trim().removePrefix("#")
    if (!Regex("^[0-9a-fA-F]{6}$").matches(clean)) return null
    return runCatching { Color(0xFF000000L or clean.toLong(16)) }.getOrNull()
}
