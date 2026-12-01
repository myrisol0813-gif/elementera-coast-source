package com.elementeracoast.app.core.local

// Only compiled, fixed messages are eligible for display; never forward arbitrary
// exception text, record IDs, imported content or file paths.
private val safeRestoreReasons = setOf(
    "目标用户画像已有不同正文、历史或设置；请取消勾选用户画像，原归档保留。",
    "目标自我画像已有不同正文、历史或设置；请取消勾选自我画像，原归档保留。",
    "聊天关联的归档模块未全部选择；请同时选择关联资料，或取消聊天。",
    "聊天组织缺少所属主聊天窗口；请同时恢复聊天。",
    "聊天组织关联的原窗口存在内容冲突，不覆盖。",
    "请先恢复日常关联的原窗口。",
    "日常关联窗口存在内容冲突。",
    "日常关联原轮次不存在。",
    "请先恢复日历关联的原窗口。",
    "日历关联窗口存在内容冲突，未恢复。",
    "日历关联的原轮次不存在，未恢复。",
    "目标聊天组织存在不同内容，不覆盖。",
    "目标窗口归属冲突，不覆盖。",
    "已删除迁入来源与目标现有窗口冲突。",
    "本机恢复事务最多64 MiB。",
    "附件原件与消息引用不一致。",
    "聊天引用的附件原件未选择或缺失。",
    "云端附件校验状态不兼容。",
    "本机有窗口正在连续回复，请结束本组后再恢复归档。",
    "思维壤关联原窗口缺失或存在冲突。",
    "记忆关联原窗口缺失或存在内容冲突。",
    "工具历史关联原窗口缺失或存在冲突。"
)
internal fun localArchiveRestoreFailure(error:Exception,confirm:Boolean):String = localArchiveFailure(error,if(confirm)"恢复" else "预检")
internal fun localArchiveExportFailure(error:Exception):String = localArchiveFailure(error,"导出")
private fun localArchiveFailure(error:Exception,operation:String):String {
    val origin=error.stackTrace.firstOrNull {
        it.className.startsWith("com.elementeracoast.app.core.local.") &&
            it.lineNumber>0 &&
            it.className.substringAfterLast('.').matches(Regex("[A-Za-z0-9_$]+")) &&
            it.methodName.matches(Regex("[A-Za-z0-9_$-]+"))
    }
    val location=origin?.let { it.className.substringAfterLast('.').substringBefore('$')+"."+it.methodName.substringBefore('$')+":"+it.lineNumber }?:"unknown"
    val reason=if(origin!=null && error is IllegalArgumentException && error.message in safeRestoreReasons) error.message!! else when(error){
        is java.io.IOException -> "文件读取或存储异常"
        is IllegalArgumentException -> "资料兼容性或完整性校验未通过"
        else -> "恢复操作异常"
    }
    return "本机归档"+operation+"未完成："+reason.trimEnd('。')+"。诊断位置 "+location+"。请保留原始归档。"
}
