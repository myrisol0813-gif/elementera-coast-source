package com.elementeracoast.app.feature.memory

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.feature.shell.FeaturePageTopBar
import com.elementeracoast.app.feature.shell.FeatureGuides

internal data class MemoryLandingItem(val title: String, val subtitle: String)

@Composable
fun MemoryLanding(
    repository: MemoryRepository,
    conversationId: String,
    openPendingInitially: Boolean,
    onPendingOpenConsumed: () -> Unit,
    onBackToChat: () -> Unit,
    onActionLogged: (String, String, String) -> Unit,
    onSnackbar: (String) -> Unit,
    guideTarget: String? = null,
    onGuideConsumed: () -> Unit = {},
    onOpenSource:(com.elementeracoast.app.core.model.ChatSearchHit)->Unit={},
) {
    var tab by remember { mutableStateOf(MemoryTab.Memory) }
    var pendingCreate by remember { mutableStateOf<MemoryTab?>(null) }
    var pendingOpen by remember { mutableStateOf(false) }
    LaunchedEffect(guideTarget) {
        if (guideTarget == null) return@LaunchedEffect
        if (guideTarget == "pending") {
            if (conversationId.isBlank()) onSnackbar("当前还没有聊天窗口，待确认区需要先进入一个窗口。")
            else pendingOpen = true
        } else {
            tab = when (guideTarget) {
                "memory" -> MemoryTab.Memory
                "seeds" -> MemoryTab.Seed
                "userPortrait" -> MemoryTab.UserPortrait
                "selfPortrait" -> MemoryTab.SelfPortrait
                "worldbook" -> MemoryTab.Worldbook
                "instructions" -> MemoryTab.Instructions
                else -> return@LaunchedEffect
            }
            pendingOpen = false
            pendingCreate = null
        }
        onGuideConsumed()
    }

    LaunchedEffect(conversationId) {
        runCatching { repository.refresh(conversationId) }
            .onFailure { onSnackbar(it.message ?: "记忆刷新失败") }
    }
    LaunchedEffect(openPendingInitially) {
        if (openPendingInitially) {
            if (conversationId.isBlank()) {
                onSnackbar("当前还没有聊天窗口，待确认区需要先进入一个窗口。")
            } else {
                pendingOpen = true
            }
            onPendingOpenConsumed()
        }
    }

    if (pendingOpen) {
        Column(Modifier.fillMaxSize()) {
            FeaturePageTopBar(
                title = "待确认区",
                guide = FeatureGuides.pending,
                subtitle = "当前窗口 · 只有确认后才进入记忆库或种子库",
                onBack = { pendingOpen = false },
                actionLabel = null,
                onAction = null
            )
            Box(Modifier.weight(1f)) {
                PendingPocketsScreen(repository = repository, onSnackbar = onSnackbar)
            }
        }
        return
    }

    val subtitle = when (tab) {
        MemoryTab.Memory -> "记忆库 · 已经确认的长期纸条"
        MemoryTab.Seed -> "种子库 · 可继续生长的意象与灵感"
        MemoryTab.UserPortrait -> "用户画像 · 模型如何长期认识当前用户"
        MemoryTab.SelfPortrait -> "自我画像 · 模型如何长期认识自己"
        MemoryTab.Worldbook -> "世界书 · 设定与关键词"
        MemoryTab.Instructions -> "自定义指令 · 长期参考背景与要求"
    }
    val action = when (tab) {
        MemoryTab.Memory, MemoryTab.Seed, MemoryTab.Worldbook -> "新增"
        MemoryTab.UserPortrait, MemoryTab.SelfPortrait, MemoryTab.Instructions -> null
    }
    val consumeCreate: () -> Unit = { if (pendingCreate == tab) pendingCreate = null }
    val selectTab: (MemoryTab) -> Unit = { next ->
        pendingCreate = null
        tab = next
    }

    Column(Modifier.fillMaxSize()) {
        FeaturePageTopBar(
            title = "记忆",
            guide = when (tab) {
                MemoryTab.Memory -> FeatureGuides.memory
                MemoryTab.Seed -> FeatureGuides.seeds
                MemoryTab.UserPortrait -> FeatureGuides.userPortrait
                MemoryTab.SelfPortrait -> FeatureGuides.selfPortrait
                MemoryTab.Worldbook -> FeatureGuides.worldbook
                MemoryTab.Instructions -> FeatureGuides.instructions
            },
            subtitle = subtitle,
            onBack = {
                pendingCreate = null
                onBackToChat()
            },
            actionLabel = action,
            onAction = action?.let { { pendingCreate = tab } }
        )

        Box(Modifier.weight(1f)) {
            when (tab) {
                MemoryTab.Memory -> Column(Modifier.fillMaxSize()) {
                    MemoryTabs(tab, selectTab)
                    MemoryLibraryScreen(
                        repository = repository,
                        createRequested = pendingCreate == MemoryTab.Memory,
                        onCreateConsumed = consumeCreate,
                        onOpenPending = {
                            if (conversationId.isBlank()) onSnackbar("当前还没有聊天窗口，待确认区需要先进入一个窗口。")
                            else pendingOpen = true
                        },
                        onActionLogged = onActionLogged,
                        onSnackbar = onSnackbar
                    )
                }
                MemoryTab.Seed -> Column(Modifier.fillMaxSize()) {
                    MemoryTabs(tab, selectTab)
                    SeedLibraryScreen(
                        repository = repository,
                        createRequested = pendingCreate == MemoryTab.Seed,
                        onCreateConsumed = consumeCreate,
                        onOpenPending = {
                            if (conversationId.isBlank()) onSnackbar("当前还没有聊天窗口，待确认区需要先进入一个窗口。")
                            else pendingOpen = true
                        },
                        onSnackbar = onSnackbar
                    )
                }
                MemoryTab.UserPortrait -> Column(Modifier.fillMaxSize()) {
                    MemoryTabs(tab, selectTab)
                    UserPortraitScreen(repository = repository, onSnackbar = onSnackbar)
                }
                MemoryTab.Worldbook -> Column(Modifier.fillMaxSize()) {
                    MemoryTabs(tab, selectTab)
                    WorldbookScreen(
                        repository = repository,
                        createRequested = pendingCreate == MemoryTab.Worldbook,
                        onCreateConsumed = consumeCreate,
                        onSnackbar = onSnackbar
                    )
                }
                MemoryTab.SelfPortrait -> Column(Modifier.fillMaxSize()) {
                    MemoryTabs(tab, selectTab)
                    SelfPortraitScreen(repository = repository, onSnackbar = onSnackbar,onOpenSource=onOpenSource)
                }
                MemoryTab.Instructions -> Column(Modifier.fillMaxSize()) {
                    MemoryTabs(tab, selectTab)
                    Spacer(Modifier.height(4.dp))
                    CustomInstructionsScreen(repository, onSnackbar)
                }
            }
        }
    }
}

internal fun memoryLandingItems(): List<MemoryLandingItem> =
    memoryTabRows().flatten().map { tab ->
        MemoryLandingItem(tab.title,when(tab){
            MemoryTab.Memory -> "已经确认的长期纸条"
            MemoryTab.Seed -> "未完成但有生长性的意象"
            MemoryTab.UserPortrait -> "你如何认识用户"
            MemoryTab.SelfPortrait -> "你如何认识自己"
            MemoryTab.Worldbook -> "词典"
            MemoryTab.Instructions -> "独立的单份 active 文档"
        })
    }
