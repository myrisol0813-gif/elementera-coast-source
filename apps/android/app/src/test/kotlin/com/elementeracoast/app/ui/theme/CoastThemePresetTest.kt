package com.elementeracoast.app.ui.theme

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CoastThemePresetTest {
    @Test fun wardrobeContainsNamedPresetsWithDefaultFirst() {
        assertEquals(17, CoastThemePreset.entries.size)
        assertEquals(CoastThemePreset.CoastDefault, CoastThemePreset.entries.first())
        assertEquals(
            listOf(
                "默认主题",
                "深蓝旧金",
                "柔粉主题",
                "雪野冷光",
                "雪地来信",
                "火烧云",
                "极光夜航",
                "像素电子宠物",
                "苏式旧纸",
                "极简海雾",
                "美式卡通",
                "草地绿洲",
                "紫色梦潮",
                "奶油纸牌",
                "苔原",
                "自动配色",
                "光碟机"
            ),
            CoastThemePreset.entries.map { it.label }
        )
    }

    @Test fun legacyModesMapIntoWardrobeWithoutCreatingSecondOwner() {
        assertEquals(CoastThemePreset.CoastDefault, CoastThemePreset.fromStored("Light"))
        assertEquals(CoastThemePreset.AuroraNight, CoastThemePreset.fromStored("Dark"))
        assertEquals(CoastThemePreset.DeepBlueGold, CoastThemePreset.fromStored("Gold"))
        assertEquals(CoastThemePreset.BlushModelPartner, CoastThemePreset.fromStored("BlushModelPartner"))
        assertEquals(CoastThemePreset.SnowLetter, CoastThemePreset.fromStored("SnowLetter"))
        assertEquals(CoastThemePreset.CoastDefault, CoastThemePreset.fromStored("unknown"))
    }

    @Test fun newPresetsPersistByStableName() {
        assertEquals(CoastThemePreset.Tundra, CoastThemePreset.fromStored("Tundra"))
        assertEquals(CoastThemePreset.Automatic, CoastThemePreset.fromStored("Automatic"))
        assertEquals(CoastThemePreset.Orbit, CoastThemePreset.fromStored("Orbit"))
    }

    @Test fun materialCardsInheritEverySelectedPalette() {
        CoastThemePreset.entries.forEach { preset ->
            val p = preset.palette()
            val colors = p.toColorScheme()
            assertEquals(p.surface, colors.surfaceContainerLow)
            assertEquals(p.card, colors.surfaceContainerHighest)
            assertEquals(p.primary, colors.surfaceTint)
            assertEquals(p.textPrimary, colors.onSurface)
            assertEquals(androidx.compose.ui.graphics.lerp(p.surface,p.card,.35f), colors.surfaceContainer)
            assertEquals(androidx.compose.ui.graphics.lerp(p.surface,p.card,.65f), colors.surfaceContainerHigh)
        }
    }

    @Test fun palettesExposeRequiredTokensAndAvoidFlatWhiteOrBlack() {
        CoastThemePreset.entries.forEach { preset ->
            val palette = preset.palette()
            assertNotEquals(palette.background, palette.primary)
            assertNotEquals(palette.card, palette.textPrimary)
            assertTrue(palette.textPrimary.alpha > .9f)
            assertTrue(palette.textSecondary.alpha > .9f)
            assertTrue(palette.border.alpha > .9f)
            assertTrue(palette.accent.alpha > .9f)
        }
    }
}
