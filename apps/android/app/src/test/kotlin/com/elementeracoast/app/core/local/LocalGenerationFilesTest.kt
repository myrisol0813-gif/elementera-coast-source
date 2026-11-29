package com.elementeracoast.app.core.local

import java.io.File
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import org.junit.Assert.*
import org.junit.Test

class LocalGenerationFilesTest {
    @Test fun cleanupPreservesAuthorityAndUnrelatedFiles() {
        val root=kotlin.io.path.createTempDirectory("generation-fixture").toFile()
        try {
            val key="a".repeat(64)
            val legacy=File(root,key).apply{writeText("old")}
            val backup=File(root,key+".bak").apply{writeText("old")}
            val pending=File(root,key+".new").apply{writeText("old")}
            val unrelated=File(root,"other").apply{writeText("keep")}
            val pointer=File(root,"active-generation").apply{writeText("fixture")}
            val old=File(root,"generation-00000000-0000-0000-0000-000000000001").apply{mkdir()}
            File(old,key).writeText("deleted data")
            val active=File(root,"generation-00000000-0000-0000-0000-000000000002").apply{mkdir()}
            val live=File(active,"b".repeat(64)).apply{writeText("live")}
            assertEquals(0,LocalGenerationFiles.cleanup(root,root))
            assertTrue(legacy.exists());assertTrue(old.exists())
            assertEquals(0,LocalGenerationFiles.cleanup(root,active))
            assertFalse(legacy.exists());assertFalse(backup.exists());assertFalse(pending.exists());assertFalse(old.exists())
            assertEquals("live",live.readText());assertEquals("keep",unrelated.readText());assertTrue(pointer.exists())
        } finally {root.deleteRecursively()}
    }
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
