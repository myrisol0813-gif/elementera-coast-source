package com.elementeracoast.app.core.local

import android.content.Context
import com.elementeracoast.app.core.remote.RemoteCacheStore
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest

/**
 * Workspace selection is device-only, separate from the server session.
 * Capture the selected transport before composing screens. Switching workspaces
 * creates a fresh Activity/ViewModel; old clients retain their original transport.
 */
object NativeWorkspace {
    private const val PREFS = "elementera_workspace_selection"
    private const val KEY = "local_mode"
    @Volatile private var current: LocalCoastTransport? = null
    @Volatile private var localStore: LocalPersistence? = null

    val isLocal: Boolean get() = current != null
    val transport: LocalCoastTransport? get() = current
    fun persistence(context: Context): LocalPersistence =
        localStore ?: SharedPreferencesLocalPersistence(context)

    internal fun memoryInventory(context:Context):String {
        val store = requireNotNull(localStore) { "本机工作区未打开。" }
        return store.readConsistent {
            val rows = LocalMemoryStore(it).snapshot().entries
            fun field(row:kotlinx.serialization.json.JsonObject,key:String) =
                (row[key] as? kotlinx.serialization.json.JsonPrimitive)?.content
            fun summary(type:String):String {
                val all=rows.filter { field(it,"entry_type")==type }
                val deleted=all.count { it["deleted_at"]!=kotlinx.serialization.json.JsonNull }
                val hidden=all.count { it["deleted_at"]==kotlinx.serialization.json.JsonNull && field(it,"status") !in setOf("active","dormant") }
                return "${all.size} 条（删除标记 $deleted 条，隐藏状态 $hidden 条）"
            }
            val markedPockets=LocalMemoryStore(it).snapshot().pockets.count{row->row["deleted_at"]!=kotlinx.serialization.json.JsonNull}
            val markedChats=RemoteCacheStore(it,strictReads=true).conversations().count{row->row.deletedAt!=null}
            "本机原始记忆 "+summary("memory")+" · 种子 "+summary("seed")+" · 窗口删除标记 $markedChats 条 · 待确认删除标记 $markedPockets 条"
        }
    }

    fun localSelected(context:Context):Boolean=context.applicationContext.getSharedPreferences(PREFS,Context.MODE_PRIVATE).getBoolean(KEY,false)

    @Volatile internal var records:com.elementeracoast.app.feature.records.RecordCommands?=null
        private set
    internal fun recordsFor(store:LocalPersistence)=records?.takeIf{localStore===store}
    @Synchronized fun initialize(context: Context) {
        if(records==null)records=com.elementeracoast.app.feature.records.RecordCommands(context.applicationContext)

        val local = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getBoolean(KEY, false)
        if (local) {
            if (current != null) return // configuration change: retain the same store and transport
            val store = FileLocalPersistence(File(context.noBackupFilesDir, "coast-local-v1"))

            store.semanticIndex = LocalSemanticIndex(File(context.noBackupFilesDir, "coast-embedding-index-v1"), { LocalMemoryStore(store).snapshot().entries }, { CoastEmbedding(context.applicationContext) }).also { it.requestRefresh() }
            localStore = store
            // Fresh process: no previous live coroutine can own these claims.
            RemoteCacheRecovery.recoverWakeClaims(store,context.applicationContext)
            current = LocalCoastTransport(store,LocalIndependentWeb(context.applicationContext),LocalVoiceProvider(context.applicationContext)) { LocalProviderStore(context).catalog() }.also{transport->transport.imageConfig={selected->LocalProviderStore(context.applicationContext).resolveImageProvider(selected)};transport.dreamCanArm={selected->com.elementeracoast.app.BuildConfig.LOCAL_DREAM_EXECUTION_ENABLED&&LocalProviderStore(context.applicationContext).resolve(selected)!=null};transport.dreamChanged={LocalDreamWorker.sync(context.applicationContext)};if(com.elementeracoast.app.BuildConfig.LOCAL_DREAM_PLAN_EXECUTION_ENABLED)transport.dreamPlan=com.elementeracoast.app.feature.chatgpt.NativeDreamPlanRoute(store,com.elementeracoast.app.feature.chatgpt.ChatGptPlanRepository(com.elementeracoast.app.feature.chatgpt.ChatGptSecureStore(context.applicationContext,true)))}
        } else {
            (localStore as? FileLocalPersistence)?.semanticIndex?.close()
            current = null
            localStore = null
        }
    }

    fun select(context: Context, local: Boolean): Boolean {
        val lease=LocalDreamRuntime.acquire()?:return false
        return try{context.applicationContext.getSharedPreferences(PREFS,Context.MODE_PRIVATE).edit().putBoolean(KEY,local).commit()}
        finally{lease.close()}
    }
}

/** One authoritative generation. Restore writes into a private staged directory, then switches a single atomic pointer. */
class FileLocalPersistence(private val root: File, private val allowTransactions: Boolean = true) : LocalPersistence {
    internal var semanticIndex:LocalSemanticIndex? = null
    private var memoryTouched = false
    private fun memoryChanged(key:String) {
        if(key!=LocalMemoryStore.KEY)return
        if(allowTransactions)semanticIndex?.requestRefresh() else memoryTouched=true
    }
    private companion object {
        val rootLocks = java.util.concurrent.ConcurrentHashMap<String, Any>()
    }
    private val rootLock = if(allowTransactions) rootLocks.computeIfAbsent(root.canonicalPath){Any()} else Any()
    private val generationName = Regex("generation-[0-9a-f-]{36}")
    private val keyName = Regex("[0-9a-f]{64}")
    private fun ensureRoot() { check(root.isDirectory || root.mkdirs()) { "无法创建本机存储目录" } }
    private fun pointer() = AtomicFile(File(root, "active-generation"))
    private fun activeRoot(): File {
        ensureRoot()
        val name = try { pointer().readFully().toString(Charsets.UTF_8) }
        catch (_: FileNotFoundException) { return root }
        check(generationName.matches(name)) { "本机资料目录索引损坏；未回退到旧资料。" }
        return File(root, name).also { check(it.isDirectory) { "本机资料目录缺失；未回退到旧资料。" } }
    }
    private fun file(key: String): AtomicFile {
        val name = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 255) }
        return AtomicFile(File(activeRoot(), name))
    }
    private fun writeAtomic(target: AtomicFile, bytes: ByteArray) {
        val stream = target.startWrite()
        try { stream.write(bytes); target.finishWrite(stream) }
        catch (error: Exception) { target.failWrite(stream); throw error }
        check(target.readFully().contentEquals(bytes)) { "本机写入校验失败。" }
    }
    override fun get(key: String, default: String): String = synchronized(rootLock) {
        try { file(key).readFully().toString(Charsets.UTF_8) }
        catch (_: FileNotFoundException) { default }
    }
    override fun put(key: String, value: String) = synchronized(rootLock) {
        writeAtomic(file(key), value.toByteArray(Charsets.UTF_8))
        memoryChanged(key)
    }
    override fun remove(key: String) = synchronized(rootLock) {
        val target=file(key)
        target.delete()
        check(!target.baseFile.exists()&&!File(target.baseFile.path+".bak").exists()&&!File(target.baseFile.path+".new").exists()) { "本机删除尚未确认。" }
        memoryChanged(key)
    }
    override fun getBinary(key:String):ByteArray?=synchronized(rootLock){try{file(key).readFully()}catch(_:FileNotFoundException){null}}
    override fun putBinary(key:String,value:ByteArray)=synchronized(rootLock){writeAtomic(file(key),value);memoryChanged(key)}
    override fun <T> readConsistent(block: (LocalPersistence) -> T): T = synchronized(rootLock){block(this)}

    override fun <T> atomic(block: (LocalPersistence) -> T): T = transaction(false,block)
    override fun <T> atomicDelete(block: (LocalPersistence) -> T): T = transaction(true,block)
    private fun <T> transaction(purgePrevious:Boolean,block: (LocalPersistence) -> T): T = synchronized(rootLock) {
        check(allowTransactions) { "不允许嵌套恢复事务。" }
        val old = activeRoot()
        val stage = File(root, "generation-" + java.util.UUID.randomUUID())
        check(stage.mkdir()) { "无法创建本机恢复暂存目录。" }
        try {
            val names = requireNotNull(old.listFiles()) { "无法读取本机存储目录。" }
                .map { it.name.removeSuffix(".bak").removeSuffix(".new") }
                .filter(keyName::matches).distinct()
            for (name in names) {
                val original = AtomicFile(File(old, name))
                val input = try { original.openRead() }
                catch (_: FileNotFoundException) { continue }
                val destination = AtomicFile(File(stage, name))
                val digest=input.use {
                    val output=destination.startWrite()
                    try {
                        val expected=LocalGenerationFiles.copyDigest(it,output)
                        destination.finishWrite(output)
                        expected
                    } catch(error:Exception){destination.failWrite(output);throw error}
                }
                check(destination.openRead().use { LocalGenerationFiles.copyDigest(it) }.contentEquals(digest)) { "本机暂存复制校验失败。" }
            }
            val stagedStore = FileLocalPersistence(stage, allowTransactions = false)
            val result = block(stagedStore)
            writeAtomic(pointer(), stage.name.toByteArray(Charsets.UTF_8))
            check(activeRoot() == stage) { "恢复索引未生效。" }
            // Explicit deletion must not leave the old canonical body in
            // an immediately previous generation or the original flat store.
            if(purgePrevious){
                val stale=requireNotNull(root.listFiles()).filter{it!=stage&&(it.isDirectory&&generationName.matches(it.name)||it.isFile&&keyName.matches(it.name.removeSuffix(".bak").removeSuffix(".new")))}
                stale.forEach{check(it.deleteRecursively()&&!it.exists()){"已切换到删除后的资料，但旧本机文件未能完全清除。"}}
            }else root.listFiles()?.filter { it.isDirectory && generationName.matches(it.name) && it != old && it != stage }
                ?.forEach { runCatching { it.deleteRecursively() } }
            if(stagedStore.memoryTouched)semanticIndex?.requestRefresh()
            result
        } catch (error: Exception) {
            // Never remove a stage if pointer publication may have succeeded.
            if (runCatching { activeRoot() != stage }.getOrDefault(false)) runCatching { stage.deleteRecursively() }
            throw error
        }
    }
}
