package com.seekstars.muselauncher;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AutoApproveHelperTest {

    @Test
    public void buildSyncScript_levelsAreSafeAndIdempotent() {
        String stop = AutoApproveHelper.buildSyncScript(AutoApproveHelper.LEVEL_OFF);
        String fg = AutoApproveHelper.buildSyncScript(AutoApproveHelper.LEVEL_FOREGROUND);
        String multi = AutoApproveHelper.buildSyncScript(AutoApproveHelper.LEVEL_MULTI_ACCOUNT);
        String bg = AutoApproveHelper.buildSyncScript(AutoApproveHelper.LEVEL_FULL_BACKGROUND);

        assertTrue(stop.contains("window.__museAutoApprove.stop()"));
        assertFalse(stop.contains("window.__museAutoApprove.start("));

        // GeckoEngine.eval 拦截契约：靠这两个标记把 start/stop 改下发
        // autoapprove-control 到 content script 隔离世界（autoapprove.js），
        // 标记改名必须同步 GeckoEngine，否则自动审批静默失效。
        assertTrue(fg.contains("__museAutoApprove.start("));
        assertFalse(fg.contains("__museAutoApprove.start(true)"));
        assertTrue(multi.contains("__museAutoApprove.start(true)"));
        assertTrue(bg.contains("__museAutoApprove.start(true)"));
        assertTrue(stop.contains("__museAutoApprove.stop"));

        assertTrue(fg.contains("window.__museAutoApprove.start(false);"));
        assertTrue(multi.contains("window.__museAutoApprove.start(true);"));
        assertTrue(bg.contains("window.__museAutoApprove.start(true);"));
        assertTrue(fg.contains("document.visibilityState === 'hidden'"));
        assertTrue(fg.contains("stateOf(surface)"));
        assertTrue(fg.contains("fallbackFirstSeen.get(surface)"));
        assertTrue(fg.contains("scanStyleCache"));
        assertTrue(fg.contains("onMutations"));
        assertTrue(fg.contains("RE_APPROVAL_ARIA"));
        assertTrue(fg.contains("RE_RECORD_ARIA"));
        // gecko3 隔离世界版：Java 生成脚本与 assets/diag-ext/autoapprove.js
        // 同源，版本 2.10（launcher/isolated 后缀区分执行世界）。
        assertEquals("2.10-launcher", AutoApproveHelper.SCRIPT_VERSION);
        assertTrue(fg.contains(AutoApproveHelper.SCRIPT_VERSION));
        assertFalse(fg.contains("2.8-launcher"));
        // 幂等守卫：同版本已注入直接返回，旧版本先 stop 再装。
        assertTrue(fg.contains("window.__museAutoApprove.version === VERSION"));
        // 右侧面板/shadow DOM 覆盖 + 隔离世界 RPC + 路径日志。
        assertTrue(fg.contains("shadowRoot"));
        assertTrue(fg.contains("wrappedJSObject"));
        assertTrue(fg.contains("MutationObserver"));
        assertTrue(fg.contains("__museDiagLog"));
        assertTrue(fg.contains("click-verify"));
        assertTrue(fg.contains("RPC_TRANSPORT_WAKE_MS"));
        assertTrue(fg.contains("ensureLiveConnection"));
        assertTrue(fg.contains("pollRpcPeerApprovals"));
        assertTrue(fg.contains("pending_approvals"));
        assertTrue(fg.contains("allow_always"));
        assertTrue(fg.contains("allow_once"));
        assertTrue(fg.contains("receive\\s+files?\\s+(?:from|sent\\s+by)\\s+a\\s+contact"));
        assertTrue(fg.contains("outgoing_media"));
        assertTrue(fg.contains("'接受'"));
        assertTrue(fg.contains("'接收'"));
        assertFalse(fg.contains("new Worker"));
        assertFalse(fg.contains("innerText"));

        assertEquals(AutoApproveHelper.LEVEL_OFF, AutoApproveHelper.clampLevel(-3));
        assertEquals(AutoApproveHelper.LEVEL_FULL_BACKGROUND, AutoApproveHelper.clampLevel(99));
    }
}
