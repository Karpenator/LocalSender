package com.karpenator.localsender.update

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdaterTest {

    @Test
    fun semverComparisonHandlesTagsAndVersions() {
        assertEquals("1.2.3", AppUpdater.normalizeVersion("v1.2.3"))
        assertEquals("1.0.0", AppUpdater.normalizeVersion("LocalSender-1.0.0-Android.apk"))
        assertEquals("", AppUpdater.normalizeVersion("latest"))

        assertEquals(1, AppUpdater.compareSemver("1.1.0", "1.0.9"))
        assertEquals(0, AppUpdater.compareSemver("v1.0.0", "1.0.0"))
        assertEquals(-1, AppUpdater.compareSemver("1.0.0-rc1", "1.0.0"))
    }

    @Test
    fun parseReleaseAndEvaluateSupportsRollingAndSemverReleases() {
        val releaseJson = JSONObject()
            .put("tag_name", "latest")
            .put("name", "LocalSender — Актуальная сборка (main @ a1b2c3d)")
            .put("body", "### Готовые сборки\n- **Коммит**: `a1b2c3d`")
            .put("published_at", "2026-11-29T12:00:00Z")
            .put("html_url", "https://github.com/Karpenator/LocalSender/releases/tag/latest")
            .put(
                "assets",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", 10L)
                            .put("name", "LocalSender-1.0.0-Android.apk")
                            .put("size", 5129079L)
                            .put("browser_download_url", "https://github.com/Karpenator/LocalSender/releases/download/latest/LocalSender-1.0.0-Android.apk")
                            .put("url", "https://api.github.com/repos/Karpenator/LocalSender/releases/assets/10")
                    )
            )

        val manifestJson = JSONObject()
            .put("version", "1.0.0")
            .put("commit", "a1b2c3d4e5f67890")
            .put("builtAt", "2026-11-29T12:00:00Z")

        val remote = AppUpdater.parseReleaseJson(releaseJson, manifestJson)
        assertEquals("1.0.0", remote.version)
        assertEquals("a1b2c3d", remote.shortCommit)
        assertNotNull(remote.apkAsset)
        assertEquals("LocalSender-1.0.0-Android.apk", remote.apkAsset?.name)

        // Same commit -> up to date
        val upToDate = AppUpdater.evaluateUpdate(
            AppUpdater.LocalBuildInfo("1.0.0", "a1b2c3d", "2026-11-29T12:00:00Z"),
            remote
        )
        assertFalse(upToDate.updateAvailable)
        assertEquals("up-to-date", upToDate.reason)

        // Older commit -> update available
        val newerCommit = AppUpdater.evaluateUpdate(
            AppUpdater.LocalBuildInfo("1.0.0", "1122334", "2026-11-28T10:00:00Z"),
            remote
        )
        assertTrue(newerCommit.updateAvailable)
        assertEquals("newer-commit", newerCommit.reason)

        // Older version -> update available
        val newerVersion = AppUpdater.evaluateUpdate(
            AppUpdater.LocalBuildInfo("0.9.0", "a1b2c3d", "2026-11-29T12:00:00Z"),
            remote
        )
        assertTrue(newerVersion.updateAvailable)
        assertEquals("newer-version", newerVersion.reason)
    }
}
