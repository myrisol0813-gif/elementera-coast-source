package com.elementeracoast.app.core.local
import org.junit.Assert.*
import org.junit.Test
class ArchiveV2RestoreDiagnosticTest {
    @Test fun fixedDependencyReasonIsVisibleButArbitraryMessageIsNot(){
        val origin=StackTraceElement("com.elementeracoast.app.core.local.LocalTransferRestore","plan","fixture.kt",162)
        fun message(reason:String)=localArchiveRestoreFailure(IllegalArgumentException(reason).apply{stackTrace=arrayOf(origin)},false)
        assertTrue(message("请先恢复日常关联的原窗口。").contains("请先恢复日常关联的原窗口"))
        assertFalse(message("请先恢复日常关联的原窗口。private content").contains("private content"))
    }

    @Test fun localPreviewShowsSafeCodeLocationNotImportedData(){
        val failure=IllegalArgumentException("private imported text").apply {
            stackTrace=arrayOf(StackTraceElement("com.elementeracoast.app.core.local.ArchiveV2CloudToLocal","convert","private-path.kt",42))
        }
        val message=localArchiveRestoreFailure(failure,false)
        assertTrue(message.contains("预检"))
        assertTrue(message.contains("ArchiveV2CloudToLocal.convert:42"))
        assertFalse(message.contains("private"))
    }
}
