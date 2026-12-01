package com.elementeracoast.app.core.local
import org.junit.Assert.*
import org.junit.Test
class ArchiveV2RestoreDiagnosticTest {
    @Test fun localExportFailureReportsLocationWithoutLeakingRawContent(){
        val failure=IllegalArgumentException("private original").apply {
            stackTrace=arrayOf(StackTraceElement("com.elementeracoast.app.core.local.ArchiveV2Local","exportStable","private-path.kt",92))
        }
        val result=localArchiveExportFailure(failure)
        assertTrue(result.contains("导出"))
        assertTrue(result.contains("ArchiveV2Local.exportStable:92"))
        assertFalse(result.contains("private"))
    }

    @Test fun specificFixedReasonsAreVisibleButArbitraryTextIsNot(){
        val known=listOf("目标用户画像已有不同正文、历史或设置；请取消勾选用户画像，原归档保留。","目标自我画像已有不同正文、历史或设置；请取消勾选自我画像，原归档保留。","聊天关联的归档模块未全部选择；请同时选择关联资料，或取消聊天。","聊天组织缺少所属主聊天窗口；请同时恢复聊天。","聊天组织关联的原窗口存在内容冲突，不覆盖。","请先恢复日常关联的原窗口。")
        for(reason in known){
            fun failure(message:String)=IllegalArgumentException(message).apply{
                stackTrace=arrayOf(StackTraceElement("com.elementeracoast.app.core.local.ArchiveV2Knowledge","apply","hidden.kt",139))
            }
            assertTrue(localArchiveRestoreFailure(failure(reason),false).contains(reason))
            assertFalse(localArchiveRestoreFailure(failure(reason+"private"),false).contains("private"))
        }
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
