package com.elementeracoast.app.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance

/** One Orbit theme, five interchangeable cases. IDs match the existing deck selector. */
enum class OrbitPalette(val label: String, val housing: Color, val key: Color, val display: Color,
                        val signal: Color, val paper: Color, val card: Color, val userBubble: Color,
                        val caseInk: Color) {
    Original("原版奶油", Color(0xFF29444F), Color(0xFFFFF5DE), Color(0xFFB7D8CF), Color(0xFFED925E), Color(0xFFF5EEDF), Color(0xFFFFF9EB), Color(0xFFD0E2D7), Color(0xFFFFF5DE)),
    Graphite("石墨黑", Color(0xFF34383C), Color(0xFFE3E1D9), Color(0xFFC8D7B8), Color(0xFFF0B55F), Color(0xFFEEEAE0), Color(0xFFFFF9EB), Color(0xFFD4DDC6), Color(0xFFF5EEDF)),
    Berry("莓果粉", Color(0xFF773C4D), Color(0xFFFFE7D9), Color(0xFFF1C6C3), Color(0xFFFF927C), Color(0xFFFAEEE9), Color(0xFFFFF9EB), Color(0xFFF3D2C9), Color(0xFFFFF5DE)),
    SandGold("白沙金", Color(0xFFF6F0E5), Color(0xFFDBC5A0), Color(0xFFDED9BD), Color(0xFFC99961), Color(0xFFF8F3E9), Color(0xFFFFFAF0), Color(0xFFE9DDC2), Color(0xFF514838)),
    SeaSalt("海盐灰绿", Color(0xFF455B5D), Color(0xFFDBE3D5), Color(0xFFC2D4CF), Color(0xFFDCA678), Color(0xFFEDF0E7), Color(0xFFFBFBF2), Color(0xFFCBDED6), Color(0xFFF5EEDF));

    val lightHousing: Boolean get() = housing.luminance() > .45f
    fun applyTo(base: CoastThemePalette): CoastThemePalette =
        if (this == Original) base else base.copy(background = paper, surface = card, card = card)
    companion object {
        fun fromStored(value: String): OrbitPalette = entries.firstOrNull { it.name == value } ?: Original
        fun fromIndex(value: Int): OrbitPalette = entries.getOrElse(value) { Original }
    }
}
