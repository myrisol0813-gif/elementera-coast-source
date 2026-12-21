package com.elementeracoast.app.feature.chat

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.ThumbUp
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.elementeracoast.app.core.model.ChatMessage
import com.elementeracoast.app.core.model.ReplySegments
import com.elementeracoast.app.core.model.MessageAction
import com.elementeracoast.app.core.model.ThoughtSoilSnapshot
import com.elementeracoast.app.ui.theme.OrbitGearRing
import com.elementeracoast.app.ui.theme.orbitGearSize
import com.elementeracoast.app.ui.theme.orbitAvatarFaceSize
import com.elementeracoast.app.ui.theme.orbitActive
import com.elementeracoast.app.ui.theme.orbitPanel
import com.elementeracoast.app.ui.theme.orbitSignalFace
import com.elementeracoast.app.ui.theme.CoastChatTokens
import com.elementeracoast.app.ui.theme.coastReadingMessageStyle
import com.elementeracoast.app.ui.theme.SnowLetterSurface
import com.elementeracoast.app.ui.theme.SnowLetterSurfaceRole
import com.elementeracoast.app.ui.theme.snowLetterInnerPadding

@Composable
internal fun AssistantMessage(
    conversationId: String,
    message: ChatMessage,
    timeLabel: String,
    metadataMessageId: String?,
    metadataSource: ModelMetadataRemoteDataSource,
    attachmentPreviewSource: AttachmentPreviewRemoteDataSource,
    isStreamingTail: Boolean,
    avatarBitmap: ImageBitmap?,
    thoughtSoil: ThoughtSoilSnapshot?,
    onAvatarClick: () -> Unit,
    onOpenThoughtSoil: () -> Unit,
    onCopy: () -> Unit,
    voiceClips: List<VoiceClip>,
    onVoice: () -> Unit,
    onPlayVoice: (String) -> Unit,
    onAction: (MessageAction) -> Unit,
    onFootprint: () -> Unit,
) {
    val metadataTraceState = metadataMessageId?.takeIf(String::isNotBlank)?.let {
        rememberModelMetadataTraceState(
            conversationId = conversationId,
            messageId = it,
            source = metadataSource
        )
    }

    Column(modifier = Modifier.fillMaxWidth()) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            AssistantAvatar(avatarBitmap, isStreamingTail, onAvatarClick)
            if (timeLabel.isNotBlank()) {
                Spacer(Modifier.width(8.dp))
                Text(
                    text = timeLabel,
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = .52f),
                    style = MaterialTheme.typography.labelSmall
                )
            }
            if (thoughtSoil != null) {
                Spacer(Modifier.width(12.dp))
                ThoughtSoilHeaderPill(soil = thoughtSoil, onClick = onOpenThoughtSoil)
            }
            if (message.generationSource == "dream_tide") {
                Spacer(Modifier.width(6.dp))
                SnowLetterSurface(
                    role = SnowLetterSurfaceRole.StatusCard,
                    fallbackColor = MaterialTheme.colorScheme.primary.copy(alpha = .10f),
                    fallbackShape = RoundedCornerShape(999.dp)
                ) {
                    Text(
                        text = "自主唤醒",
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                        color = MaterialTheme.colorScheme.primary,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1
                    )
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Column(modifier = Modifier.fillMaxWidth()) {
            val segments = remember(message.text,isStreamingTail) { ReplySegments.split(message.text,isStreamingTail) }
            if (message.text.isNotBlank() || isStreamingTail || !message.errorDetail.isNullOrBlank()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp),modifier=Modifier.fillMaxWidth()) {
                    segments.forEachIndexed { index, segment ->
                        val last=index==segments.lastIndex
                        SnowLetterSurface(
                            modifier = Modifier.fillMaxWidth(),
                            role = SnowLetterSurfaceRole.AssistantBubble,
                            fallbackColor = MaterialTheme.colorScheme.surface.copy(alpha = .34f),
                            fallbackShape = RoundedCornerShape(18.dp)
                        ) {
                            Column(modifier = Modifier.padding(snowLetterInnerPadding(SnowLetterSurfaceRole.AssistantBubble))) {
                                Text(
                                    text = remember(segment,isStreamingTail,last) { renderChatMarkdown(when {
                                        segment.isEmpty() && isStreamingTail && last -> "•••"
                                        isStreamingTail && last -> segment + " ▍"
                                        else -> segment
                                    }) },
                                    color = MaterialTheme.colorScheme.onSurface,
                                    style = coastReadingMessageStyle(CoastChatTokens.ChatBodyLineHeight)
                                )
                                if(last)message.errorDetail?.takeIf(String::isNotBlank)?.let { detail ->
                                    Spacer(Modifier.height(5.dp))
                                    Text(detail, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }
                    }
                }
            }
            if(message.attachments.isNotEmpty()){
                Spacer(Modifier.height(if (message.text.isNotBlank() || isStreamingTail || !message.errorDetail.isNullOrBlank()) 6.dp else 0.dp))
                MessageAttachmentList(conversationId=conversationId,attachments=message.attachments,previewSource=attachmentPreviewSource,stickerSize=message.stickerDisplaySize)
            }
            Spacer(Modifier.height(CoastChatTokens.MessageActionTopGap))
            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val compactTraceLabel = maxWidth < 410.dp
                MessageActionRow(modifier = Modifier.fillMaxWidth()) {
                    MessageActionButton(Icons.Default.ContentCopy, "复制", enabled = message.text.isNotBlank(), onClick = onCopy)
                    MessageActionButton(Icons.Default.Mic, "生成语音", enabled = !isStreamingTail && message.text.isNotBlank() && !message.remoteVariantId.isNullOrBlank(), onClick = onVoice)
                    MessageActionButton(Icons.Default.ThumbUp, "点赞", active = message.liked, onClick = { onAction(MessageAction.ToggleLike(message.id)) })
                    if (message.replyGroupTail) MessageActionButton(Icons.Default.Refresh, "重新生成", enabled = !isStreamingTail, onClick = { onAction(MessageAction.Regenerate(message.id)) })
                    MessageActionButton(Icons.Default.FavoriteBorder, "收藏", active = message.favorite, onClick = { onAction(MessageAction.ToggleFavorite(message.id)) })
                    if (message.replyGroupTail) MessageActionButton(Icons.Default.DeleteOutline, "删除", enabled = !isStreamingTail, onClick = { onAction(MessageAction.Delete(message.id)) })
                    if (metadataTraceState != null) {
                        Spacer(Modifier.weight(1f))
                        ModelMetadataTraceChip(state = metadataTraceState, compact = compactTraceLabel)
                    }
                }
            }
            if (metadataTraceState?.expanded == true) {
                Spacer(Modifier.height(CoastChatTokens.MetadataRowGap))
                ModelMetadataTracePanel(state = metadataTraceState, modifier = Modifier.fillMaxWidth())
            }
            voiceClips.forEach { clip ->
                androidx.compose.material3.TextButton(onClick = { onPlayVoice(clip.id) }) {
                    Text("▶ 语音留存", style = MaterialTheme.typography.labelSmall)
                }
            }
            if (message.replyGroupTail && message.variantCount > 1) {
                Spacer(Modifier.height(4.dp))
                Row(modifier = Modifier.align(Alignment.End)) {
                    VariantControl(
                        index = message.variantIndex,
                        count = message.variantCount,
                        onPrevious = { onAction(MessageAction.SelectVariant(message.id, message.variantIndex - 1)) },
                        onNext = { onAction(MessageAction.SelectVariant(message.id, message.variantIndex + 1)) }
                    )
                }
            }
            GenerationFootprint(message, onFootprint, Modifier.align(Alignment.End))
        }
    }
}

@Composable
private fun ThoughtSoilHeaderPill(soil: ThoughtSoilSnapshot, onClick: () -> Unit) {
    val label = "整理纸条 · ${soil.afterthoughts.size} 条余思"
    val pillContent: @Composable () -> Unit = {
        Text(
            text = label,
            modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
            color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = .88f),
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
    if (orbitActive) {
        androidx.compose.foundation.layout.Box(
            Modifier.orbitPanel(inset = true, display = true).clickable(onClick = onClick)
        ) { pillContent() }
    } else {
        SnowLetterSurface(
            modifier = Modifier.clickable(onClick = onClick),
            role = SnowLetterSurfaceRole.StatusCard,
            fallbackColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = .42f),
            fallbackShape = RoundedCornerShape(999.dp)
        ) { pillContent() }
    }
}

@Composable
private fun AssistantAvatar(bitmap: ImageBitmap?, streaming: Boolean, onClick: () -> Unit) {
    if (orbitActive) {
        androidx.compose.foundation.layout.Box(
            modifier = Modifier.size(orbitGearSize).clickable(onClick = onClick),
            contentAlignment = Alignment.Center
        ) {
            OrbitGearRing(streaming, Modifier.size(orbitGearSize))
            AssistantAvatarFace(bitmap, Modifier.size(orbitAvatarFaceSize)
                .clip(CircleShape).background(MaterialTheme.colorScheme.surfaceVariant))
            if (streaming) androidx.compose.foundation.layout.Box(
                Modifier.align(Alignment.BottomEnd).size(5.dp).background(orbitSignalFace, CircleShape)
            )
        }
        return
    }
    val modifier = Modifier.size(CoastChatTokens.AssistantAvatarSize).clip(CircleShape)
        .border(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = .65f), CircleShape)
        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = .82f)).clickable(onClick = onClick)
    AssistantAvatarFace(bitmap, modifier)
}

@Composable
private fun AssistantAvatarFace(bitmap: ImageBitmap?, modifier: Modifier) {
    if (bitmap != null) {
        Image(bitmap = bitmap, contentDescription = "更换助手头像", contentScale = ContentScale.Crop, modifier = modifier)
    } else {
        androidx.compose.foundation.layout.Box(modifier = modifier, contentAlignment = Alignment.Center) {
            Text("M", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
        }
    }
}