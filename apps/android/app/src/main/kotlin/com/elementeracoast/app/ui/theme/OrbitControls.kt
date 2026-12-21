package com.elementeracoast.app.ui.theme

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.drawscope.Stroke
import kotlin.math.cos
import kotlin.math.sin
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Box
import androidx.compose.ui.Alignment
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.dp

internal val orbitKeyHeight = 36.dp
internal val orbitInk = Color(0xFF203441)
internal val orbitStatusBar = Color(0xFFB7D8CF)
internal val orbitSignal = Color(0xFFED925E)
internal const val ORBIT_GEAR_PERIOD_MS = 8500
internal val orbitGearSize = 36.dp
internal val orbitAvatarFaceSize = 28.dp
internal val orbitCream = Color(0xFFFFF5DE)
internal val orbitCaseColor = Color(0xFF29444F)
internal val orbitCase: SolidColor @Composable get() = SolidColor(LocalCoastAppearance.current.orbitPalette.housing)
internal val orbitKeyFace: Color @Composable get() = LocalCoastAppearance.current.orbitPalette.key
internal val orbitDisplayFace: Color @Composable get() = LocalCoastAppearance.current.orbitPalette.display
internal val orbitSignalFace: Color @Composable get() = LocalCoastAppearance.current.orbitPalette.signal
internal val orbitCaseInk: Color @Composable get() = LocalCoastAppearance.current.orbitPalette.caseInk
internal val orbitActive: Boolean @Composable get() = LocalCoastAppearance.current.preset == CoastThemePreset.Orbit

/** Solid enamel faces, a flat side wall, and one small highlight. No gradient or blur.
 * The side is clipped out under the face so translucent custom colors keep their alpha.
 * All paint stays inside the original measured rectangle.
 */
internal fun Modifier.orbitSolidPlate(
    fill: Color,
    radius: Dp = 9.dp,
    depth: Dp = 3.dp,
    inset: Boolean = false,
    display: Boolean = false,
    rivets: Boolean = false,
    signal: Boolean = false
): Modifier = drawWithCache {
    val h = size.height
    val w = size.width
    val sideHeight = depth.toPx().coerceIn(0f, h / 5f)
    val faceHeight = (h - sideHeight).coerceAtLeast(0f)
    val r = radius.toPx().coerceAtMost(minOf(w, faceHeight) / 2f)
    val face = Path().apply {
        addRoundRect(RoundRect(0f, 0f, w, faceHeight, CornerRadius(r)))
    }
    val side = lerp(fill.copy(alpha = 1f), orbitInk, if (display) .28f else .26f).copy(alpha = fill.alpha)
    val edge = lerp(fill.copy(alpha = 1f), orbitInk, if (display) .38f else .34f).copy(alpha = fill.alpha)
    val highlight = Color.White.copy(alpha = .64f * fill.alpha)
    val rim = .75.dp.toPx()
    val insetLine = 3.dp.toPx()
    val rivetRadius = 1.8.dp.toPx()
    onDrawBehind {
        if (w <= 0f || faceHeight <= 0f) return@onDrawBehind
        if (sideHeight > 0f) clipPath(face, clipOp = ClipOp.Difference) {
            drawRoundRect(side, size = size, cornerRadius = CornerRadius(r))
        }
        drawPath(face, fill)
        drawPath(face, edge, style = Stroke(rim))
        if (w > 2 * (r + insetLine) && faceHeight > insetLine * 2) {
            drawLine(
                if (inset) edge.copy(alpha = .32f * fill.alpha) else highlight,
                Offset(r + insetLine, insetLine),
                Offset(w - r - insetLine, insetLine),
                strokeWidth = rim
            )
        }
        if (rivets && w >= 38.dp.toPx() && faceHeight >= 24.dp.toPx()) {
            val pin = 7.dp.toPx()
            val pinColor = lerp(fill.copy(alpha = 1f), orbitInk, .48f).copy(alpha = fill.alpha)
            for (x in listOf(pin, w - pin)) {
                drawCircle(pinColor, rivetRadius, Offset(x, pin))
            }
        }
        if (signal && faceHeight >= 32.dp.toPx()) {
            val strip = 3.5.dp.toPx()
            val length = 14.dp.toPx().coerceAtMost(faceHeight - 14.dp.toPx())
            drawRoundRect(Color(0xFF71998E).copy(alpha = fill.alpha),
                topLeft = Offset(.5.dp.toPx(), 17.dp.toPx().coerceAtMost(faceHeight - length - 3.dp.toPx())),
                size = Size(strip, length), cornerRadius = CornerRadius(strip / 2))
        }
    }
}

@Composable
internal fun Modifier.orbitPanel(inset: Boolean = false, display: Boolean = false, radius: Dp = if (inset) 8.dp else 6.dp, keyColor: Color? = null): Modifier {
    val fill = when {
        keyColor != null -> keyColor
        display -> orbitDisplayFace
        inset -> if (LocalCoastAppearance.current.orbitPalette == OrbitPalette.Original) Color(0xFFFFFAEE) else LocalCoastAppearance.current.orbitPalette.card
        else -> orbitKeyFace
    }
    return orbitSolidPlate(fill, radius, depth = if (inset) 0.dp else 3.dp, inset = inset, display = display)
}

@Composable
internal fun orbitPressScale(pressed: Boolean, down: Float = .945f): State<Float> = animateFloatAsState(
    if (pressed) down else 1f, tween(if (pressed) 55 else 145, easing = CubicBezierEasing(.18f,.82f,.24f,1.22f)),
    label = "Orbit key"
)

@Composable
internal fun OrbitIconButton(onClick: () -> Unit, topBias: Dp = 0.dp, content: @Composable () -> Unit) {
    if (!orbitActive) { IconButton(onClick = onClick, content = content); return }
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val travel by orbitKeyTravel(pressed)
    CompositionLocalProvider(LocalContentColor provides orbitInk) {
        IconButton(onClick, Modifier.size(48.dp), interactionSource = source) {
            Box(Modifier.size(orbitKeyHeight).graphicsLayer { translationY = (travel.dp - topBias).toPx() }.orbitPanel(),
                contentAlignment = Alignment.Center) { content() }
        }
    }
}

/** Mechanical faces never change measured size or intercept the owning control's click. */
@Composable
internal fun orbitKeyTravel(pressed: Boolean): State<Float> = animateFloatAsState(
    if (pressed) 1.8f else 0f, tween(if (pressed) 55 else 145),
    label = "Orbit key travel"
)

internal fun orbitMessageFill(role: SnowLetterSurfaceRole, appearance: CoastAppearance): Color {
    val color = if (role == SnowLetterSurfaceRole.UserBubble) {
        appearance.orbitUserBubbleColor ?: appearance.orbitPalette.userBubble
    } else appearance.orbitAssistantBubbleColor ?: appearance.orbitPalette.card
    return color.copy(alpha = color.alpha * appearance.messageSurfaceAlpha.coerceIn(.55f, 1f))
}

/** Cached enamel face with tiny corner fasteners, all within the original bubble bounds. */
internal fun Modifier.orbitMessageFrame(fill: Color, assistant: Boolean = false): Modifier =
    orbitSolidPlate(fill, radius = 12.dp, depth = 4.dp, rivets = true, signal = assistant)

/** Only the current streaming avatar gets a clock; historical rings remain static.
 * Read the angle in the layer, not in composition, so streamed message text is not
 * recomposed every frame by the decorative rotation.
 */
@Composable
internal fun OrbitGearRing(active: Boolean, modifier: Modifier = Modifier) {
    val angle = remember { Animatable(0f) }
    LaunchedEffect(active) {
        if (active && (android.os.Build.VERSION.SDK_INT < 26 || android.animation.ValueAnimator.areAnimatorsEnabled())) {
            while (true) {
                val start = angle.value % 360f
                angle.snapTo(start)
                angle.animateTo(360f, tween(
                    ((360f - start) / 360f * ORBIT_GEAR_PERIOD_MS).toInt().coerceAtLeast(1),
                    easing = LinearEasing
                ))
                angle.snapTo(0f)
            }
        } else if (angle.value != 0f) {
            if (android.os.Build.VERSION.SDK_INT >= 26 && !android.animation.ValueAnimator.areAnimatorsEnabled()) {
                angle.snapTo(0f)
            } else {
                angle.animateTo(angle.value + 12f, tween(600, easing = FastOutSlowInEasing))
            }
        }
    }
    Box(modifier.graphicsLayer { rotationZ = angle.value }.drawWithCache {
        val radius = size.minDimension / 2f
        val center = Offset(size.width / 2f, size.height / 2f)
        val path = Path()
        // Eight broad, chamfered teeth rather than twelve fine serrations.
        val teeth = 8
        val pitch = 2.0 * Math.PI / teeth
        val shoulders = doubleArrayOf(-.49, -.34, -.24, .24, .34, .49)
        val profile = floatArrayOf(.80f, .80f, .98f, .98f, .80f, .80f)
        for (tooth in 0 until teeth) {
            for (step in shoulders.indices) {
                val radians = (tooth + shoulders[step]) * pitch
                val r = radius * profile[step]
                val x = center.x + cos(radians).toFloat() * r
                val y = center.y + sin(radians).toFloat() * r
                if (tooth == 0 && step == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
        }
        path.close()
        onDrawBehind {
            drawPath(path, Color(0xFFBFC9BB))
            drawPath(path, Color(0xFF667D78), style = Stroke(.65.dp.toPx()))
            drawCircle(Color(0xFFF5E6C5), radius * .79f, center)
            drawCircle(orbitInk, radius * .76f, center, style = Stroke(.8.dp.toPx()))
        }
    })
}
