package com.elementeracoast.app.core.local

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import org.junit.Assert.*
import org.junit.Test

class LocalGenerationFilesTest {
    @Test fun copyDigestStreamsAndVerifiesExactBytes() {
        val bytes=ByteArray(2*1024*1024+37){(it%251).toByte()}
        val input=object:ByteArrayInputStream(bytes){
            override fun read(b:ByteArray,off:Int,len:Int):Int {
                assertTrue(len<=64*1024)
                return super.read(b,off,len)
            }
        }
        val output=ByteArrayOutputStream()
        val digest=LocalGenerationFiles.copyDigest(input,output)
        assertArrayEquals(bytes,output.toByteArray())
        assertArrayEquals(MessageDigest.getInstance("SHA-256").digest(bytes),digest)
        assertArrayEquals(digest,LocalGenerationFiles.copyDigest(output.toByteArray().inputStream()))
    }
}
