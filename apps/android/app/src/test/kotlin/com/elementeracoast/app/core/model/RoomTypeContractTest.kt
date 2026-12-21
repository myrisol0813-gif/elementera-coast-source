package com.elementeracoast.app.core.model

import com.elementeracoast.app.ui.theme.CoastThemePreset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RoomTypeContractTest {
    @Test
    fun radioAndLighthouseTitlesKeepRequiredPrefixes() {
        assertEquals("【共通聊天室】新聊天 2", roomConversationTitle(RoomType.Radio, 2))
        assertEquals("【MCP 对话区】新聊天 3", roomConversationTitle(RoomType.Lighthouse, 3))
        assertEquals("新聊天 4", roomConversationTitle(RoomType.Main, 4))
        assertEquals("【共通聊天室】夜航", roomConversationTitle(RoomType.Radio, "【MCP 对话区】夜航"))
        assertEquals("新的窗口", roomConversationTitle(RoomType.Main, "【MCP 对话区】新的窗口"))
    }

    @Test
    fun nativeV1HasExactlyThreePwaRoomTypes() {
        assertEquals(
            listOf(RoomType.Main, RoomType.Radio, RoomType.Lighthouse),
            RoomType.entries
        )
        assertEquals(listOf("main", "radio", "lighthouse"), RoomType.entries.map { it.wireValue })
        assertTrue(RoomType.Radio.titlePrefix.isNotBlank())
        assertTrue(RoomType.Lighthouse.titlePrefix.isNotBlank())
    }

    @Test
    fun nativeThemeContractKeepsDefaultAndWardrobePresets() {
        assertEquals(CoastThemePreset.CoastDefault, CoastThemePreset.entries.first())
        assertEquals(17, CoastThemePreset.entries.size)
        assertEquals("光碟机", CoastThemePreset.Orbit.label)
        assertEquals("默认主题", CoastThemePreset.CoastDefault.label)
        assertTrue(CoastThemePreset.entries.any { it == CoastThemePreset.DeepBlueGold })
        assertTrue(CoastThemePreset.entries.any { it == CoastThemePreset.SnowLetter })
        assertTrue(CoastThemePreset.entries.any { it == CoastThemePreset.PurpleDreamTide })
        assertTrue(CoastThemePreset.entries.any { it == CoastThemePreset.CreamPaper })
        assertTrue(CoastThemePreset.entries.any { it == CoastThemePreset.Tundra })
        assertTrue(CoastThemePreset.entries.any { it == CoastThemePreset.Automatic })
    }
}
