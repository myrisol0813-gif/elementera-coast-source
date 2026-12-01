package com.elementeracoast.app.core.local
import org.junit.Assert.*
import org.junit.Test
class ArchiveV2RestoreDiagnosticTest {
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
