package com.elementeracoast.app.feature.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.MailOutline
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Pets
import androidx.compose.material.icons.filled.Radio
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Today
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import com.elementeracoast.app.core.model.ChatSearchHit
import com.elementeracoast.app.feature.daily.SideRoomsRepository
import com.elementeracoast.app.feature.daily.CalendarAnniversaryStrip
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.R
import com.elementeracoast.app.core.model.CoastShellState
import com.elementeracoast.app.core.model.ConversationSummary
import com.elementeracoast.app.core.model.FeatureDestination
import com.elementeracoast.app.core.model.RoomType
import com.elementeracoast.app.core.model.filterConversations
import com.elementeracoast.app.ui.theme.CoastChatTokens
import com.elementeracoast.app.ui.theme.coastSurfaceBackground

@Composable
internal fun CoastDrawer(
    state: CoastShellState,
    drawerOpen: Boolean,
    onSnackbar: (String) -> Unit,
    onClose: () -> Unit,
    onOpenRoomType: (RoomType) -> Unit,
    onSelectConversation: (String) -> Unit,
    onSelectSearchHit: (ChatSearchHit) -> Unit,
    onRenameConversation: (String, String) -> Unit,
    onDeleteConversation: (String) -> Unit,
    onOpenFeature: (FeatureDestination) -> Unit,
    onCycleTheme: () -> Unit
) {
    var query by remember { mutableStateOf("") }
    var sideRoomsExpanded by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(state.activeRoomType, state.activeFeature) {
        if (state.activeFeature == null && (state.activeRoomType == RoomType.Radio || state.activeRoomType == RoomType.Lighthouse)) {
            sideRoomsExpanded = true
        }
    }
    val context = LocalContext.current
    val repository = remember(context.applicationContext) {
        SideRoomsRepository.production(context.applicationContext)
    }
    val scope = rememberCoroutineScope()
    var searchHits by remember { mutableStateOf<List<ChatSearchHit>>(emptyList()) }
    var searchCursor by remember { mutableStateOf("") }
    var searchBusy by remember { mutableStateOf(false) }
    var searchError by remember { mutableStateOf("") }

    LaunchedEffect(query) {
        val requested = query.trim()
        if (requested.isBlank()) {
            searchHits = emptyList()
            searchCursor = ""
            searchBusy = false
            searchError = ""
            return@LaunchedEffect
        }
        delay(260)
        searchBusy = true
        try {
            val response = repository.chatSearch(requested)
            searchHits = (response["results"] as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonObject)?.let(ChatSearchHit::fromJson) }
            searchCursor = response["next_cursor"]?.toString()?.trim('"').orEmpty()
            searchError = ""
        } catch (error: Exception) {
            searchError = error.message ?: "搜索暂时不可用。"
            searchHits = emptyList()
            searchCursor = ""
        } finally { searchBusy = false }
    }

    fun loadMoreSearch() {
        val requested = query.trim()
        val cursor = searchCursor
        if (requested.isBlank() || cursor.isBlank() || searchBusy) return
        scope.launch {
            searchBusy = true
            try {
                val response = repository.chatSearch(requested, cursor)
                if (query.trim() != requested) return@launch
                searchHits = searchHits + (response["results"] as? JsonArray).orEmpty()
                    .mapNotNull { (it as? JsonObject)?.let(ChatSearchHit::fromJson) }
                searchCursor = response["next_cursor"]?.toString()?.trim('"').orEmpty()
                searchError = ""
            } catch (error: Exception) {
                if (query.trim() == requested) searchError = error.message ?: "加载下一页失败。"
            } finally { searchBusy = false }
        }
    }

    ModalDrawerSheet(
        modifier = Modifier.width(CoastChatTokens.DrawerWidth),
        drawerContainerColor = MaterialTheme.colorScheme.surface
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(
                        start = CoastChatTokens.DrawerOuterHorizontalPadding,
                        end = CoastChatTokens.DrawerOuterHorizontalPadding,
                        top = CoastChatTokens.DrawerHeaderTopPadding,
                        bottom = CoastChatTokens.DrawerHeaderBottomPadding
                    ),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onClose) {
                    Icon(
                        Icons.Default.Close,
                        contentDescription = "关闭侧边栏",
                        modifier = Modifier.size(CoastChatTokens.DrawerCloseGlyph)
                    )
                }
                Spacer(Modifier.width(5.dp))
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .coastSurfaceBackground(
                            MaterialTheme.colorScheme.surfaceVariant,
                            RoundedCornerShape(CoastChatTokens.DrawerSearchRadius)
                        )
                        .padding(
                            horizontal = CoastChatTokens.DrawerSearchHorizontalPadding,
                            vertical = CoastChatTokens.DrawerSearchVerticalPadding
                        ),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        Icons.Default.Search,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(CoastChatTokens.DrawerSearchGlyph)
                    )
                    Spacer(Modifier.width(CoastChatTokens.DrawerSearchGap))
                    BasicTextField(
                        value = query,
                        onValueChange = {
                            query = it.take(100)
                            searchHits = emptyList()
                            searchCursor = ""
                            searchError = ""
                        },
                        modifier = Modifier.weight(1f),
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodyMedium.copy(
                            color = MaterialTheme.colorScheme.onSurface,
                            fontSize = CoastChatTokens.DrawerTextSize
                        ),
                        cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                        decorationBox = { inner ->
                            if (query.isEmpty()) {
                                Text("搜索窗口与原文", color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            inner()
                        }
                    )
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            LazyColumn(
                modifier = Modifier.weight(1f),
                contentPadding = PaddingValues(
                    horizontal = CoastChatTokens.DrawerOuterHorizontalPadding,
                    vertical = CoastChatTokens.DrawerContentVerticalPadding
                ),
                verticalArrangement = Arrangement.spacedBy(CoastChatTokens.DrawerItemGap)
            ) {
                item { CalendarAnniversaryStrip(repository, drawerOpen, onSnackbar) }
                item { DrawerSectionLabel("聊天入口") }
                item {
                    DrawerEntry(
                        Icons.Default.Edit,
                        RoomType.Main.drawerLabel,
                        state.activeRoomType == RoomType.Main && state.activeFeature == null
                    ) { onOpenRoomType(RoomType.Main) }
                }
                item {
                    DrawerEntry(
                        Icons.Default.Forum,
                        "多功能副聊天室",
                        !sideRoomsExpanded && state.activeFeature == null && state.activeRoomType != RoomType.Main,
                        expanded = sideRoomsExpanded
                    ) { sideRoomsExpanded = !sideRoomsExpanded }
                }
                if (sideRoomsExpanded) {
                    item {
                        Column(modifier = Modifier.padding(start = 16.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            DrawerEntry(
                                Icons.Default.Radio,
                                RoomType.Radio.drawerLabel,
                                state.activeRoomType == RoomType.Radio && state.activeFeature == null
                            ) { onOpenRoomType(RoomType.Radio) }
                            DrawerEntry(
                                Icons.Default.MailOutline,
                                RoomType.Lighthouse.drawerLabel,
                                state.activeRoomType == RoomType.Lighthouse && state.activeFeature == null
                            ) { onOpenRoomType(RoomType.Lighthouse) }
                        }
                    }
                }
                item {
                    DrawerEntry(
                        Icons.Default.Pets,
                        "记忆",
                        state.activeFeature == FeatureDestination.Memory
                    ) { onOpenFeature(FeatureDestination.Memory) }
                }
                item {
                    DrawerEntry(
                        Icons.Default.Today,
                        "小组件",
                        state.activeFeature == FeatureDestination.Daily
                    ) { onOpenFeature(FeatureDestination.Daily) }
                }
                item {
                    Spacer(Modifier.height(6.dp))
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
                if (query.isNotBlank()) {
                    item { DrawerSectionLabel("聊天原文") }
                    item {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (searchBusy && searchHits.isEmpty()) {
                                Text("正在查找原文…",
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            searchHits.forEach { hit ->
                                Column(
                                    modifier = Modifier.fillMaxWidth()
                                        .coastSurfaceBackground(
                                            MaterialTheme.colorScheme.surfaceVariant,
                                            RoundedCornerShape(14.dp)
                                        )
                                        .clickable {
                                            if (hit.kind == "conversation") onSelectConversation(hit.conversationId)
                                            else onSelectSearchHit(hit)
                                        }
                                        .padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    Text(hit.conversationTitle.ifBlank { "未命名聊天" },
                                        fontWeight = FontWeight.SemiBold,
                                        style = MaterialTheme.typography.bodyMedium)
                                    Text(if (hit.kind == "conversation") "窗口标题" else
                                        if (hit.role == com.elementeracoast.app.core.model.MessageRole.User)
                                            "用户原文" else "助手原文",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.primary)
                                    Text(hit.snippet.take(230), maxLines = 4,
                                        style = MaterialTheme.typography.bodySmall,
                                        overflow = TextOverflow.Ellipsis,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                            if (searchError.isNotBlank()) {
                                Text("搜索失败：" + searchError,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.error)
                            }
                            if (!searchBusy && searchHits.isEmpty() && searchError.isBlank()) {
                                Text("没有找到匹配的聊天原文。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            if (searchCursor.isNotBlank()) {
                                TextButton(onClick = ::loadMoreSearch, enabled = !searchBusy) {
                                    Text("继续查找")
                                }
                            }
                        }
                    }
                }
                item { DrawerSectionLabel("聊天窗口") }
                item {
                    ConversationList(
                        conversations = state.conversations,
                        query = query,
                        activeConversationId = state.activeConversationId,
                        featureActive = state.activeFeature != null,
                        onSelectConversation = onSelectConversation,
                        onRenameConversation = onRenameConversation,
                        onDeleteConversation = onDeleteConversation
                    )
                }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Column(
                modifier = Modifier.padding(
                    horizontal = CoastChatTokens.DrawerOuterHorizontalPadding,
                    vertical = CoastChatTokens.DrawerBottomVerticalPadding
                )
            ) {
                DrawerEntry(
                    Icons.Default.Palette,
                    "主题",
                    false,
                    subtitle = state.theme.label,
                    onClick = onCycleTheme
                )
                DrawerUtilityEntry(
                    R.drawable.ic_coast_wolf,
                    "屋主设置",
                    "屋主设置入口",
                    state.activeFeature == FeatureDestination.Wolf
                ) { onOpenFeature(FeatureDestination.Wolf) }
                DrawerUtilityEntry(
                    R.drawable.ic_coast_serpent,
                    "模型工作台",
                    "模型工作台",
                    state.activeFeature == FeatureDestination.ActionLog
                ) { onOpenFeature(FeatureDestination.ActionLog) }
            }
        }
    }
}

@Composable
private fun DrawerSectionLabel(text: String) {
    Text(
        text = text,
        modifier = Modifier.padding(start = 10.dp, top = 8.dp, bottom = 2.dp),
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.SemiBold
    )
}

@Composable
fun ConversationList(
    conversations: List<ConversationSummary>,
    query: String,
    activeConversationId: String,
    featureActive: Boolean,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: (String, String) -> Unit,
    onDeleteConversation: (String) -> Unit
) {
    val filtered = filterConversations(conversations, query)
    val coast = filtered.filter { it.source != "rikkahub" }
    val rikka = filtered.filter { it.source == "rikkahub" }
    var rikkaExpanded by remember { mutableStateOf(false) }
    val showRikka = rikkaExpanded || query.isNotBlank()

    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
        if (coast.isEmpty()) {
            Text(
                if (query.isBlank()) "还没有普通聊天窗口" else "没有匹配的普通窗口",
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 14.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyMedium
            )
        } else {
            coast.forEach { conversation ->
                ConversationRow(
                    conversation = conversation,
                    selected = conversation.id == activeConversationId && !featureActive,
                    onClick = { onSelectConversation(conversation.id) },
                    onRename = onRenameConversation,
                    onDelete = onDeleteConversation
                )
            }
        }

        Spacer(Modifier.height(5.dp))
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable { rikkaExpanded = !rikkaExpanded }
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                "RikkaHub",
                modifier = Modifier.weight(1f),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold
            )
            Text(
                if (showRikka) "⌃" else "⌄",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyMedium
            )
        }

        if (showRikka) {
            if (rikka.isEmpty()) {
                Text(
                    "还没有导入 RikkaHub 窗口",
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium
                )
            } else {
                rikka.forEach { conversation ->
                    ConversationRow(
                        conversation = conversation,
                        selected = conversation.id == activeConversationId && !featureActive,
                        onClick = { onSelectConversation(conversation.id) },
                        onRename = onRenameConversation,
                        onDelete = onDeleteConversation
                    )
                }
            }
        }
    }
}

@Composable
private fun DrawerEntry(
    icon: ImageVector,
    title: String,
    selected: Boolean,
    subtitle: String? = null,
    expanded: Boolean? = null,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .coastSurfaceBackground(
                if (selected) MaterialTheme.colorScheme.surfaceVariant else MaterialTheme.colorScheme.surface,
                RoundedCornerShape(CoastChatTokens.DrawerEntryRadius)
            )
            .clickable(onClick = onClick)
            .padding(
                horizontal = CoastChatTokens.DrawerEntryHorizontalPadding,
                vertical = if (subtitle == null) {
                    CoastChatTokens.DrawerEntryVerticalPadding
                } else {
                    CoastChatTokens.DrawerEntrySubtitleVerticalPadding
                }
            ),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(CoastChatTokens.DrawerEntryGlyph)
        )
        Spacer(Modifier.width(CoastChatTokens.DrawerEntryGap))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                title,
                style = MaterialTheme.typography.bodyMedium.copy(fontSize = CoastChatTokens.DrawerTextSize),
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
            )
            if (subtitle != null) {
                Text(
                    subtitle,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontSize = CoastChatTokens.DrawerSecondaryTextSize
                    )
                )
            }
        }
        if (expanded != null) {
            Icon(
                if (expanded) Icons.Default.KeyboardArrowDown else Icons.Default.KeyboardArrowRight,
                contentDescription = if (expanded) "收起副聊天室" else "展开副聊天室",
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp)
            )
        }
    }
}

@Composable
private fun DrawerUtilityEntry(
    iconRes: Int,
    title: String,
    subtitle: String,
    selected: Boolean,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .coastSurfaceBackground(
                if (selected) MaterialTheme.colorScheme.surfaceVariant else MaterialTheme.colorScheme.surface,
                RoundedCornerShape(CoastChatTokens.DrawerEntryRadius)
            )
            .clickable(onClick = onClick)
            .padding(
                horizontal = CoastChatTokens.DrawerEntryHorizontalPadding,
                vertical = CoastChatTokens.DrawerEntrySubtitleVerticalPadding
            ),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier.size(CoastChatTokens.DrawerUtilityIconBox),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                painter = painterResource(iconRes),
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(CoastChatTokens.DrawerUtilityIcon)
            )
        }
        Spacer(Modifier.width(CoastChatTokens.DrawerUtilityGap))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                title,
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontSize = CoastChatTokens.DrawerUtilityTitleSize
                ),
                fontWeight = FontWeight.Medium
            )
            Text(
                subtitle,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall.copy(
                    fontSize = CoastChatTokens.DrawerUtilitySubtitleSize
                )
            )
        }
    }
}

@Composable
private fun ConversationRow(
    conversation: ConversationSummary,
    selected: Boolean,
    onClick: () -> Unit,
    onRename: (String, String) -> Unit,
    onDelete: (String) -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .coastSurfaceBackground(
                if (selected) MaterialTheme.colorScheme.surfaceVariant else MaterialTheme.colorScheme.surface,
                RoundedCornerShape(CoastChatTokens.DrawerEntryRadius)
            ),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            conversation.title,
            modifier = Modifier
                .weight(1f)
                .clickable(onClick = onClick)
                .padding(
                    start = CoastChatTokens.DrawerEntryHorizontalPadding,
                    top = CoastChatTokens.ConversationVerticalPadding,
                    bottom = CoastChatTokens.ConversationVerticalPadding
                ),
            style = MaterialTheme.typography.bodyMedium.copy(fontSize = CoastChatTokens.DrawerTextSize),
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        ConversationActionsButton(
            conversation = conversation,
            onRename = onRename,
            onDelete = onDelete
        )
    }
}
