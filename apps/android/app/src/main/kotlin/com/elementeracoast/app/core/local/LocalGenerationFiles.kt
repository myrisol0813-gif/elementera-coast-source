package com.elementeracoast.app.core.local

import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

internal object LocalGenerationFiles {
    /** Fixed-size streaming copy and independent read-back verification. */
    fun copyDigest(input:InputStream,output:OutputStream?=null):ByteArray {
        val digest=MessageDigest.getInstance("SHA-256")
        val buffer=ByteArray(64*1024)
        while(true){
            val n=input.read(buffer)
            if(n<0)break
            if(n==0)continue
            digest.update(buffer,0,n)
            output?.write(buffer,0,n)
        }
        return digest.digest()
    }
}
