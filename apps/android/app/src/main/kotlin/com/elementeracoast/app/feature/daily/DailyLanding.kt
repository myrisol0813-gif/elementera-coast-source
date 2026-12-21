package com.elementeracoast.app.feature.daily

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.AutoStories
import androidx.compose.ui.platform.LocalContext
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.core.model.ChatSearchHit
import com.elementeracoast.app.core.network.CoastApiException
import com.elementeracoast.app.feature.shell.FeaturePageTopBar
import com.elementeracoast.app.feature.shell.FeatureGuides
import com.elementeracoast.app.ui.theme.SnowLetterSurface
import com.elementeracoast.app.ui.theme.SnowLetterSurfaceRole
import kotlinx.coroutines.launch

internal data class DailyLandingItem(val title: String, val subtitle: String)
internal enum class DailyPage { Home, Moments, MomentCompose, Diary, DiaryCompose, Calendar, Library, Vault }
@Composable
fun DailyLanding(
    repository: DailyRepository,
    selectedModel: String = "",
    modelPartnerAvatarDataUrl: String,
    onUpdateModelPartnerAvatar: (String) -> Unit,
    onRefreshCoast: () -> Unit,
    onBackToChat: () -> Unit,
    onOpenSource: (ChatSearchHit) -> Unit,
    onActionLogged: (String, String, String) -> Unit,
    onSnackbar: (String) -> Unit,
    guideTarget: String? = null,
    onGuideConsumed: () -> Unit = {},
    openRecords:Boolean=false,
    onRecordsOpened:()->Unit={},
    onOpenDeck:()->Unit={},
) {
    var page by remember { mutableStateOf(DailyPage.Home) }
    var vaultGuideMode by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(guideTarget) {
        page = when (guideTarget) {
            "daily" -> DailyPage.Home
            "moments" -> DailyPage.Moments
            "diary" -> DailyPage.Diary
            "calendar" -> DailyPage.Calendar
            "vault", "collection" -> {
                vaultGuideMode = if (guideTarget == "collection") "treasures" else "basic"
                DailyPage.Vault
            }
            "pets" -> DailyPage.Home
            "library" -> DailyPage.Library
            else -> return@LaunchedEffect
        }
        onGuideConsumed()
    }
    var recordsOpen by remember { mutableStateOf(false) }
    LaunchedEffect(openRecords){if(openRecords){page=DailyPage.Home;recordsOpen=true;onRecordsOpened()}}
    if(recordsOpen)com.elementeracoast.app.feature.records.RecordsSheet(onOpenDeck={recordsOpen=false;onOpenDeck()}){recordsOpen=false}
    // The list leaves composition in a child page; retain its scroll at this owner.
    val homeScroll = rememberLazyListState()
    var libraryShelf by remember { mutableStateOf(true) }
    var libraryChromeVisible by remember { mutableStateOf(true) }
    var libraryImportRequest by remember { androidx.compose.runtime.mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val sideRooms = remember(context.applicationContext) { SideRoomsRepository.production(context.applicationContext) }

    suspend fun refreshDaily() {
        try {
            repository.refresh()
            onRefreshCoast()
            onSnackbar("资料已刷新")
        } catch (error: CoastApiException) {
            onSnackbar("小组件刷新失败：${error.message}")
        }
    }

    LaunchedEffect(repository) {
        try {
            repository.refresh()
        } catch (error: CoastApiException) {
            onSnackbar("小组件载入失败：${error.message}")
        }
    }

    val refreshAction: () -> Unit = {
        scope.launch { refreshDaily() }
        Unit
    }

    Box(Modifier.fillMaxSize()) {
      Column(Modifier.fillMaxSize()) {
        when (page) {
            DailyPage.Home -> FeaturePageTopBar(
                title = "小组件",
                guide = FeatureGuides.daily,
                subtitle = "朋友圈与日记",
                onBack = onBackToChat,
                actionLabel = "刷新",
                onAction = refreshAction,
                compact = true
            )
            DailyPage.Moments -> FeaturePageTopBar(
                title = "碳硅圈",
                guide = FeatureGuides.moments,
                subtitle = "动态与评论",
                onBack = { page = DailyPage.Home },
                actionLabel = "+ 动态",
                onAction = { page = DailyPage.MomentCompose },
                secondaryActionLabel = "刷新",
                onSecondaryAction = refreshAction,
                compact = true
            )
            DailyPage.MomentCompose -> FeaturePageTopBar(
                "写碳硅圈",
                "写入正式动态",
                { page = DailyPage.Moments },
                compact = true, guide = FeatureGuides.moments
            )
            DailyPage.Diary -> FeaturePageTopBar(
                title = "日记",
                guide = FeatureGuides.diary,
                subtitle = "正式日记",
                onBack = { page = DailyPage.Home },
                actionLabel = "+ 日记",
                onAction = { page = DailyPage.DiaryCompose },
                secondaryActionLabel = "刷新",
                onSecondaryAction = refreshAction,
                compact = true
            )
            DailyPage.DiaryCompose -> FeaturePageTopBar(
                "写日记",
                "写入正式日记",
                { page = DailyPage.Diary },
                compact = true, guide = FeatureGuides.diary
            )
            DailyPage.Calendar -> FeaturePageTopBar("日历", "公历 · 日程与纪念日", { page = DailyPage.Home }, compact = true, guide = FeatureGuides.calendar)
            DailyPage.Vault -> FeaturePageTopBar("文件库", "基本文件库与收藏", { page = DailyPage.Home }, compact = true, guide = FeatureGuides.vault)
            DailyPage.Library -> Unit
        }

        Box(Modifier.weight(1f)) {
            when (page) {
                DailyPage.Home -> DailyHome(scroll = homeScroll, onRecords={recordsOpen=true}, onOpen = {
                    page = it
                }, onFutureWidgets = {
                    onSnackbar("未来小组件还没有长出来；这里只保留 PWA 母版入口。")
                })
                DailyPage.Moments -> MomentScreen(
                    repository = repository,
                    selectedModel = selectedModel,
                    modelPartnerAvatarDataUrl = modelPartnerAvatarDataUrl,
                    onUpdateModelPartnerAvatar = onUpdateModelPartnerAvatar,
                    onActionLogged = onActionLogged,
                    onSnackbar = onSnackbar,
                    onCompose = { page = DailyPage.MomentCompose }
                )
                DailyPage.MomentCompose -> MomentComposeScreen(repository, selectedModel, onActionLogged, onSnackbar) { page = DailyPage.Moments }
                DailyPage.Diary -> DiaryScreen(repository, onActionLogged, onSnackbar) { page = DailyPage.DiaryCompose }
                DailyPage.DiaryCompose -> DiaryComposeScreen(repository, onActionLogged, onSnackbar) { page = DailyPage.Diary }
                DailyPage.Calendar -> CalendarScreen(sideRooms, onSnackbar)
                DailyPage.Vault -> CoastVaultScreen(sideRooms, onSnackbar, onOpenSource, guideMode = vaultGuideMode, onGuideModeConsumed = { vaultGuideMode = null })
                DailyPage.Library -> TidalLibraryScreen(
                    sideRooms, onSnackbar,
                    importRequest = libraryImportRequest,
                    onShelfChanged = { libraryShelf = it },
                    onReadingChromeChanged = { libraryChromeVisible = it }
                )
            }
        }
      }
      if(page==DailyPage.Library && libraryChromeVisible) {
          Box(Modifier.align(Alignment.TopCenter)) {
              FeaturePageTopBar(
                  title="书房",
                  guide=FeatureGuides.library,
                  subtitle="翻书、划线与批注",
                  onBack={page=DailyPage.Home},
                  actionLabel=if(libraryShelf)"＋" else null,
                  onAction={libraryImportRequest++},
                  compact=true
              )
          }
      }
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun DailyHome(scroll: LazyListState, onRecords:()->Unit, onOpen: (DailyPage) -> Unit, onFutureWidgets: () -> Unit) {

    val mapping = listOf(
        Triple(DailyPage.Moments, DailyLandingItem("碳硅圈", "动态与评论"), Icons.Default.FavoriteBorder),
        Triple(DailyPage.Diary, DailyLandingItem("日记", "留下今天的纸页"), Icons.Default.Edit),
        Triple(DailyPage.Vault, DailyLandingItem("文件库", "媒体归总与收藏"), Icons.Default.AutoStories),
        Triple(DailyPage.Calendar, DailyLandingItem("日历", "公历日程与纪念日"), Icons.Default.CalendarMonth),
        Triple(DailyPage.Library, DailyLandingItem("书房", "翻书、划线与批注"), Icons.Default.AutoStories),

    )
    LazyColumn(
        state = scroll,
        modifier = Modifier.testTag("daily_home_list").semantics {
            testTagsAsResourceId=true
            contentDescription="小组件入口列表"
            stateDescription="page=home;phase=ready;first="+scroll.firstVisibleItemIndex+
                ";offset="+scroll.firstVisibleItemScrollOffset+
                ";last="+(scroll.layoutInfo.visibleItemsInfo.lastOrNull()?.index?:-1)+
                ";total="+scroll.layoutInfo.totalItemsCount
        },
        contentPadding = PaddingValues(horizontal = 28.dp, vertical = 30.dp),
        verticalArrangement = androidx.compose.foundation.layout.Arrangement.spacedBy(16.dp)
    ) {
        items(mapping, key = { it.first.name }) { (destination, item, icon) ->
            DailyHomeCard(item, icon) { onOpen(destination) }
        }
        item { DailyHomeCard(DailyLandingItem("唱片机", "歌曲、歌单与收藏"), Icons.Default.LibraryMusic) { onRecords() } }
        item { DailyHomeCard(DailyLandingItem("未来小组件", "以后再慢慢长出来"), Icons.Default.Add, onClick = onFutureWidgets) }
    }
}

@Composable
private fun DailyHomeCard(item: DailyLandingItem, icon: ImageVector, onClick: () -> Unit) {
    val shape = RoundedCornerShape(22.dp)
    SnowLetterSurface(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick),
        role = SnowLetterSurfaceRole.StatusCard,
        fallbackColor = MaterialTheme.colorScheme.surfaceVariant,
        fallbackShape = shape
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 22.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(Modifier.size(56.dp).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(15.dp)), contentAlignment = Alignment.Center) {
                Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(26.dp))
            }
            Spacer(Modifier.size(16.dp))
            Column {
                Text(item.title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                Text(item.subtitle, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

/** Active Daily destinations. Future widgets is a visual PWA-mother placeholder, not an active page. */
internal fun dailyLandingItems(): List<DailyLandingItem> = listOf(
    DailyLandingItem("碳硅圈", "动态与评论"),
    DailyLandingItem("日记", "留下今天的纸页"),
    DailyLandingItem("文件库", "媒体归总与收藏"),
    DailyLandingItem("日历", "公历日程与纪念日"),
    DailyLandingItem("书房", "翻书、划线与批注"),
    DailyLandingItem("唱片机", "歌曲、歌单与收藏")
)
