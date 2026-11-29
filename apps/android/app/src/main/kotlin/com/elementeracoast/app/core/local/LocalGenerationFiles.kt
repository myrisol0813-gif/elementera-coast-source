package com.elementeracoast.app.core.local

import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

/** Only the confirmed active pointer grants authority. Never use this for recovery
 * or fall back to an older generation; unrelated directories are not touched. */
internal object LocalGenerationFiles {
    private val generationName=Regex("generation-[0-9a-f-]{36}")
    private val keyName=Regex("[0-9a-f]{64}")
    fun cleanup(root:File,active:File):Int {
        val base=root.canonicalFile
        val authority=active.canonicalFile
        if(authority==base)return 0 // legacy root has no published replacement
        require(authority.parentFile==base&&generationName.matches(authority.name)&&authority.isDirectory)
        val entries=root.listFiles()?:return 1
        var failed=0
        for(entry in entries){
            if(entry.canonicalFile==authority)continue
            val key=entry.name.removeSuffix(".bak").removeSuffix(".new")
            if(entry.canonicalFile.parentFile!=base)continue
            val eligible=if(entry.isDirectory)generationName.matches(entry.name) else keyName.matches(key)
            if(eligible&&!runCatching{if(entry.isDirectory)entry.deleteRecursively() else entry.delete()}.getOrDefault(false)&&entry.exists())failed++
        }
        return failed
    }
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
