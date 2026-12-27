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
    private static final Executor worker = Executors.newSingleThreadExecutor();
    private static LocaleList publishedLocales;

    static void publish(Context app) {
        if (Build.VERSION.SDK_INT < 30) return;
        worker.execute(() -> {
            LocaleList locales = app.getResources().getConfiguration().getLocales();
            if (locales.equals(publishedLocales)) return;
            try {
                // The Android 17 bubble keeps priority if the launcher has only one free slot.
                boolean panelReady = Build.VERSION.SDK_INT < 37 || refresh(app, build(app));
                if (refresh(app, overlay(app)) && panelReady) publishedLocales = locales;
            } catch (PackageManager.NameNotFoundException | IllegalStateException | IllegalArgumentException | SecurityException unavailable) {
                // Launcher publication is optional. Retry on the next resume.
            }
        });
    }

    static ShortcutInfo build(Context app) {
        return shortcut(app, "sedes-voice", R.string.voice_panel_name, R.drawable.voice_shortcut,
            NativeVoicePanelActivity.class).setLongLived(true).build();
    }

    static ShortcutInfo overlay(Context app) {
        return shortcut(app, "sedes-floating-voice", R.string.voice_overlay_setup_name, R.drawable.voice_overlay_shortcut,
            NativeVoiceOverlayActivity.class).build();
    }

    private static ShortcutInfo.Builder shortcut(Context app, String id, int label, int icon, Class<?> target) {
        return new ShortcutInfo.Builder(app, id)
            .setActivity(new ComponentName(app, MainActivity.class))
            .setShortLabel(app.getString(label))
            .setIcon(Icon.createWithResource(app, icon))
            .setIntent(new Intent(Intent.ACTION_VIEW).setClass(app, target));
    }

    @RequiresApi(30)
    private static boolean refresh(Context app, ShortcutInfo voice) throws PackageManager.NameNotFoundException {
        ShortcutManager manager = app.getSystemService(ShortcutManager.class);
        if (manager == null || manager.isRateLimitingActive()) return false;
        ShortcutInfo existing = null;
        int used = 0;
        for (ShortcutInfo item : manager.getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC |
                ShortcutManager.FLAG_MATCH_PINNED | ShortcutManager.FLAG_MATCH_MANIFEST)) {
            if (voice.getId().equals(item.getId())) existing = item;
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
        long updated = app.getPackageManager().getPackageInfo(app.getPackageName(), 0).lastUpdateTime;
        if (existing.getLastChangedTimestamp() < updated || !TextUtils.equals(existing.getShortLabel(), voice.getShortLabel())
                || !voice.getActivity().equals(existing.getActivity()) || !voice.getIntent().filterEquals(existing.getIntent())) {
            if (!manager.updateShortcuts(List.of(voice))) return false;
        }
        return dynamic;
    }
}
