package com.elementeracoast.app.feature.shell

import com.elementeracoast.app.ui.theme.*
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
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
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
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import com.elementeracoast.app.core.model.ChatSearchHit
import com.elementeracoast.app.feature.daily.SideRoomsRepository
import com.elementeracoast.app.feature.daily.CalendarAnniversaryStrip
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextField
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import kotlinx.coroutines.CancellationException
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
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
    onRefresh: () -> Unit,
    onClose: () -> Unit,
    onOpenRoomType: (RoomType) -> Unit,
    onSelectConversation: (String) -> Unit,
    onSelectSearchHit: (ChatSearchHit) -> Unit,
    onRenameConversation: (String, String) -> Unit,
    onDeleteConversation: (String) -> Unit,
    onOpenFeature: (FeatureDestination) -> Unit,
    orbitSticker: Int,
    onOpenOrbit: () -> Unit,
    onCycleTheme: () -> Unit
) {
    val recordsContext=androidx.compose.ui.platform.LocalContext.current
    val recordsStore=remember{com.elementeracoast.app.feature.records.RecordsStore(recordsContext)}
    var recordsSidebarVisible by remember{mutableStateOf(recordsStore.sidebarVisible())}
    androidx.compose.runtime.DisposableEffect(recordsStore){
        val listener=android.content.SharedPreferences.OnSharedPreferenceChangeListener{_,key->if(key=="sidebar")recordsSidebarVisible=recordsStore.sidebarVisible()}
        recordsStore.preferences().registerOnSharedPreferenceChangeListener(listener)
        onDispose{recordsStore.preferences().unregisterOnSharedPreferenceChangeListener(listener)}
    }

    var query by remember { mutableStateOf("") }
    var sideRoomsExpanded by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(state.activeRoomType, state.activeFeature) {
        if (state.activeFeature == null && (state.activeRoomType == RoomType.Radio || state.activeRoomType == RoomType.Lighthouse)) {
            sideRoomsExpanded = true
        }
    }
    val context = LocalContext.current
    val repository = remember(context.applicationContext, state.localMode) {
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
                OrbitIconButton(onClick = onClose) {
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
                        .then(if (orbitActive) Modifier.orbitPanel(inset = true) else Modifier.coastSurfaceBackground(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(CoastChatTokens.DrawerSearchRadius)))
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
                if (recordsSidebarVisible) item(key = "orbit-player") {
                    val source = remember { MutableInteractionSource() }
                    val pressed by source.collectIsPressedAsState()
                    val scale by orbitPressScale(pressed, .985f)
                    Row(Modifier.fillMaxWidth().graphicsLayer { scaleX = scale; scaleY = scale }.background(orbitCase, RoundedCornerShape(9.dp))
                        .clickable(interactionSource = source, indication = LocalIndication.current, role = androidx.compose.ui.semantics.Role.Button, onClick = onOpenOrbit)
                        .padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        val playing by com.elementeracoast.app.feature.records.LivePlayback.playing.collectAsState()
                        val angle=remember{androidx.compose.animation.core.Animatable(0f)}
                        LaunchedEffect(drawerOpen,playing){
                            if(drawerOpen&&playing){
                                while(android.animation.ValueAnimator.areAnimatorsEnabled()){
                                    val start=angle.value%360f
                                    angle.snapTo(start)
                                    angle.animateTo(start+360f,androidx.compose.animation.core.tween(
                                        15000,easing=androidx.compose.animation.core.LinearEasing))
                                }
                            }
                        }
                        androidx.compose.foundation.Image(painterResource(R.drawable.orbit_disc), null,
                            Modifier.size(42.dp).graphicsLayer{rotationZ=angle.value})
                        Spacer(Modifier.width(9.dp))
                        Column(Modifier.weight(1f)) {
                            Text("光碟机", color = orbitCaseInk, fontWeight = FontWeight.Bold)
                            Text("ORBIT  /  EC–01", color = orbitCaseInk, style = MaterialTheme.typography.labelSmall)
                        }
                        val decal = when (orbitSticker) {
                            0 -> R.drawable.orbit_sticker_binary_keys
                            1 -> R.drawable.orbit_sticker_pixel_film
                            2 -> R.drawable.orbit_sticker_retro_terminal
                            4 -> R.drawable.orbit_sticker_orbit_disc
                            5 -> R.drawable.orbit_sticker_bolt_cassette
                            else -> null
                        }
                        if (decal != null) androidx.compose.foundation.Image(painterResource(decal), null, Modifier.size(40.dp))
                        Text("▶", color = orbitCaseInk)
                    }
                }
                item { CalendarAnniversaryStrip(repository, drawerOpen, onSnackbar) }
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
                        state.activeFeature == FeatureDestination.Daily,
                        resourceTag = "coast_drawer_daily"
                    ) { onOpenFeature(FeatureDestination.Daily) }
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
                item {
                    PartitionConversationList(
                        repository = repository,
                        drawerOpen = drawerOpen,
                        localMode = state.localMode,
                        onSnackbar = onSnackbar,
                        onRefresh = onRefresh,
                        projectOperationsEnabled = !state.isStreaming && !state.isFinalizing && !state.historyLoading && !state.attachmentUploading,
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
                    "外观",
                    false,
                    subtitle = state.theme.label,
                    resourceTag = "coast_drawer_appearance",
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

private data class DrawerPartition(val id:String,val name:String)
private data class DrawerPartitionCatalog(val parts:List<DrawerPartition>,val memberships:Map<String,String>)
private fun decodeDrawerPartitions(value:JsonObject,project:Boolean=false):DrawerPartitionCatalog {
    fun rows(key:String)=(value[key] as? JsonArray ?: error("分区服务尚不可用")).map{it as? JsonObject ?: error("分区数据格式异常")}
    fun JsonObject.s(key:String)=get(key)?.jsonPrimitive?.contentOrNull ?: error("分区字段缺失")
    val parts=rows(if(project)"projects" else "partitions").map{DrawerPartition(it.s("id"),it.s("name"))}
    val ids=parts.map{it.id}.toSet()
    return DrawerPartitionCatalog(parts,rows("memberships").associate{it.s("conversation_id") to it.s(if(project)"project_id" else "partition_id")}.filterValues{it in ids})
}

@Composable
private fun PartitionConversationList(
    repository:SideRoomsRepository,drawerOpen:Boolean,localMode:Boolean,onSnackbar:(String)->Unit,onRefresh:()->Unit,projectOperationsEnabled:Boolean,
    conversations:List<ConversationSummary>,query:String,activeConversationId:String,featureActive:Boolean,
    onSelectConversation:(String)->Unit,onRenameConversation:(String,String)->Unit,onDeleteConversation:(String)->Unit
){
    val scope=rememberCoroutineScope()
    val context=LocalContext.current
    val layoutPrefs=remember(context.applicationContext,localMode){
        context.applicationContext.getSharedPreferences(if(localMode)"coast_drawer_layout_local_v1" else "coast_drawer_layout_online_v1",android.content.Context.MODE_PRIVATE)
    }
    val savedLayout=remember(layoutPrefs){
        runCatching{kotlinx.serialization.json.Json.parseToJsonElement(layoutPrefs.getString("layout","{}")?:"{}") as JsonObject}.getOrElse{JsonObject(emptyMap())}
    }
    var partitionOrder by remember(layoutPrefs){mutableStateOf((savedLayout["order"] as? JsonArray).orEmpty().mapNotNull{(it as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull})}
    var catalog by remember(repository){mutableStateOf<DrawerPartitionCatalog?>(null)}
    var projectCatalog by remember(repository){mutableStateOf<DrawerPartitionCatalog?>(null)}
    var projectFailed by remember(repository){mutableStateOf(false)}
    var projectPage by rememberSaveable { mutableStateOf(false) }
    var projectDetailId by rememberSaveable { mutableStateOf<String?>(null) }
    var externalExpanded by remember(layoutPrefs){mutableStateOf((savedLayout["externalExpanded"] as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull=="true")}
    var partitionImportTarget by remember(repository){mutableStateOf<String?>(null)}
    var importRequest by remember(repository){mutableStateOf(0)}
    var projectEdit by remember(repository){mutableStateOf<DrawerPartition?>(null)}
    var projectEditOpen by remember(repository){mutableStateOf(false)}
    var projectDraft by remember(repository){mutableStateOf("")}
    var projectRemove by remember(repository){mutableStateOf<DrawerPartition?>(null)}
    var projectMove by remember(repository){mutableStateOf<ConversationSummary?>(null)}
    var projectSettings by remember(repository){mutableStateOf<DrawerPartition?>(null)}
    var failed by remember(repository){mutableStateOf(false)}
    var busy by remember(repository){mutableStateOf(false)}
    var folds by remember(layoutPrefs){mutableStateOf((savedLayout["folds"] as? JsonObject).orEmpty().mapNotNull{(id,value)->(value as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull?.toBooleanStrictOrNull()?.let{id to it}}.toMap())}
    LaunchedEffect(layoutPrefs,partitionOrder,folds,externalExpanded){
        val value=JsonObject(mapOf(
            "order" to JsonArray(partitionOrder.map{ kotlinx.serialization.json.JsonPrimitive(it) }),
            "folds" to JsonObject(folds.mapValues{ kotlinx.serialization.json.JsonPrimitive(it.value) }),
            "externalExpanded" to kotlinx.serialization.json.JsonPrimitive(externalExpanded)
        ))
        layoutPrefs.edit().putString("layout",value.toString()).apply()
    }
    var edit by remember(repository){mutableStateOf<DrawerPartition?>(null)}
    var editOpen by remember(repository){mutableStateOf(false)}
    var draft by remember(repository){mutableStateOf("")}
    var remove by remember(repository){mutableStateOf<DrawerPartition?>(null)}
    var move by remember(repository){mutableStateOf<ConversationSummary?>(null)}
    suspend fun refresh(){
        try { projectCatalog=decodeDrawerPartitions(repository.chatProjects(),true);projectFailed=false }
        catch(e:CancellationException){throw e}
        catch(e:Exception){projectFailed=true}
        try { catalog=decodeDrawerPartitions(repository.chatPartitions());failed=false }
        catch(e:CancellationException){throw e}
        catch(e:Exception){failed=true}
    }
    LaunchedEffect(repository,drawerOpen,conversations.map{it.id}){
        if(drawerOpen&&!busy)refresh()
    }
    fun write(action:suspend ()->Unit){
        if(busy||failed)return
        busy=true
        scope.launch {
            try{action();refresh();if(failed)onSnackbar("分区已提交，但刷新失败，请重新打开侧栏。")}
            catch(e:CancellationException){throw e}
            catch(e:Exception){onSnackbar(e.message?:"分区操作失败。");refresh()}
            finally{busy=false}
        }
    }
    val current=catalog
    if(current==null){
        Text(if(failed)"分区暂不可用，显示旧版列表。" else "正在读取分区…",
            modifier=Modifier.padding(horizontal=10.dp),style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.onSurfaceVariant)
        if(failed)MigrationAction(onClick={scope.launch{refresh()}}){Text("重试")}
        ConversationList(conversations,query,activeConversationId,featureActive,onSelectConversation,onRenameConversation,onDeleteConversation)
        return
    }
    val filtered=filterConversations(conversations,query)
    val enabled=!busy&&!failed
    val projects=projectCatalog
    val projectEnabled=enabled&&!projectFailed&&projects!=null&&projectOperationsEnabled
    val assignedProjects=projects?.memberships.orEmpty()
    Column(verticalArrangement=Arrangement.spacedBy(3.dp)){
        DrawerEntry(Icons.Default.Folder,"项目",false){projectPage=true;projectDetailId=null}
        Spacer(Modifier.height(5.dp))
        HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
        val main=filtered.filter{it.roomType!=RoomType.Main||(it.id !in current.memberships&&it.id !in assignedProjects)}
        main.forEach{c->
            androidx.compose.runtime.key(c.id){
                ConversationRow(c,c.id==activeConversationId&&!featureActive,{onSelectConversation(c.id)},onRenameConversation,onDeleteConversation,
                    onMove=if(enabled&&c.roomType==RoomType.Main){{move=c}}else null,
                    onProject=if(projectEnabled&&c.roomType==RoomType.Main){{projectMove=c}}else null)
            }
        }
        val ranks=partitionOrder.withIndex().associate{it.value to it.index}
        val ordered=current.parts.sortedBy{ranks[it.id]?:Int.MAX_VALUE}
        fun shiftPartition(index:Int,direction:Int){
            val to=index+direction
            if(to !in ordered.indices)return
            val ids=ordered.map{it.id}.toMutableList()
            val moved=ids.removeAt(index);ids.add(to,moved)
            partitionOrder=ids
        }
        ordered.forEachIndexed{index,part->
            androidx.compose.runtime.key(part.id){
                val items=filtered.filter{current.memberships[it.id]==part.id&&it.roomType==RoomType.Main&&it.id !in assignedProjects}
                val expanded=query.isNotBlank()||(folds[part.id]?:items.any{it.id==activeConversationId})
                Spacer(Modifier.height(5.dp))
                HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
                Row(verticalAlignment=Alignment.CenterVertically){
                    Row(Modifier.weight(1f).clickable{folds=folds+(part.id to !expanded)}.padding(horizontal=12.dp,vertical=10.dp),verticalAlignment=Alignment.CenterVertically){
                        Text(part.name,modifier=Modifier.weight(1f),maxLines=1,overflow=TextOverflow.Ellipsis,color=MaterialTheme.colorScheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
                        Icon(if(expanded)Icons.Default.KeyboardArrowDown else Icons.Default.KeyboardArrowRight,if(expanded)"收起分区" else "展开分区",modifier=Modifier.size(18.dp))
                    }
                    OrganizationMenu(enabled=enabled,onRename={edit=part;draft=part.name;editOpen=true},onRemove={remove=part},onImport=if(projectOperationsEnabled){{partitionImportTarget=part.id;importRequest++}}else null,
                        onUp=if(index>0){{shiftPartition(index,-1)}}else null,
                        onDown=if(index<ordered.lastIndex){{shiftPartition(index,1)}}else null)
                }
                if(expanded){
                    if(items.isEmpty())Text("暂无窗口",modifier=Modifier.padding(horizontal=12.dp,vertical=8.dp),color=MaterialTheme.colorScheme.onSurfaceVariant,style=MaterialTheme.typography.bodySmall)
                    items.forEach{c->androidx.compose.runtime.key(c.id){
                        ConversationRow(c,c.id==activeConversationId&&!featureActive,{onSelectConversation(c.id)},onRenameConversation,onDeleteConversation,
                            onMove=if(enabled){{move=c}}else null,onProject=if(projectEnabled){{projectMove=c}}else null)
                    }}
                }
            }
        }
        if(failed){Text("分区同步失败，暂时不能修改。",color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall);MigrationAction(onClick={scope.launch{refresh()}}){Text("重试")}}
        Spacer(Modifier.height(5.dp))
        HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
        Row(Modifier.fillMaxWidth().clickable{externalExpanded=!externalExpanded}.padding(horizontal=12.dp,vertical=10.dp),verticalAlignment=Alignment.CenterVertically){
            Icon(Icons.Default.Folder,null,modifier=Modifier.size(18.dp),tint=MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.width(8.dp))
            Text("外来记录",modifier=Modifier.weight(1f),color=MaterialTheme.colorScheme.onSurfaceVariant,style=MaterialTheme.typography.bodyMedium)
            Icon(if(externalExpanded)Icons.Default.KeyboardArrowDown else Icons.Default.KeyboardArrowRight,if(externalExpanded)"收起管理" else "展开管理",modifier=Modifier.size(18.dp))
        }
        if(externalExpanded)Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(6.dp)){
            MigrationAction(enabled=enabled,modifier=Modifier.weight(1f),onClick={edit=null;draft="";editOpen=true}){Text("新建分区",style=MaterialTheme.typography.labelMedium)}
            MigrationAction(enabled=enabled&&projectOperationsEnabled,modifier=Modifier.weight(1f),onClick={partitionImportTarget=null;importRequest++}){Text("导入记录",style=MaterialTheme.typography.labelMedium)}
        }
        RikkaImportEntry(repository,{onRefresh();scope.launch{refresh()}},onSnackbar,enabled=enabled&&projectOperationsEnabled,showButton=false,request=importRequest,defaultPartition=partitionImportTarget,preferExternal=true)
    }
    if(projectPage){
        val detail=projects?.parts?.firstOrNull{it.id==projectDetailId}
        fun back(){if(projectDetailId!=null)projectDetailId=null else projectPage=false}
        Dialog(onDismissRequest={back()},properties=DialogProperties(usePlatformDefaultWidth=false)){
            Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(16.dp)){
                Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                    IconButton(onClick={back()}){Icon(Icons.Default.ArrowBack,"返回")}
                    Text(detail?.name?:"项目",modifier=Modifier.weight(1f),style=MaterialTheme.typography.titleLarge,maxLines=1,overflow=TextOverflow.Ellipsis)
                    if(detail==null)IconButton(enabled=projectEnabled,onClick={projectEdit=null;projectDraft="";projectEditOpen=true}){Icon(Icons.Default.Add,"新建项目")}
                    else{
                        IconButton(enabled=projectEnabled,onClick={write{
                            val result=repository.createProjectConversation(detail.id)
                            val id=(result["conversation"] as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull ?: error("新聊天未返回窗口 ID")
                            projectPage=false;projectDetailId=null;onSelectConversation(id)
                        }}){Icon(Icons.Default.Edit,"项目内新聊天")}
                        IconButton(enabled=projectEnabled,onClick={projectSettings=detail}){Icon(Icons.Default.Settings,"项目设置")}
                    }
                }
                HorizontalDivider(color=MaterialTheme.colorScheme.outlineVariant)
                if(projectFailed){Text("项目同步失败，暂时不能修改。",color=MaterialTheme.colorScheme.error);MigrationAction(onClick={scope.launch{refresh()}}){Text("重试")}}
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()),verticalArrangement=Arrangement.spacedBy(3.dp)){
                    if(detail==null){
                        projects?.parts?.forEach{part->
                            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
                                Row(Modifier.weight(1f).clickable{projectDetailId=part.id}.padding(12.dp),verticalAlignment=Alignment.CenterVertically){
                                    Icon(Icons.Default.Folder,null,tint=MaterialTheme.colorScheme.onSurfaceVariant)
                                    Spacer(Modifier.width(10.dp))
                                    Text(part.name,modifier=Modifier.weight(1f),maxLines=1,overflow=TextOverflow.Ellipsis)
                                    Icon(Icons.Default.KeyboardArrowRight,"进入")
                                }
                                OrganizationMenu(enabled=projectEnabled,onRename={projectEdit=part;projectDraft=part.name;projectEditOpen=true},onRemove={projectRemove=part})
                            }
                        }
                    }else{
                        conversations.filter{assignedProjects[it.id]==detail.id}.forEach{c->
                            ConversationRow(c,c.id==activeConversationId&&!featureActive,{projectPage=false;projectDetailId=null;onSelectConversation(c.id)},onRenameConversation,onDeleteConversation,onProject=if(projectEnabled){{projectMove=c}}else null)
                        }
                    }
                }
            }
        }
    }
    projectSettings?.let{part->ProjectSettingsDialog(repository,part.id,part.name,onDismiss={projectSettings=null},onSaved={onSnackbar("项目自定义已保存，下次生成时生效。");projectSettings=null})}
    if(projectEditOpen)MigrationDialog(onDismissRequest={projectEditOpen=false},title={Text(if(projectEdit==null)"新建项目" else "项目改名")},
        text={MigrationTextField(projectDraft,{projectDraft=it.take(80)},"项目名称（1–80 字符）")},
        confirmButton={MigrationAction(enabled=projectEnabled&&projectDraft.trim().length in 1..80,onClick={
            val pid=projectEdit?.id;val name=projectDraft.trim();projectEditOpen=false
            write{repository.saveChatProject(pid,name)}
        }){Text("保存")}},dismissButton={MigrationAction(onClick={projectEditOpen=false}){Text("取消")}})
    projectRemove?.let{part->MigrationDialog(onDismissRequest={projectRemove=null},title={Text("移除项目？")},
        text={Text("项目中的窗口回到主分区，聊天正文不会删除。")},
        confirmButton={MigrationAction(enabled=projectEnabled,onClick={projectRemove=null;write{repository.deleteChatProject(part.id);if(projectDetailId==part.id)projectDetailId=null}}){Text("确认移除")}},
        dismissButton={MigrationAction(onClick={projectRemove=null}){Text("取消")}})}
    projectMove?.let{c->MigrationDialog(onDismissRequest={projectMove=null},title={Text("移动至项目")},
        text={Column(Modifier.heightIn(max=300.dp).verticalScroll(rememberScrollState())){
            val assigned=assignedProjects[c.id]
            MigrationAction(enabled=projectEnabled&&assigned!=null,onClick={projectMove=null;write{repository.moveChatProject(c.id,null)}}){Text("移出项目，回主分区")}
            projects?.parts?.forEach{part->
                MigrationAction(enabled=projectEnabled,onClick={projectMove=null;write{repository.moveChatProject(c.id,part.id)}}){Text(part.name+if(assigned==part.id)" · 当前" else "")}
            }
        }},confirmButton={MigrationAction(onClick={projectMove=null}){Text("取消")}})}
    if(editOpen)MigrationDialog(onDismissRequest={editOpen=false},title={Text(if(edit==null)"新建分区" else "分区改名")},
        text={MigrationTextField(draft,{draft=it.take(80)},"分区名称（1–80 字符）")},
        confirmButton={MigrationAction(enabled=enabled&&draft.trim().length in 1..80&&draft.none{it=='\r'||it=='\n'||it=='\t'},onClick={
            val id=edit?.id;val name=draft.trim();editOpen=false
            write{val saved=repository.saveChatPartition(id,name);val pid=(saved["partition"] as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull;if(pid!=null)folds=folds+(pid to true)}
        }){Text("保存")}},dismissButton={MigrationAction(onClick={editOpen=false}){Text("取消")}})
    remove?.let{part->MigrationDialog(onDismissRequest={remove=null},title={Text("移除分区？")},
        text={Text("「${part.name}」中的窗口会回到主分区，聊天正文不会删除。")},
        confirmButton={MigrationAction(enabled=enabled,onClick={remove=null;write{repository.deleteChatPartition(part.id);folds=folds-part.id;partitionOrder=partitionOrder.filterNot{it==part.id}}}){Text("确认移除")}},
        dismissButton={MigrationAction(onClick={remove=null}){Text("取消")}})}
    move?.let{c->MigrationDialog(onDismissRequest={move=null},title={Text("移动至分区")},
        text={Column(Modifier.heightIn(max=300.dp).verticalScroll(rememberScrollState())){
            val assigned=current.memberships[c.id]
            MigrationAction(enabled=enabled,onClick={move=null;write{repository.moveChatPartition(c.id,null)}}){Text(if(assigned==null)"主分区 · 当前" else "主分区")}
            current.parts.forEach{part->
                MigrationAction(enabled=enabled,onClick={move=null;write{repository.moveChatPartition(c.id,part.id);folds=folds+(part.id to true)}}){Text(part.name+if(assigned==part.id)" · 当前" else "")}
            }
        }},confirmButton={MigrationAction(onClick={move=null}){Text("取消")}})}
}

@Composable
private fun OrganizationMenu(enabled:Boolean,onRename:()->Unit,onRemove:()->Unit,onImport:(()->Unit)?=null,onUp:(()->Unit)?=null,onDown:(()->Unit)?=null){
    var open by remember { mutableStateOf(false) }
    Box{
        IconButton(enabled=enabled,onClick={open=true}){Icon(Icons.Default.MoreVert,"管理",tint=MaterialTheme.colorScheme.onSurfaceVariant)}
        DropdownMenu(expanded=open,onDismissRequest={open=false},containerColor=MaterialTheme.colorScheme.background){
            DropdownMenuItem(text={Text("改名")},onClick={open=false;onRename()})
            if(onImport!=null)DropdownMenuItem(text={Text("导入到此分区")},onClick={open=false;onImport()})
            if(onUp!=null)DropdownMenuItem(text={Text("向上移动")},onClick={open=false;onUp()})
            if(onDown!=null)DropdownMenuItem(text={Text("向下移动")},onClick={open=false;onDown()})
            DropdownMenuItem(text={Text("移除",color=MaterialTheme.colorScheme.error)},onClick={open=false;onRemove()})
        }
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun DrawerEntry(
    icon: ImageVector,
    title: String,
    selected: Boolean,
    subtitle: String? = null,
    expanded: Boolean? = null,
    resourceTag: String? = null,
    onClick: () -> Unit
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by if (orbitActive) orbitPressScale(pressed, .985f) else animateFloatAsState(if (pressed) .98f else 1f, label = "drawer press")
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .coastSurfaceBackground(
                if (selected) MaterialTheme.colorScheme.surfaceVariant else MaterialTheme.colorScheme.surface,
                RoundedCornerShape(CoastChatTokens.DrawerEntryRadius)
            )
            .clickable(interactionSource = interaction, indication = LocalIndication.current, onClick = onClick)
            .then(if(resourceTag==null)Modifier else Modifier.testTag(resourceTag).semantics{testTagsAsResourceId=true})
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
    onDelete: (String) -> Unit,
    onMove: (() -> Unit)? = null,
    onProject: (() -> Unit)? = null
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
            onDelete = onDelete,
            onMove = onMove,
            onProject = onProject
        )
    }
}
