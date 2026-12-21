package com.elementeracoast.app.core.model

/**
 * Human-facing model label only. The canonical model id is never changed by this formatter.
 */
fun modelDisplayName(modelId: String): String {
    val canonical = modelId.trim()
    if (canonical.isBlank()) return ""
    if (canonical.startsWith("chatgpt-plan:")) {
        return "ChatGPT · " + canonical.removePrefix("chatgpt-plan:")
    }
    val leaf = canonical.substringAfterLast('/').ifBlank { canonical }
    return leaf.replaceFirst(Regex("^gpt-", RegexOption.IGNORE_CASE), "")
}

/** Preserve the provider namespace in the LCD and its expanded picker label. */
internal fun orbitModelLabel(modelId: String, localMode: Boolean, providerName: String? = null): String {
    val id = modelId.trim()
    if (id.isEmpty()) return if (localMode) "本机模式 · 未选模型" else "未选模型"
    if (id.startsWith("chatgpt-plan:")) return modelDisplayName(id)
    if (id.startsWith("local:") && '/' in id) {
        val provider = providerName?.takeIf { it.isNotBlank() } ?: id.removePrefix("local:").substringBefore('/')
        return id.substringAfter('/') + " · " + provider
    }
    return id
}
