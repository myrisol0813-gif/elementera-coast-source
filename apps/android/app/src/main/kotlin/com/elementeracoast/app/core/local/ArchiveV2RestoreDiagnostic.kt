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
    val location=origin?.let { it.className.substringAfterLast('.').substringBefore('
    }
    return "本机归档"+(if(confirm)"恢复" else "预检")+"未完成："+reason+"。诊断位置 "+location+"。请保留原始归档。"
}
)+"."+it.methodName.substringBefore('
    }
    return "本机归档"+(if(confirm)"恢复" else "预检")+"未完成："+reason+"。诊断位置 "+location+"。请保留原始归档。"
}
)+":"+it.lineNumber }?:"unknown"
    // Only exact, developer-authored messages from their own guard locations.
    // Never echo a parser message, arbitrary input, a record id or its content.
    val known=when(origin?.className?.substringAfterLast('.')?.substringBefore('
        is java.io.IOException -> "文件读取或存储异常"
        is IllegalArgumentException -> "资料兼容性或完整性校验未通过"
        else -> "恢复操作异常"
    }
    return "本机归档"+(if(confirm)"恢复" else "预检")+"未完成："+reason+"。诊断位置 "+location+"。请保留原始归档。"
}
)){
        "ArchiveV2Knowledge" -> setOf("目标画像已有正文或历史，不覆盖。","目标画像已有正文、历史或非初始设置，不覆盖。","记忆关联原窗口缺失或存在内容冲突。","思维壤关联原窗口缺失或存在冲突。","思维壤关联原聊天历史缺失。","思维壤快照找不到原助手消息。","工具历史关联原窗口缺失或存在冲突。")
        "ArchiveV2CloudToLocal" -> setOf("窗口有关联原件、思维壤或其他资料，本机暂不能完整恢复。","此记录关联目标本机暂不能恢复的资料。","云端记录字段不兼容，未恢复。")
        "ArchiveV2ChatLayout" -> setOf("请先恢复所属主聊天窗口，且窗口不得存在冲突。","目标聊天组织存在不同内容，不覆盖。","目标窗口归属冲突，不覆盖。","已删除迁入来源与目标现有窗口冲突。")
        "LocalTransferRestore" -> setOf("请先恢复日常关联的原窗口。","日常关联窗口存在内容冲突。","日常关联原轮次不存在。","请先恢复日历关联的原窗口。","日历关联窗口存在内容冲突，未恢复。","日历关联的原轮次不存在，未恢复。","迁入来源已经删除，不恢复。")
        "LocalAttachmentStore" -> setOf("聊天引用的附件原件未选择或缺失。","附件原件与消息引用不一致。")
        "ArchiveV2Attachments" -> setOf("云端附件校验状态不兼容。","附件所属原窗口不存在。","附件原窗口存在冲突。","附件所属原轮次不存在。","附件 ID 与目标原件冲突，不覆盖。")
        else -> emptySet()
    }
    val reason=error.message?.takeIf{it in known}?.removeSuffix("。")?:when(error){
        is java.io.IOException -> "文件读取或存储异常"
        is IllegalArgumentException -> "资料兼容性或完整性校验未通过"
        else -> "恢复操作异常"
    }
    return "本机归档"+(if(confirm)"恢复" else "预检")+"未完成："+reason+"。诊断位置 "+location+"。请保留原始归档。"
}
