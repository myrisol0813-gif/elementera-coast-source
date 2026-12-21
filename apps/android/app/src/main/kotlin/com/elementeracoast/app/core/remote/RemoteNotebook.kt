package com.elementeracoast.app.core.remote

import kotlinx.serialization.Serializable
import kotlinx.serialization.SerialName

@Serializable
data class RemoteNotebookSettings(
    val mode:String="off",val inject:Boolean=false,@SerialName("fixed_n") val fixedN:Int=3,
    @SerialName("random_enabled") val randomEnabled:Boolean=true,val guide:String="",
    val revision:Int=1,@SerialName("write_epoch") val writeEpoch:Int=1
)
@Serializable
data class RemoteNotebookPaper(
    val id:String,val seq:Int,val volume:Int,val body:String,val status:String,val version:Int,
    @SerialName("created_at") val createdAt:Long,@SerialName("resolved_at") val resolvedAt:Long?=null,
    val model:String,@SerialName("conversation_id") val conversationId:String,
    @SerialName("window_title") val windowTitle:String,val surface:String,
    @SerialName("turn_id") val turnId:String,@SerialName("user_variant_id") val userVariantId:String
)
@Serializable
data class RemoteDeskNotebook(
    val label:String="全局摘录",val status:String="已组包",val delivered:Boolean=false,
    val settings:RemoteNotebookSettings=RemoteNotebookSettings(),val items:List<RemoteNotebookPaper> = emptyList(),
    @SerialName("estimated_tokens") val estimatedTokens:Int=0,@SerialName("budget_tokens") val budgetTokens:Int=0,
    @SerialName("omitted_budget") val omittedBudget:Int=0,val reason:String="no_selection",val writes:List<RemoteNotebookPaper> = emptyList()
)

@Serializable
data class RemoteNotebookPage(val ok:Boolean=false,val settings:RemoteNotebookSettings,val items:List<RemoteNotebookPaper> = emptyList(),@SerialName("next_cursor") val nextCursor:Int?=null)
@Serializable
data class RemoteNotebookPatch(val ok:Boolean=false,val settings:RemoteNotebookSettings)
@Serializable
data class RemoteNotebookResolution(val ok:Boolean=false,val paper:RemoteNotebookPaper,val changed:Boolean=false)
