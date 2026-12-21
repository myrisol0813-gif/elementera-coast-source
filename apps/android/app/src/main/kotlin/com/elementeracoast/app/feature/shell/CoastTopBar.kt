package com.elementeracoast.app.feature.shell

import com.elementeracoast.app.ui.theme.*
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.platform.LocalContext
import com.elementeracoast.app.core.local.LocalProviderStore
import com.elementeracoast.app.feature.wolf.localProviderId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import com.elementeracoast.app.R
import com.elementeracoast.app.core.model.CoastShellState
import com.elementeracoast.app.core.model.RoomType
import com.elementeracoast.app.core.model.orbitModelLabel
import com.elementeracoast.app.core.model.modelDisplayName
import com.elementeracoast.app.ui.icons.CoastChatIcons
import com.elementeracoast.app.ui.theme.CoastChatTokens
import com.elementeracoast.app.ui.theme.CoastThemePreset
import com.elementeracoast.app.ui.theme.LocalCoastAppearance
import com.elementeracoast.app.ui.theme.coastPaperHeader

@Composable
internal fun CoastTopBar(
    state: CoastShellState,
    onOpenDrawer: () -> Unit,
    onBack: () -> Unit,
    onOpenModels: () -> Unit,
    onRefresh: () -> Unit,
    onNewConversation: () -> Unit,
    onMore: () -> Unit,
    headerTitle: String = "ChatGPT"
) {
    Column(modifier = Modifier.background(MaterialTheme.colorScheme.background)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (orbitActive) Modifier.background(orbitCase) else Modifier.coastPaperHeader())
                .height(CoastChatTokens.TopBarHeight)
                .padding(horizontal = CoastChatTokens.TopBarHorizontalPadding),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (state.activeFeature != null) {
                OrbitIconButton(onClick = onBack, topBias = 2.dp) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                }
                Spacer(Modifier.width(6.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        state.activeFeature.title,
                        color = if (orbitActive) orbitCaseInk else androidx.compose.material3.LocalContentColor.current,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        state.activeFeature.subtitle,
                        color = if (orbitActive) orbitCaseInk else MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            } else {
                OrbitIconButton(onClick = onOpenDrawer, topBias = 2.dp) {
                    Icon(
                        CoastChatIcons.Menu,
                        contentDescription = "打开侧边栏",
                        modifier = Modifier.size(CoastChatTokens.TopBarMenuGlyph)
                    )
                }
                if (orbitActive) {
                    val context = LocalContext.current.applicationContext
                    val id = state.currentModel
                    val owner by produceState<String?>(null, id, state.showModelPicker) {
                        value = null
                        if (state.localMode && id.startsWith("local:")) {
                            value = withContext(Dispatchers.IO) {
                                runCatching { LocalProviderStore(context).load().find { it.id == localProviderId(id) }?.name }.getOrNull()
                            }
                        }
                    }
                    val label = orbitModelLabel(id, state.localMode, owner)
                    Box(
                        Modifier.weight(1f).height(CoastChatTokens.TopBarHeight)
                            .clickable(role = Role.Button, onClickLabel = "选择模型", onClick = onOpenModels)
                            .semantics { stateDescription = state.activeRoomType.drawerLabel },
                        contentAlignment = Alignment.Center
                    ) {
                        Box(
                            Modifier.fillMaxWidth().height(orbitKeyHeight).offset(y = (-2).dp)
                                .orbitPanel(inset = true, display = true, radius = 4.dp)
                                .padding(horizontal = 5.dp),
                            contentAlignment = Alignment.CenterStart
                        ) {
                            Text(label, fontFamily = OrbitDisplayFont, fontSize = 16.sp,
                                letterSpacing = 0.65.sp, color = orbitInk, maxLines = 1,
                                softWrap = false, overflow = TextOverflow.Ellipsis)
                        }
                    }
                } else {
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .clickable(onClick = onOpenModels)
                            .padding(
                                horizontal = CoastChatTokens.TopBarModelHorizontalPadding,
                                vertical = CoastChatTokens.TopBarModelVerticalPadding
                            )
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                headerTitle,
                                style = MaterialTheme.typography.titleMedium.copy(
                                    fontSize = CoastChatTokens.TopBarTitleSize
                                ),
                                fontWeight = FontWeight.Medium
                            )
                            Spacer(Modifier.width(CoastChatTokens.TopBarModelGap))
                            Text(
                                if (state.localMode && state.currentModel.isBlank()) "本机模式 · 未选模型" else modelDisplayName(state.currentModel),
                                modifier = Modifier.widthIn(max = CoastChatTokens.TopBarModelMaxWidth),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontSize = CoastChatTokens.TopBarModelSize
                                ),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        if (state.activeRoomType != RoomType.Main) {
                            Text(
                                text = state.activeRoomType.drawerLabel,
                                color = MaterialTheme.colorScheme.primary.copy(alpha = .82f),
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontSize = CoastChatTokens.TopBarRoomSize
                                ),
                                maxLines = 1
                            )
                        }
                    }
                }
                OrbitIconButton(onClick = onRefresh, topBias = 2.dp) {
                    Icon(
                        Icons.Default.Refresh,
                        contentDescription = "刷新前端状态",
                        modifier = Modifier.size(CoastChatTokens.TopBarActionGlyph)
                    )
                }
                OrbitIconButton(onClick = onNewConversation, topBias = 2.dp) {
                    Icon(
                        painter = painterResource(R.drawable.ic_coast_new_chat),
                        contentDescription = "新建当前类型窗口",
                        modifier = Modifier.size(CoastChatTokens.TopBarActionGlyph)
                    )
                }
                FeatureGuideButton(FeatureGuides.room(state.activeRoomType, state.localMode), firstLocalHint = true)
                OrbitIconButton(onClick = onMore, topBias = 2.dp) {
                    Icon(
                        Icons.Default.MoreHoriz,
                        contentDescription = "更多",
                        modifier = Modifier.size(CoastChatTokens.TopBarActionGlyph)
                    )
                }
            }
        }
        if (LocalCoastAppearance.current.preset != CoastThemePreset.CreamPaper) {
            HorizontalDivider(
                thickness = CoastChatTokens.TopBarDividerThickness,
                color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = CoastChatTokens.TopBarDividerAlpha)
            )
        }
    }
}

private val OrbitDisplayFont = FontFamily.Monospace
