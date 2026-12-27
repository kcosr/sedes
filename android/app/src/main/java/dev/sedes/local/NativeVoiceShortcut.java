package dev.sedes.local;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.LocaleList;
import android.text.TextUtils;
import androidx.annotation.RequiresApi;
import java.util.List;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;

final class NativeVoiceShortcut {
    private static final String ID = "sedes-voice";
    private static final Executor worker = Executors.newSingleThreadExecutor();
    private static LocaleList publishedLocales;

    static void publish(Context app) {
        if (Build.VERSION.SDK_INT < 37) return; // Android 17 app bubbles
        worker.execute(() -> {
            LocaleList locales = app.getResources().getConfiguration().getLocales();
            if (locales.equals(publishedLocales)) return;
            try {
                if (refresh(app)) publishedLocales = locales;
            } catch (PackageManager.NameNotFoundException | IllegalStateException | IllegalArgumentException | SecurityException unavailable) {
                // Launcher publication is optional. Retry on the next resume.
            }
        });
    }

    static ShortcutInfo build(Context app) {
        return new ShortcutInfo.Builder(app, ID)
            .setActivity(new ComponentName(app, MainActivity.class))
            .setShortLabel(app.getString(R.string.voice_panel_name))
            .setIcon(Icon.createWithResource(app, R.drawable.voice_shortcut))
            .setLongLived(true)
            .setIntent(new Intent(Intent.ACTION_VIEW).setClass(app, NativeVoicePanelActivity.class))
            .build();
    }

    @RequiresApi(37)
    private static boolean refresh(Context app) throws PackageManager.NameNotFoundException {
        ShortcutManager manager = app.getSystemService(ShortcutManager.class);
        if (manager == null || manager.isRateLimitingActive()) return false;
        ShortcutInfo voice = build(app);
        ShortcutInfo existing = null;
        int used = 0;
        for (ShortcutInfo item : manager.getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC |
                ShortcutManager.FLAG_MATCH_PINNED | ShortcutManager.FLAG_MATCH_MANIFEST)) {
            if (ID.equals(item.getId())) existing = item;
            if ((item.isDynamic() || item.isDeclaredInManifest()) && voice.getActivity().equals(item.getActivity())) used++;
        }
        if (existing != null && existing.isImmutable()) return false;
        boolean dynamic = existing != null && existing.isDynamic();
        // A push also refreshes pinned copies, but can evict an unrelated shortcut at capacity.
        if (!dynamic && used < manager.getMaxShortcutCountPerActivity()) {
            manager.pushDynamicShortcut(voice);
            return true;
        }
        if (existing == null) return false;
        long updated = app.getPackageManager().getPackageInfo(app.getPackageName(), PackageManager.PackageInfoFlags.of(0)).lastUpdateTime;
        if (existing.getLastChangedTimestamp() < updated || !TextUtils.equals(existing.getShortLabel(), voice.getShortLabel())
                || !voice.getActivity().equals(existing.getActivity()) || !voice.getIntent().filterEquals(existing.getIntent())) {
            if (!manager.updateShortcuts(List.of(voice))) return false;
        }
        return dynamic;
    }
}
