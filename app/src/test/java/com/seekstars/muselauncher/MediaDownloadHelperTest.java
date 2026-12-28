package com.seekstars.muselauncher;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.net.Proxy;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

public class MediaDownloadHelperTest {

    @Test
    public void imageDownload_routesToPicturesMuse() {
        MediaDownloadHelper.Destination d = MediaDownloadHelper.resolveDestination(
                "blob:https://muse.ai/12345",
                "attachment; filename=\"poster.png\"",
                "image/png",
                "Muse_test");
        assertEquals(MediaDownloadHelper.Category.IMAGE, d.category);
        assertEquals("Pictures/Muse", d.relativePath);
        assertEquals("image/png", d.mimeType);
        assertEquals("poster.png", d.fileName);
    }

    @Test
    public void plainFilenameAndAbsolutePath_resolveBasename() {
        // Gecko downloads.onCreated / a[download] 传裸文件名或绝对路径
        MediaDownloadHelper.Destination d1 = MediaDownloadHelper.resolveDestination(
                "blob:https://muse.ai/abc", "报告.pdf", "application/pdf", "Muse_test");
        assertEquals("报告.pdf", d1.fileName);
        MediaDownloadHelper.Destination d2 = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl", "/storage/emulated/0/Download/poster.png",
                "image/png", "Muse_test");
        assertEquals("poster.png", d2.fileName);
    }

    @Test
    public void videoDownload_routesToMoviesMuse() {
        MediaDownloadHelper.Destination d = MediaDownloadHelper.resolveDestination(
                "https://cdn.example.com/media/clip.mp4?token=abc",
                null,
                "application/octet-stream",
                "Muse_test");
        assertEquals(MediaDownloadHelper.Category.VIDEO, d.category);
        assertEquals("Movies/Muse", d.relativePath);
        assertEquals("video/mp4", d.mimeType);
        assertEquals("clip.mp4", d.fileName);
    }

    @Test
    public void documentAndSvg_routeToDownloadMuse() {
        MediaDownloadHelper.Destination pdf = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/export",
                "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf",
                "application/pdf",
                "Muse_test");
        assertEquals(MediaDownloadHelper.Category.DOWNLOAD, pdf.category);
        assertEquals("Download/Muse", pdf.relativePath);
        assertEquals("报告.pdf", pdf.fileName);

        MediaDownloadHelper.Destination svg = MediaDownloadHelper.resolveDestination(
                "blob:https://muse.ai/svg1",
                "attachment; filename=\"chart.svg\"",
                "image/svg+xml",
                "Muse_test");
        assertEquals(MediaDownloadHelper.Category.DOWNLOAD, svg.category);
        assertEquals("Download/Muse", svg.relativePath);
        assertEquals("chart.svg", svg.fileName);
    }

    @Test
    public void blobWithoutFilename_usesTimestampStemAndMimeExtension() {
        MediaDownloadHelper.Destination d = MediaDownloadHelper.resolveDestination(
                "blob:https://muse.ai/abcdef-1234",
                null,
                "video/mp4; codecs=avc1",
                "Muse_20261122_190000");
        assertEquals(MediaDownloadHelper.Category.VIDEO, d.category);
        assertEquals("Movies/Muse", d.relativePath);
        assertEquals("Muse_20261122_190000.mp4", d.fileName);
    }

    @Test
    public void sanitizeFilename_stripsTraversalAndFixesBinExtension() {
        MediaDownloadHelper.Destination d = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl",
                "attachment; filename=\"../../evil/photo.bin\"",
                "image/jpeg",
                "Muse_test");
        assertEquals("photo.jpg", d.fileName);
        assertEquals(MediaDownloadHelper.Category.IMAGE, d.category);
    }

    @Test
    public void parseDataUrl_decodesBase64AndPlain() {
        byte[] raw = new byte[]{1, 2, 3, 4, 5};
        String b64 = Base64.getEncoder().encodeToString(raw);
        MediaDownloadHelper.DataUrlPayload p1 = MediaDownloadHelper.parseDataUrl("data:image/png;base64," + b64);
        assertNotNull(p1);
        assertEquals("image/png", p1.mimeType);
        assertArrayEquals(raw, p1.bytes);

        MediaDownloadHelper.DataUrlPayload p2 = MediaDownloadHelper.parseDataUrl("data:text/plain,hello%20world");
        assertNotNull(p2);
        assertEquals("text/plain", p2.mimeType);
        assertEquals("hello world", new String(p2.bytes, StandardCharsets.UTF_8));

        assertNull(MediaDownloadHelper.parseDataUrl("https://muse.ai/"));
    }

    @Test
    public void parseProxy_handlesHttpAndSocksWithAuth() {
        MediaDownloadHelper.ProxySpec http = MediaDownloadHelper.parseProxy("http://u1:p%401@1.2.3.4:3129");
        assertNotNull(http);
        assertEquals(Proxy.Type.HTTP, http.type);
        assertEquals("1.2.3.4", http.host);
        assertEquals(3129, http.port);
        assertEquals("u1", http.user);
        assertEquals("p@1", http.pass);

        MediaDownloadHelper.ProxySpec socks = MediaDownloadHelper.parseProxy("socks5://127.0.0.1:1080");
        assertNotNull(socks);
        assertEquals(Proxy.Type.SOCKS, socks.type);
        assertEquals("127.0.0.1", socks.host);
        assertEquals(1080, socks.port);
        assertNull(socks.user);

        MediaDownloadHelper.ProxySpec bare = MediaDownloadHelper.parseProxy("127.0.0.1:7890");
        assertNotNull(bare);
        assertEquals(Proxy.Type.HTTP, bare.type);
        assertEquals(7890, bare.port);

        assertNull(MediaDownloadHelper.parseProxy(""));
        assertNull(MediaDownloadHelper.parseProxy(null));
        assertTrue(MediaDownloadHelper.buildRevokeObjectUrlGuardScript().contains("revokeObjectURL"));
    }

    @Test
    public void formatTreeUriDisplay_andPrimaryRelativePath() {
        String dl = "content://com.android.externalstorage.documents/tree/primary%3ADownload%2FMyMuse";
        assertEquals("Download/MyMuse", MediaDownloadHelper.formatTreeUriDisplay(dl));
        assertEquals("Download/MyMuse", MediaDownloadHelper.extractPrimaryRelativePath(dl));

        String root = "content://com.android.externalstorage.documents/tree/primary%3A";
        assertEquals("内部存储根目录", MediaDownloadHelper.formatTreeUriDisplay(root));
        assertEquals("", MediaDownloadHelper.extractPrimaryRelativePath(root));

        String sd = "content://com.android.externalstorage.documents/tree/1234-ABCD%3AMuseFiles";
        assertEquals("外置存储/MuseFiles", MediaDownloadHelper.formatTreeUriDisplay(sd));
        assertNull(MediaDownloadHelper.extractPrimaryRelativePath(sd));

        assertEquals("", MediaDownloadHelper.formatTreeUriDisplay(""));
        assertEquals("", MediaDownloadHelper.formatTreeUriDisplay(null));
    }

    @Test
    public void formatBytes_andProgressPercent() {
        assertEquals("0 B", MediaDownloadHelper.formatBytes(-5));
        assertEquals("512 B", MediaDownloadHelper.formatBytes(512));
        assertEquals("240 KB", MediaDownloadHelper.formatBytes(240L * 1024L));
        assertEquals("12.5 MB", MediaDownloadHelper.formatBytes((long) (12.5 * 1024 * 1024)));
        assertEquals("1.50 GB", MediaDownloadHelper.formatBytes((long) (1.5 * 1024 * 1024 * 1024)));

        assertEquals(-1, MediaDownloadHelper.computeProgressPercent(100, 0));
        assertEquals(0, MediaDownloadHelper.computeProgressPercent(0, 1000));
        assertEquals(50, MediaDownloadHelper.computeProgressPercent(500, 1000));
        assertEquals(100, MediaDownloadHelper.computeProgressPercent(1200, 1000));

        String script = MediaDownloadHelper.buildWebFetchDownloadScript("tok1", "blob:https://muse.ai/1");
        assertTrue(script.contains("isCancelled"));
        assertTrue(script.contains("getReader"));
    }

    @Test
    public void filenameParsing_charsetStarPlusAndQuotedSemicolon() {
        // filename* 非 UTF-8 字符集 + lang 段
        MediaDownloadHelper.Destination d1 = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl",
                "attachment; filename*=ISO-8859-1'en'%E9tude.pdf",
                "application/pdf", "Muse_test");
        assertEquals("\u00e9tude.pdf", d1.fileName);
        // '+' 是字面量不是空格
        MediaDownloadHelper.Destination d2 = MediaDownloadHelper.resolveDestination(
                "https://cdn.example.com/a+b%20c.zip?sig=x",
                null, "application/zip", "Muse_test");
        assertEquals("a+b c.zip", d2.fileName);
        // 引号内分号与空格
        MediaDownloadHelper.Destination d3 = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl",
                "attachment; filename=\"my; report.pdf\"",
                "application/pdf", "Muse_test");
        assertEquals("my; report.pdf", d3.fileName);
    }

    @Test
    public void extensionCorrection_mimeMismatchAndZipFamily() {
        // 后缀与 MIME 不一致以 MIME 修正
        MediaDownloadHelper.Destination d1 = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl",
                "attachment; filename=\"photo.png\"",
                "application/pdf", "Muse_test");
        assertEquals("photo.pdf", d1.fileName);
        // docx 服务端报 zip 保留后缀
        MediaDownloadHelper.Destination d2 = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl",
                "attachment; filename=\"report.docx\"",
                "application/zip", "Muse_test");
        assertEquals("report.docx", d2.fileName);
        // apk MIME 兜底补后缀
        MediaDownloadHelper.Destination d3 = MediaDownloadHelper.resolveDestination(
                "https://muse.ai/dl", null,
                "application/vnd.android.package-archive", "Muse_test");
        assertEquals("Muse_test.apk", d3.fileName);
        assertEquals(MediaDownloadHelper.Category.DOWNLOAD, d3.category);
    }

    @Test
    public void magicDetection_andCorrectedName() {
        assertEquals("zip", MediaDownloadHelper.detectMagicType(
                new byte[]{0x50, 0x4B, 0x03, 0x04, 1, 2}, 6));
        assertEquals("png", MediaDownloadHelper.detectMagicType(
                new byte[]{(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A}, 6));
        assertEquals("pdf", MediaDownloadHelper.detectMagicType(
                "%PDF-1.7".getBytes(StandardCharsets.UTF_8), 8));
        assertEquals("html", MediaDownloadHelper.detectMagicType(
                "<!DOCTYPE html><html>".getBytes(StandardCharsets.UTF_8), 21));
        assertEquals("mp4", MediaDownloadHelper.detectMagicType(
                new byte[]{0, 0, 0, 24, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, 12));
        assertNull(MediaDownloadHelper.detectMagicType(new byte[]{1, 2, 3}, 3));
        // zip 魔数保留 zip 家族后缀，其他不一致修正
        assertEquals("app.apk", MediaDownloadHelper.correctedFileName("app.apk", "zip"));
        assertEquals("photo.png", MediaDownloadHelper.correctedFileName("photo.jpg", "png"));
        assertEquals("photo.jpeg", MediaDownloadHelper.correctedFileName("photo.jpeg", "jpg"));
        assertEquals("file.pdf", MediaDownloadHelper.correctedFileName("file", "pdf"));
        assertNull(MediaDownloadHelper.correctedFileName("file.pdf", null));
        assertTrue(MediaDownloadHelper.isErrorPageType("html"));
    }
}
