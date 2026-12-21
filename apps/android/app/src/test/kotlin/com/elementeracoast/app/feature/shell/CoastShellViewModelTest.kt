package com.elementeracoast.app.feature.shell

import com.elementeracoast.app.core.auth.AuthRepository
import com.elementeracoast.app.core.auth.AuthSession
import com.elementeracoast.app.core.auth.SessionRestoreResult
import com.elementeracoast.app.core.local.MemoryLocalPersistence
import com.elementeracoast.app.core.model.ChatSearchHit
import com.elementeracoast.app.core.remote.RemoteTurn
import com.elementeracoast.app.core.remote.RemoteUserBranch
import com.elementeracoast.app.core.remote.RemoteAssistantBranches
import com.elementeracoast.app.core.remote.RemoteVariant
import com.elementeracoast.app.core.model.ConversationContextSettings
import com.elementeracoast.app.core.model.CrossWindowLimits
import com.elementeracoast.app.core.model.CrossWindowMode
import com.elementeracoast.app.core.model.CrossWindowRequest
import com.elementeracoast.app.core.model.CrossWindowMessage
import com.elementeracoast.app.core.model.CrossWindowTurn
import com.elementeracoast.app.core.model.CrossWindowSource
import com.elementeracoast.app.core.model.CrossWindowSourceSnapshot
import com.elementeracoast.app.core.model.MessageAction
import com.elementeracoast.app.core.model.MessageRole
import com.elementeracoast.app.core.model.RoomType
import com.elementeracoast.app.core.model.ThoughtSoilSnapshot
import com.elementeracoast.app.core.model.TurnDeskReceipt
import com.elementeracoast.app.core.network.CoastApiErrorKind
import com.elementeracoast.app.core.network.CoastApiException
import com.elementeracoast.app.core.remote.RemoteAttachment
import com.elementeracoast.app.core.remote.RemoteHistory
import com.elementeracoast.app.core.remote.RemoteRealityContext
import com.elementeracoast.app.core.remote.RemoteModelCatalogItem
import com.elementeracoast.app.core.remote.RemoteModelCatalogResponse
import com.elementeracoast.app.core.remote.RemoteModelGroups
import com.elementeracoast.app.core.remote.RemoteProfile
import com.elementeracoast.app.feature.chat.ChatProgress
import com.elementeracoast.app.feature.chat.ChatRepository
import com.elementeracoast.app.feature.chat.RealityContextSource
import com.elementeracoast.app.feature.chat.ChatSyncMapper
import com.elementeracoast.app.feature.daily.DailyDiary
import com.elementeracoast.app.feature.daily.DailyMoment
import com.elementeracoast.app.feature.daily.DailyProfile
import com.elementeracoast.app.feature.daily.DailyProfileImageField
import com.elementeracoast.app.feature.daily.DailyRepository
import com.elementeracoast.app.feature.daily.DailySnapshot
import com.elementeracoast.app.feature.dogtalk.CrossWindowRepository
import com.elementeracoast.app.feature.dogtalk.CrossWindowUiState
import com.elementeracoast.app.feature.dogtalk.DogtalkRepository
import com.elementeracoast.app.feature.dogtalk.DogtalkScope
import com.elementeracoast.app.feature.dogtalk.DogtalkUiState
import com.elementeracoast.app.feature.memory.CustomInstructions
import com.elementeracoast.app.feature.memory.MemoryEntry
import com.elementeracoast.app.feature.memory.MemoryRepository
import com.elementeracoast.app.feature.memory.MemorySnapshot
import com.elementeracoast.app.feature.memory.ThoughtSoilRepository
import com.elementeracoast.app.feature.memory.WorldbookEntry
import com.elementeracoast.app.feature.wolf.GlobalArchiveRepository
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CoastShellViewModelTest {

    @Test
    fun pendingHistoryRequiresSuccessfulExportBeforeExplicitReturn()=kotlinx.coroutines.runBlocking {
        val fixture=Fixture()
        val a=fixture.conversations.seed(RoomType.Main,"Recovery origin")
        val b=fixture.conversations.seed(RoomType.Main,"Other")
        val original=RemoteHistory(conversationId=a.id)
        val pending=ChatSyncMapper.appendUser(original,"unsaved recovery fixture").history
        val entry=com.elementeracoast.app.core.local.PendingHistoryJournal.Entry("ticket-one",a.id,pending)
        fixture.chat.histories[a.id]=original
        fixture.chat.recoveryRows[a.id]=listOf(entry)
        val vm=fixture.vm()
        vm.selectConversation(a.id)
        assertTrue(vm.state.value.historyRecovery!=null)
        assertFalse(vm.state.value.historyRecoveryExported)
        vm.sendMessage("must not replay")
        assertEquals(0,fixture.chat.persistCalls)
        vm.resumeSavedHistory(a.id)
        assertEquals(listOf(entry),fixture.chat.recoveryRows[a.id])
        vm.selectConversation(b.id)
        assertEquals(null,vm.state.value.historyRecovery)
        vm.selectConversation(a.id)
        vm.exportPendingHistory(a.id){throw java.io.IOException("fixture download failure")}
        assertFalse(vm.state.value.historyRecoveryExported)
        var exported=""
        vm.exportPendingHistory(a.id){exported=it}
        assertTrue(exported.contains("unsaved recovery fixture"))
        assertTrue(vm.state.value.historyRecoveryExported)
        val later=entry.copy(ticket="ticket-two")
        fixture.chat.recoveryRows[a.id]=listOf(entry,later)
        vm.resumeSavedHistory(a.id)
        assertEquals(listOf(entry,later),fixture.chat.recoveryRows[a.id])
        vm.exportPendingHistory(a.id){}
        vm.resumeSavedHistory(a.id)
        assertTrue(fixture.chat.recoveryRows[a.id].orEmpty().isEmpty())
        assertEquals(null,vm.state.value.historyRecovery)
        assertEquals(0,fixture.chat.persistCalls)
        assertEquals(0,fixture.chat.streamCalls)
    }


    @Test
    fun streamingReplyAndSoilFinishInOriginalWindowAfterNavigation() {
        val fixture = Fixture()
        val a = fixture.conversations.seed(RoomType.Main, "Origin")
        val b = fixture.conversations.seed(RoomType.Main, "Other")
        val vm = fixture.vm()
        vm.selectConversation(a.id)
        val gate = CompletableDeferred<Unit>()
        fixture.chat.streamGate = gate
        vm.sendMessage("original question")
        assertTrue(vm.state.value.isStreaming)
        assertEquals("真实流", vm.state.value.messages.last().text)
        vm.selectConversation(b.id)
        assertEquals(b.id, vm.state.value.activeConversationId)
        assertFalse(vm.state.value.isStreaming)
        assertTrue(vm.state.value.backgroundGeneration)
        vm.updateComposerDraft("other draft")
        vm.stopGeneration()
        vm.selectConversation(a.id)
        assertTrue(vm.state.value.isStreaming)
        assertEquals("真实流", vm.state.value.messages.last().text)
        vm.openFeature(com.elementeracoast.app.core.model.FeatureDestination.ActionLog)
        assertTrue(vm.state.value.backgroundGeneration)
        vm.backToChat()
        assertTrue(vm.state.value.isStreaming)
        vm.selectConversation(b.id)
        gate.complete(Unit)
        assertEquals(b.id, vm.state.value.activeConversationId)
        assertEquals("other draft", vm.state.value.composerDraft)
        assertFalse(vm.state.value.backgroundGeneration)
        assertFalse(vm.state.value.isFinalizing)
        assertEquals(1, fixture.chat.streamCalls)
        assertEquals(a.id, fixture.thoughtSoil.lastOrganizedConversationId)
        assertEquals("真实流回复", ChatSyncMapper.toUi(fixture.chat.histories.getValue(a.id)).last().text)
        assertTrue(fixture.chat.histories[b.id]?.turns.orEmpty().isEmpty())
        vm.selectConversation(a.id)
        assertEquals("真实流回复", vm.state.value.messages.last().text)
    }

    @Test
    fun foregroundLeaseSpansReplyAndSoilAndReleasesAfterCompletion() {
        val fixture = Fixture()
        val a = fixture.conversations.seed(RoomType.Main, "Origin")
        val b = fixture.conversations.seed(RoomType.Main, "Other")
        var opened = 0
        var closed = 0
        var organizedAtClose: String? = null
        val vm = fixture.vm { _, _ ->
            opened++
            AutoCloseable { closed++; organizedAtClose = fixture.thoughtSoil.lastOrganizedConversationId }
        }
        vm.selectConversation(a.id)
        val gate = CompletableDeferred<Unit>()
        fixture.chat.streamGate = gate
        vm.sendMessage("original question")
        assertEquals(1, opened)
        assertEquals(0, closed)
        vm.selectConversation(b.id)
        assertEquals(0, closed)
        gate.complete(Unit)
        assertEquals(1, closed)
        assertEquals(a.id, organizedAtClose)
        assertEquals(1, fixture.chat.streamCalls)
        assertFalse(vm.state.value.backgroundGeneration)
    }

    @Test
    fun composerDraftsSurviveWindowChangesAndRecreationAndClearAfterAcceptedSend() {
        val fixture = Fixture()
        val a = fixture.conversations.seed(RoomType.Main, "Draft A")
        val b = fixture.conversations.seed(RoomType.Main, "Draft B")
        val vm = fixture.vm()
        vm.selectConversation(a.id)
        vm.updateComposerDraft("unfinished A ")
        vm.selectConversation(b.id)
        assertEquals("", vm.state.value.composerDraft)
        vm.updateComposerDraft("unfinished B")
        vm.selectConversation(a.id)
        assertEquals("unfinished A ", vm.state.value.composerDraft)
        val restored = fixture.vm()
        assertEquals("unfinished A ", restored.state.value.composerDraft)
        restored.sendMessage(restored.state.value.composerDraft)
        assertEquals("", restored.state.value.composerDraft)
        restored.selectConversation(b.id)
        assertEquals("unfinished B", restored.state.value.composerDraft)
        restored.updateComposerDraft("")
        restored.selectConversation(a.id)
        restored.selectConversation(b.id)
        assertEquals("", restored.state.value.composerDraft)
    }

    @Test
    fun firstSendMovesLandingDraftToCreatedWindowAndClearsIt() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "Main")
        val vm = fixture.vm()
        vm.openRoomType(RoomType.Radio)
        vm.updateComposerDraft("radio draft")
        vm.openRoomType(RoomType.Main)
        vm.openRoomType(RoomType.Radio)
        assertEquals("radio draft", vm.state.value.composerDraft)
        vm.sendMessage(vm.state.value.composerDraft)
        assertTrue(vm.state.value.activeConversationId.isNotBlank())
        assertEquals("", vm.state.value.composerDraft)
        vm.openRoomType(RoomType.Radio)
        assertEquals("", vm.state.value.composerDraft)
    }

    @Test
    fun historicalSearchPreviewDoesNotChangeWritableCachedBranchOrNextReply() {
        val fixture = Fixture()
        val conversation = fixture.conversations.seed(RoomType.Main, "有两个版本的窗口")
        val original = RemoteHistory(conversationId = conversation.id, turns = listOf(RemoteTurn(
            id = "turn-branch",
            user = RemoteUserBranch(active = 1, variants = listOf(
                RemoteVariant(id = "user-past", content = "旧版本的问题"),
                RemoteVariant(id = "user-now", content = "当前版本的问题")
            )),
            assistant = RemoteAssistantBranches(
                activeByUserVariant = mapOf("1" to 0),
                variantsByUserVariant = mapOf(
                    "0" to listOf(RemoteVariant(id = "assistant-past", content = "旧版回答")),
                    "1" to listOf(RemoteVariant(id = "assistant-now", content = "当前回答"))
                )
            )
        )))
        fixture.chat.histories[conversation.id] = original
        val vm = fixture.vm()
        vm.openSearchHit(ChatSearchHit(
            "message", conversation.id, conversation.title, "turn-branch",
            "assistant-past", MessageRole.Assistant, "旧版回答"
        ))
        assertEquals("旧版回答", vm.state.value.messages.last().text)
        assertEquals(1, fixture.chat.histories[conversation.id]?.turns?.first()?.user?.active)
        assertEquals("当前回答", ChatSyncMapper.toUi(fixture.chat.histories[conversation.id]!!).last().text)
        vm.sendMessage("请接着当前聊天")
        assertEquals(1, fixture.chat.histories[conversation.id]?.turns?.first()?.user?.active)
    }

    @Test
    fun restoredSessionLoadsSharedConversationHistoryAndProfile() {
        val fixture = Fixture()
        val existing = fixture.conversations.seed(RoomType.Main, "PWA 已有窗口")
        val user = ChatSyncMapper.appendUser(RemoteHistory(conversationId = existing.id), "PWA 留下的问题")
        fixture.chat.histories[existing.id] = ChatSyncMapper.appendAssistant(
            user.history,
            user.turnId,
            "PWA 已有回复",
            "openai/gpt-5.6",
            "stop"
        )

        val vm = fixture.vm()
        val state = vm.state.value

        assertTrue(state.authenticated)
        assertFalse(state.authBusy)
        assertEquals(existing.id, state.activeConversationId)
        assertEquals("openai/gpt-5.6", state.currentModel)
        assertEquals(listOf("PWA 留下的问题", "PWA 已有回复"), state.messages.map { it.text })
        assertTrue(state.models.contains("openai/gpt-5.6"))
        assertEquals("chat://model_partner", state.modelPartnerAvatarDataUrl)
        assertEquals("daily://owner", state.ownerAvatarDataUrl)
        assertEquals("daily://cover", state.coverDataUrl)
    }

    @Test
    fun ModelPartnerAvatarWritesBackThroughChatProfileOwner() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        val vm = fixture.vm()

        vm.updateModelPartnerAvatar("data:image/webp;base64,MODEL_PARTNER")

        assertEquals("data:image/webp;base64,MODEL_PARTNER", fixture.profile.current.assistantAvatarDataUrl)
        assertEquals("data:image/webp;base64,MODEL_PARTNER", vm.state.value.modelPartnerAvatarDataUrl)
        assertEquals("daily://model_partner", fixture.daily.cachedProfile().modelPartnerAvatarDataUrl)
    }

    @Test
    fun radioLandingDoesNotPrecreateThreadAndFirstSendCreatesRemoteConversation() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        val vm = fixture.vm()
        vm.local.wolf.updateBasic { it.copy(recentTurns = 13, outputLength = "long", maxOutputTokens = 4096) }

        vm.openRoomType(RoomType.Radio)
        assertEquals("", vm.state.value.activeConversationId)
        assertFalse(vm.state.value.conversations.any { it.roomType == RoomType.Radio })

        vm.sendMessage("共通聊天室测试")

        val state = vm.state.value
        assertEquals(RoomType.Radio, state.activeRoomType)
        assertTrue(state.activeConversationId.isNotBlank())
        assertTrue(state.conversations.any { it.id == state.activeConversationId && it.roomType == RoomType.Radio })
        assertEquals(listOf(MessageRole.User, MessageRole.Assistant), state.messages.map { it.role })
        assertEquals("共通聊天室测试", state.messages.first().text)
        assertEquals("真实流回复", state.messages.last().text)
        assertEquals(1, fixture.chat.streamCalls)
        assertEquals(13, fixture.chat.lastRecentTurns)
        assertEquals("long", fixture.chat.lastOutputLength)
        assertEquals(4096, fixture.chat.lastMaxOutputTokens)
    }

    @Test
    fun crossWindowSelectionIsForwardedOnceAndThenResets() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        val vm = fixture.vm()
        val source = CrossWindowSource(
            conversationId = "other-window",
            title = "旧窗口",
            roomType = "main",
            source = "coast",
            sourceWindowId = null,
            updatedAt = null,
            messageCount = 2,
            turnCount = 1,
            readable = true,
            disabledReason = "",
            turns = listOf(
                CrossWindowTurn(
                    turnId = "turn-1",
                    turnNumber = 1,
                    messages = listOf(
                        CrossWindowMessage("old-user", "user", "屋主", null, 4, "旧信问题"),
                        CrossWindowMessage("old-assistant", "assistant", "模型伙伴", null, 4, "旧信回复")
                    )
                )
            )
        )
        vm.updateCrossWindow(
            CrossWindowUiState(
                mode = CrossWindowMode.Manual,
                sources = listOf(source),
                selectedMessages = setOf("other-window::old-assistant"),
                limits = CrossWindowLimits(4, 9999)
            )
        )

        vm.sendMessage("请带上另一窗")

        assertEquals(CrossWindowMode.Manual, fixture.chat.lastCrossWindow.mode)
        assertEquals(1, fixture.chat.lastCrossWindow.messages.size)
        assertEquals("other-window", fixture.chat.lastCrossWindow.messages.single().conversationId)
        assertEquals("old-assistant", fixture.chat.lastCrossWindow.messages.single().messageId)
        assertEquals(CrossWindowMode.Off, vm.crossWindow.value.mode)

        vm.sendMessage("下一轮不要偷读")
        assertEquals(CrossWindowMode.Off, fixture.chat.lastCrossWindow.mode)
    }

    @Test
    fun lighthouseFirstSendPersistsUserTurnWithoutModelGeneration() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        val vm = fixture.vm()

        vm.openRoomType(RoomType.Lighthouse)
        vm.sendMessage("MCP 对话区只收信")

        val state = vm.state.value
        assertEquals(RoomType.Lighthouse, state.activeRoomType)
        assertTrue(state.activeConversationId.isNotBlank())
        assertEquals(1, state.messages.size)
        assertEquals(MessageRole.User, state.messages.single().role)
        assertEquals("MCP 对话区只收信", state.messages.single().text)
        assertEquals(0, fixture.chat.streamCalls)
        assertEquals(1, fixture.chat.persistCalls)
    }

    @Test
    fun failedStreamMarksSameUserTurnAndRetryDoesNotDuplicateUserMessage() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        fixture.chat.failStream = true
        val vm = fixture.vm()

        vm.sendMessage("只发一次")
        var state = vm.state.value
        val failedUser = state.messages.single { it.role == MessageRole.User }
        assertTrue(failedUser.errorDetail!!.contains("network_unreachable"))
        assertEquals(1, state.messages.count { it.role == MessageRole.User })

        fixture.chat.failStream = false
        vm.handleMessageAction(MessageAction.Retry(failedUser.id))
        state = vm.state.value

        assertEquals(1, state.messages.count { it.role == MessageRole.User })
        assertEquals(1, state.messages.count { it.role == MessageRole.Assistant })
        assertEquals("只发一次", state.messages.first { it.role == MessageRole.User }.text)
        assertEquals("真实流回复", state.messages.first { it.role == MessageRole.Assistant }.text)
        assertEquals(2, fixture.chat.streamCalls)
    }

    @Test
    fun thoughtSoilSwitchUpdatesCanonicalRepositoryAndShellState() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        val vm = fixture.vm()

        vm.setThoughtSoilEnabled(false)

        assertEquals(1, fixture.thoughtSoil.setEnabledCalls)
        assertFalse(fixture.thoughtSoil.lastEnabled)
        assertFalse(vm.state.value.thoughtSoil!!.autoRefreshEnabled)
        assertTrue(vm.state.value.snackbarMessage!!.contains("不再整理"))
    }

    @Test
    fun shortReplyModePersistsEvenWhenRealityContextIsOff() {
        val fixture = Fixture()
        val conversation = fixture.conversations.seed(RoomType.Main, "主聊天")
        fixture.chat.histories[conversation.id] = RemoteHistory(conversationId = conversation.id)
        val vm = fixture.vm()

        vm.setContextSettings(
            ConversationContextSettings(
                realityEnabled = false,
                shortReplyMode = true
            )
        )

        assertFalse(vm.state.value.contextSettings.realityEnabled)
        assertTrue(vm.state.value.contextSettings.shortReplyMode)
        assertEquals(true, fixture.chat.histories[conversation.id]?.contextSettings?.shortReplyMode)
    }

    @Test
    fun completedReplyExposesDeskReceiptAndOrganizesThoughtSoil() {
        val fixture = Fixture()
        fixture.conversations.seed(RoomType.Main, "主聊天")
        val vm = fixture.vm()

        vm.sendMessage("把本轮上下文收好")

        assertEquals("本轮递给模型", vm.state.value.turnDeskReceipt?.summary)
        assertEquals(1, fixture.thoughtSoil.organizeCalls)
        assertEquals(listOf("新芽"), vm.state.value.thoughtSoil?.afterthoughts)
    }

    @Test
    fun firstNativeReplyTriggersCanonicalGeneratedTitle() {
        val fixture = Fixture()
        val conversation = fixture.conversations.seed(RoomType.Main, "新聊天")
        val vm = fixture.vm()

        vm.sendMessage("请根据这一轮自动命名")

        assertEquals(1, fixture.conversations.generateTitleCalls)
        assertEquals(
            "自动命名",
            vm.state.value.conversations.first { it.id == conversation.id }.title
        )
    }

    @Test
    fun backendConversationDeleteNeverCreatesLocalFallbackConversation() {
        val fixture = Fixture()
        val only = fixture.conversations.seed(RoomType.Main, "唯一窗口")
        val vm = fixture.vm()
        assertEquals(only.id, vm.state.value.activeConversationId)

        vm.deleteConversation(only.id)

        assertTrue(vm.state.value.conversations.isEmpty())
        assertEquals("", vm.state.value.activeConversationId)
        assertEquals(RoomType.Main, vm.state.value.activeRoomType)
    }

    @Test
    fun variantSelectionPersistsCanonicalActiveBranch() {
        val fixture = Fixture()
        val existing = fixture.conversations.seed(RoomType.Main, "分支窗口")
        val first = ChatSyncMapper.appendUser(RemoteHistory(conversationId = existing.id), "问题")
        var history = ChatSyncMapper.appendAssistant(first.history, first.turnId, "版本一", "model", "stop")
        history = ChatSyncMapper.appendAssistant(history, first.turnId, "版本二", "model", "stop")
        fixture.chat.histories[existing.id] = history
        val vm = fixture.vm()
        val assistant = vm.state.value.messages.first { it.role == MessageRole.Assistant }
        val beforePersist = fixture.chat.persistCalls

        vm.handleMessageAction(MessageAction.SelectVariant(assistant.id, 0))

        assertEquals("版本一", vm.state.value.messages.first { it.role == MessageRole.Assistant }.text)
        assertEquals(beforePersist + 1, fixture.chat.persistCalls)
        assertEquals(0, fixture.chat.histories[existing.id]?.turns?.single()?.assistant?.activeByUserVariant?.get("0"))
    }

    private class Fixture {
        val auth = FakeAuthRepository()
        val conversations = FakeConversationRepository()
        val profile = FakeProfileRepository()
        val chat = FakeChatRepository()
        val reality = object : RealityContextSource {
            override suspend fun capture(settings: ConversationContextSettings): RemoteRealityContext = RemoteRealityContext()
        }
        val thoughtSoil = FakeThoughtSoilRepository()
        val daily = FakeDailyRepository()
        val memory = FakeMemoryRepository()
        val dogtalk = FakeDogtalkRepository()
        val crossWindow = FakeCrossWindowRepository()
        val archive = FakeGlobalArchiveRepository()
        val persistence = MemoryLocalPersistence()

        fun vm(foregroundLease: ((()->Unit,()->Unit)->AutoCloseable?)? = null): CoastShellViewModel = CoastShellViewModel(
            persistence = persistence,
            backend = CoastBackendGraph(
                auth = auth,
                conversations = conversations,
                profile = profile,
                chat = chat,
                reality = reality,
                thoughtSoil = thoughtSoil,
                daily = daily,
                memory = memory,
                dogtalk = dogtalk,
                crossWindow = crossWindow,
                archive = archive
            ),
            workDispatcher = Dispatchers.Unconfined,
            foregroundLease = foregroundLease
        )
    }

    private class FakeAuthRepository : AuthRepository {
        private val session = AuthSession("__Host-coast_session=test", Long.MAX_VALUE / 1000)
        var loggedOut = false

        override suspend fun login(password: String): AuthSession = session
        override suspend fun restore(): SessionRestoreResult = SessionRestoreResult.Restored(session)
        override suspend fun logout() { loggedOut = true }
        override fun current(): AuthSession = session
        override fun clearConfirmedInvalidSession() = Unit
    }

    private class FakeConversationRepository : ConversationRepository {
        private var next = 1
        private val values = mutableListOf<com.elementeracoast.app.core.model.ConversationSummary>()
        var generateTitleCalls = 0

        fun seed(roomType: RoomType, title: String) = com.elementeracoast.app.core.model.ConversationSummary(
            "${roomType.wireValue}-${next++}", title, roomType
        ).also { values += it }

        override fun cached() = values.toList()
        override suspend fun refresh() = values.toList()
        override suspend fun create(roomType: RoomType, title: String) = seed(roomType, title)
        override suspend fun rename(id: String, title: String): com.elementeracoast.app.core.model.ConversationSummary {
            val index = values.indexOfFirst { it.id == id }
            val updated = values[index].copy(title = title)
            values[index] = updated
            return updated
        }
        override suspend fun generateTitle(
            id: String,
            user: String,
            assistant: String
        ): com.elementeracoast.app.core.model.ConversationSummary? {
            generateTitleCalls += 1
            val index = values.indexOfFirst { it.id == id }
            if (index < 0 || values[index].title != "新聊天") return null
            val updated = values[index].copy(title = "自动命名")
            values[index] = updated
            return updated
        }
        override suspend fun delete(id: String) { values.removeAll { it.id == id } }
    }

    private class FakeProfileRepository : ProfileRepository {
        var current = RemoteProfile(
            assistantAvatarDataUrl = "chat://model_partner",
            currentChatModel = "openai/gpt-5.6",
            modelBox = com.elementeracoast.app.core.remote.RemoteModelBox(chat = listOf("openai/gpt-5.6"))
        )
        private val catalog = RemoteModelCatalogResponse(
            ok = true,
            groups = RemoteModelGroups(
                openAiChat = listOf(RemoteModelCatalogItem("openai/gpt-5.6", "GPT-5.6"))
            )
        )

        override fun cachedProfile() = current
        override fun cachedModels() = catalog
        override suspend fun refreshProfile() = current
        override suspend fun refreshModels(force: Boolean) = catalog
        override suspend fun setCurrentChatModel(modelId: String): RemoteProfile {
            current = current.copy(currentChatModel = modelId)
            return current
        }
        override suspend fun setAssistantAvatar(dataUrl: String): RemoteProfile {
            current = current.copy(assistantAvatarDataUrl = dataUrl)
            return current
        }
    }

    private class FakeDailyRepository : DailyRepository {
        private val state = MutableStateFlow(
            DailySnapshot(
                profile = DailyProfile(
                    ownerAvatarDataUrl = "daily://owner",
                    modelPartnerAvatarDataUrl = "daily://model_partner",
                    momentCoverDataUrl = "daily://cover"
                )
            )
        )
        override val snapshot: StateFlow<DailySnapshot> = state
        override fun cachedProfile(): DailyProfile = state.value.profile
        override suspend fun refresh(): DailySnapshot = state.value
        override suspend fun refreshProfile(): DailyProfile = state.value.profile
        override suspend fun createMoment(date: String, text: String): DailyMoment = unsupported()
        override suspend fun patchMoment(id: String, date: String?, text: String?): DailyMoment = unsupported()
        override suspend fun deleteMoment(id: String) = unsupported<Unit>()
        override suspend fun setMomentLike(id: String, liked: Boolean): DailyMoment = unsupported()
        override suspend fun addMomentComment(id: String, text: String): DailyMoment = unsupported()
        override suspend fun deleteMomentComment(id: String, commentId: String): DailyMoment = unsupported()
        override suspend fun requestModelPartnerComment(id: String): DailyMoment = unsupported()
        override suspend fun createDiary(date: String, weather: String, mood: String, tags: List<String>, text: String): DailyDiary = unsupported()
        override suspend fun patchDiary(id: String, date: String, weather: String, mood: String, tags: List<String>, text: String): DailyDiary = unsupported()
        override suspend fun deleteDiary(id: String) = unsupported<Unit>()
        override suspend fun updateProfile(field: DailyProfileImageField, dataUrl: String): DailyProfile = unsupported()
        override suspend fun updateModelPartnerDisplayName(value: String): DailyProfile = unsupported()

        private fun <T> unsupported(): T = throw UnsupportedOperationException("Daily mutation is not used by shell tests")
    }

    private class FakeMemoryRepository : MemoryRepository {
        private val state = MutableStateFlow(MemorySnapshot())
        override val snapshot: StateFlow<MemorySnapshot> = state
        override fun cachedSnapshot(): MemorySnapshot = state.value
        override suspend fun refresh(conversationId: String) = Unit
        override suspend fun refreshEntries() = Unit
        override suspend fun refreshPockets(conversationId: String) = Unit
        override suspend fun refreshWorldbook() = Unit
        override suspend fun refreshInstructions() = Unit
        override suspend fun refreshUserPortrait() = Unit
        override suspend fun setUserPortraitWriteEnabled(enabled: Boolean) = Unit
        override suspend fun clearUserPortrait(expectedRevision: Int) = Unit
        override suspend fun confirmUserPortraitCandidate(id: String, editedBody: String?) = Unit
        override suspend fun discardUserPortraitCandidate(id: String) = Unit
        override suspend fun refreshGlobalExcerpt() = Unit
        override suspend fun setGlobalExcerptWriteEnabled(enabled: Boolean) = Unit
        override suspend fun clearGlobalExcerpt(expectedRevision: Int) = Unit
        override suspend fun restoreGlobalExcerpt(revision: Int, expectedRevision: Int) = unsupported<Unit>()
        override suspend fun confirmGlobalExcerptCandidate(id: String, editedBody: String?) = Unit
        override suspend fun discardGlobalExcerptCandidate(id: String) = Unit
        override suspend fun saveEntry(entry: MemoryEntry): MemoryEntry = unsupported()
        override suspend fun deleteEntry(id: String) = unsupported<Unit>()
        override suspend fun resolvePocket(id: String, action: String, tag: String?) = unsupported<Unit>()
        override suspend fun saveWorldbook(entry: WorldbookEntry): WorldbookEntry = unsupported()
        override suspend fun deleteWorldbook(id: String) = unsupported<Unit>()
        override suspend fun testWorldbook(input: String): List<WorldbookEntry> = unsupported()
        override suspend fun saveInstructions(content: String): CustomInstructions = unsupported()

        private fun <T> unsupported(): T = throw UnsupportedOperationException("Memory mutation is not used by shell tests")
    }

    private class FakeDogtalkRepository : DogtalkRepository {
        private val state = MutableStateFlow<Map<String, DogtalkUiState>>(emptyMap())
        override val snapshots: StateFlow<Map<String, DogtalkUiState>> = state

        override fun cached(scope: DogtalkScope, conversationId: String): DogtalkUiState =
            state.value[key(scope, conversationId)] ?: DogtalkUiState()

        override suspend fun refresh(scope: DogtalkScope, conversationId: String): DogtalkUiState =
            cached(scope, conversationId)

        override suspend fun save(scope: DogtalkScope, conversationId: String, value: DogtalkUiState): DogtalkUiState {
            state.value = state.value + (key(scope, conversationId) to value)
            return value
        }

        private fun key(scope: DogtalkScope, conversationId: String): String = "$scope:$conversationId"
    }

    private class FakeCrossWindowRepository : CrossWindowRepository {
        override suspend fun sources(currentConversationId: String) = CrossWindowSourceSnapshot(
            description = "跨窗口测试",
            limits = CrossWindowLimits(4, 9999),
            sources = emptyList()
        )
    }

    private class FakeGlobalArchiveRepository : GlobalArchiveRepository {
        override suspend fun snapshot(): JsonElement = Json.parseToJsonElement("{}")
    }

    private class FakeThoughtSoilRepository : ThoughtSoilRepository {
        var organizeCalls = 0
        var lastOrganizedConversationId: String? = null
        var setEnabledCalls = 0
        var lastEnabled = true

        override suspend fun load(conversationId: String): ThoughtSoilSnapshot = soil(conversationId, emptyList())

        override suspend fun setEnabled(conversationId: String, enabled: Boolean): ThoughtSoilSnapshot {
            setEnabledCalls += 1
            lastEnabled = enabled
            return soil(conversationId, emptyList()).copy(autoRefreshEnabled = enabled)
        }

        override suspend fun saveManual(
            conversationId: String, current: String, afterthoughts: List<String>
        ): ThoughtSoilSnapshot = soil(conversationId, afterthoughts).copy(
            currentText = current, manualLocked = true
        )

        override suspend fun resumeAutomatic(conversationId: String): ThoughtSoilSnapshot =
            soil(conversationId, emptyList())

        override suspend fun organizeAfterReply(conversationId: String, modelId: String): ThoughtSoilSnapshot {
            organizeCalls += 1
            lastOrganizedConversationId = conversationId
            return soil(
                conversationId,
                listOf("新芽")
            )
        }

        private fun soil(conversationId: String, afterthoughts: List<String>) = ThoughtSoilSnapshot(
            conversationId = conversationId,
            currentText = "当前窗口继续承接本轮。",
            afterthoughts = afterthoughts,
            memoryCandidates = emptyList(),
            seedCandidates = emptyList(),
            manualLocked = false,
            revision = 1,
            organizer = "GPT-5.6",
            updatedAt = ""
        )
    }

    private class FakeChatRepository : ChatRepository {
        val histories = linkedMapOf<String, RemoteHistory>()
        val recoveryRows=linkedMapOf<String,List<com.elementeracoast.app.core.local.PendingHistoryJournal.Entry>>()
        override fun pendingHistory(conversationId:String)=recoveryRows[conversationId].orEmpty()
        override fun clearPendingHistory(conversationId:String,tickets:Set<String>){
            recoveryRows[conversationId]=pendingHistory(conversationId).filterNot{it.ticket in tickets}
        }

        var streamCalls = 0
        var persistCalls = 0
        var failStream = false
        var streamGate: CompletableDeferred<Unit>? = null
        var lastRecentTurns = 0
        var lastContextBudget = 0
        var lastOutputLength = ""
        var lastMaxOutputTokens = 0
        var lastCrossWindow = CrossWindowRequest()

        override fun cachedHistory(conversationId: String) = histories[conversationId]

        override suspend fun loadHistory(conversationId: String): RemoteHistory =
            histories.getOrPut(conversationId) { RemoteHistory(conversationId = conversationId) }

        override suspend fun persistHistory(conversationId: String, history: RemoteHistory): RemoteHistory {
            persistCalls += 1
            val saved = history.copy(conversationId = conversationId)
            histories[conversationId] = saved
            return saved
        }

        override suspend fun uploadAttachment(
            conversationId: String,
            name: String,
            mime: String,
            bytes: ByteArray
        ): RemoteAttachment = RemoteAttachment(
            id = "att-${name.hashCode()}",
            type = if (mime.startsWith("image/")) "image" else "file",
            name = name,
            mime = mime,
            size = bytes.size.toLong(),
            storageKey = "chat-attachment:att-${name.hashCode()}",
            createdAt = "2026-09-15T12:00:00Z"
        )

        override suspend fun deleteAttachment(conversationId: String, attachmentId: String) = Unit

        override fun streamReply(
            conversationId: String,
            historyWithUser: RemoteHistory,
            turnId: String,
            modelId: String,
            recentTurns: Int,
            contextBudget: Int,
            outputLength: String,
            maxOutputTokens: Int,
            crossWindow: CrossWindowRequest,
            realityContext: RemoteRealityContext
        ): Flow<ChatProgress> = flow {
            streamCalls += 1
            lastRecentTurns = recentTurns
            lastContextBudget = contextBudget
            lastOutputLength = outputLength
            lastMaxOutputTokens = maxOutputTokens
            lastCrossWindow = crossWindow
            if (failStream) throw CoastApiException(
                CoastApiErrorKind.Network,
                "network_unreachable",
                "无法连接海岸后端。"
            )
            emit(ChatProgress.Delta("真实流"))
            streamGate?.await()
            emit(ChatProgress.Delta("回复"))
            val completed = ChatSyncMapper.appendAssistant(
                ChatSyncMapper.clearUserFailure(historyWithUser, turnId),
                turnId,
                "真实流回复",
                modelId,
                "stop"
            ).copy(conversationId = conversationId)
            histories[conversationId] = completed
            emit(
                ChatProgress.Completed(
                    completed,
                    modelId,
                    "stop",
                    TurnDeskReceipt("本轮递给模型", "上下文已在舒服区间", emptyList())
                )
            )
        }

        override fun failedHistory(
            historyWithUser: RemoteHistory,
            turnId: String,
            modelId: String,
            error: CoastApiException,
            partialContent: String
        ): RemoteHistory = ChatSyncMapper.markUserFailure(
            historyWithUser,
            turnId,
            "${error.type}: ${error.message}"
        )

        override fun cancelledHistory(
            historyWithUser: RemoteHistory,
            turnId: String,
            modelId: String,
            partialContent: String
        ): RemoteHistory = ChatSyncMapper.clearUserFailure(historyWithUser, turnId)

        override fun clearFailure(history: RemoteHistory, turnId: String) = ChatSyncMapper.clearUserFailure(history, turnId)
        override fun cacheHistory(conversationId: String, history: RemoteHistory) { histories[conversationId] = history }
    }
}
