package com.elementeracoast.app.core.model

import com.elementeracoast.app.core.remote.RemoteForegroundInput
import com.elementeracoast.app.core.remote.RemoteTurn

/** Process-memory estimate only. No text, event list, background timer or storage.
 * Revocation and consumption can occur on different dispatchers. */
internal class ForegroundInputActivity{
    private var last:Long?=null
    private var total=0L
    private var epoch=0L
    @Synchronized fun observe(at:Long){
        last?.let{if(at>=it&&at-it<=2000)total=(total+at-it).coerceAtMost(600000)}
        last=at
    }
    @Synchronized fun reset(){last=null;total=0;epoch++}
    @Synchronized fun take():Int?{val seconds=((total+500)/1000).toInt();reset();return seconds.takeIf{it>0}}
    @Synchronized fun takeGrant(): (()->Int?)?{
        val seconds=take()?:return null;val captured=epoch;var used=false
        return {synchronized(this){if(used||epoch!=captured)null else{used=true;seconds}}}
    }
}

/** Called only after a canonical user history save, immediately before ordinary
 * generation. A changed window/model, hidden source, or revoked one-shot grant
 * never supplies timing; the normal message remains unaffected. */
internal fun claimForegroundInput(grant:(()->Int?)?,source:RemoteTurn?,cid:String,model:String,scopeCurrent:Boolean):RemoteForegroundInput?{
    if(!scopeCurrent||source==null||!source.turnType.isNullOrEmpty()||cid.isBlank()||model.isBlank())return null
    val user=source.user.variants.getOrNull(source.user.active)?.takeIf{!it.hidden&&it.id.isNotBlank()}?:return null
    return grant?.invoke()?.takeIf{it in 1..600}?.let{RemoteForegroundInput(it,cid,source.id,user.id,model)}?.takeIf{it.matches(cid,source.id,user.id,model)}
}
