package com.seekstars.muselauncher;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** 诊断日志脱敏：邮箱、token/cookie 等键值、URL query 不得进入导出文件。 */
public class DiagLogTest {

    @Test
    public void sanitizeRedactsSecretsAndEmail() {
        String out = DiagLog.sanitize(
                "user alice@example.com token=abc123 cookie: session=xyz Bearer tok.en-1");
        assertFalse(out.contains("alice@example.com"));
        assertFalse(out.contains("abc123"));
        assertFalse(out.contains("session=xyz"));
        assertFalse(out.contains("tok.en-1"));
        assertTrue(out.contains("<email>"));
    }

    @Test
    public void noiseConsoleFiltersPermissionsPolicy() {
        assertTrue(DiagLog.isNoiseConsole(
                "Permissions-Policy header: Unrecognized feature: 'speaker'."));
        assertTrue(DiagLog.isNoiseConsole("permissions policy violation: camera is not allowed"));
        assertFalse(DiagLog.isNoiseConsole("WebSocket connection failed"));
        assertFalse(DiagLog.isNoiseConsole(null));
    }

    @Test
    public void interestingRequestMatchesCloudControlHosts() {
        assertTrue(DiagLog.isInterestingRequest("hatch.metaaivm.com", "/ws"));
        assertTrue(DiagLog.isInterestingRequest("x.googleusercontent.com", "/a"));
        assertTrue(DiagLog.isInterestingRequest("cvm-frame.example.com", "/"));
        assertTrue(DiagLog.isInterestingRequest("muse.ai", "/cvm/frame"));
        assertFalse(DiagLog.isInterestingRequest("muse.ai", "/chat"));
        assertFalse(DiagLog.isInterestingRequest(null, null));
    }

    @Test
    public void sanitizeStripsUrlQuery() {
        String out = DiagLog.sanitize("GET https://muse.ai/space/abc?code=secret123#frag failed");
        assertTrue(out.contains("https://muse.ai/space/abc"));
        assertFalse(out.contains("secret123"));
        assertFalse(out.contains("frag"));
    }
}
