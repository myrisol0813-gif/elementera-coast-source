package com.elementeracoast.app.core.network

internal enum class CoastRequestBudget(val idleSeconds: Long, val totalSeconds: Long) {
    Ordinary(60, 120),
    LongOperation(300, 600),
    Streaming(300, 0);

    companion object {
        fun forPath(path: String, streaming: Boolean = false): CoastRequestBudget {
            if (streaming) return Streaming
            if (path.startsWith("/api/archive/") || path.startsWith("/api/transfer/") ||
                path.startsWith("/api/export/") || path == "/api/chat/image-generate" ||
                path == "/api/chat/native-tool" || path == "/api/chat/native-context" ||
                path == "/api/models" || path == "/api/memory/soil/organize" ||
                path == "/api/memory/soil/plan" || path.endsWith("-comment") ||
                path.startsWith("/api/chat/attachments")) return LongOperation
            return Ordinary
        }
    }
}
