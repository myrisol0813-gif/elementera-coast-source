package com.elementeracoast.app.core.local

// Fixed code location only; never include record IDs, content, paths, or raw
// parser/exception messages from imported data in a user-shareable receipt.
internal fun localArchiveRestoreFailure(error:Exception,confirm:Boolean):String {
    val origin=error.stackTrace.firstOrNull {
        it.className.startsWith("com.elementeracoast.app.core.local.") &&
            it.lineNumber>0 &&
            it.className.substringAfterLast('.').matches(Regex("[A-Za-z0-9_$]+")) &&
            it.methodName.matches(Regex("[A-Za-z0-9_$-]+"))
    }
    val location=origin?.let { it.className.substringAfterLast('.').substringBefore('$')+"."+it.methodName.substringBefore('$')+":"+it.lineNumber }?:"unknown"
    val reason=when(error){
        is java.io.IOException -> "文件读取或存储异常"
        is IllegalArgumentException -> "资料兼容性或完整性校验未通过"
        else -> "恢复操作异常"
    }
    return "本机归档"+(if(confirm)"恢复" else "预检")+"未完成："+reason+"。诊断位置 "+location+"。请保留原始归档。"
}
