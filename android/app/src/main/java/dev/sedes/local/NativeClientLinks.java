package dev.sedes.local;

import android.app.Activity;
import android.app.Application;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import okhttp3.HttpUrl;
import org.json.JSONObject;

/** Bind each request to one focused Activity or one uninterrupted background interval. */
final class NativeClientLinks implements Application.ActivityLifecycleCallbacks {
    private static final long CLAIM_TIMEOUT_MS = 3000;
    private static final int RECENT_TURNS = 32;
    interface Host { Result openLink(String url); }
    enum Result {
        OPENED("applied", "handed_to_android"),
        BACKGROUND("noop", "client_in_background"),
        BUSY("noop", "link_already_opening"),
        REPEAT("noop", "link_already_opened_for_turn"),
        TIMEOUT("noop", "link_launch_timeout"),
        EXPIRED("noop", "expired"),
        INVALID("failed", "invalid_url"),
        UNAVAILABLE("failed", "link_handler_unavailable");

        final String status, reason;
        Result(String status, String reason) { this.status = status; this.reason = reason; }
    }

    private static final class Window {
        final Host host;
        boolean launched;
        Window(Host host) { this.host = host; }
    }
    private record Source(String threadId, String turnId) {}
    // Only the UI thread edits a set. Replace it on profile teardown so a late
    // launch cannot populate the next profile's history. Never retain URLs.
    private volatile LinkedHashSet<Source> opened = new LinkedHashSet<>();
    private volatile Window window;
    private final Set<Object> resumedActivities = new HashSet<>();
    private final Host background;
    private final BooleanSupplier backgroundAllowed;
    private final AtomicReference<Object> pending = new AtomicReference<>();
    private final Consumer<Runnable> ui, owner;
    private final BiConsumer<Runnable, Long> timer;

    NativeClientLinks(Consumer<Runnable> ui, Consumer<Runnable> owner, BiConsumer<Runnable, Long> timer,
            Host background, BooleanSupplier backgroundAllowed) {
        this.ui = ui; this.owner = owner; this.timer = timer;
        this.background = background;
        this.backgroundAllowed = backgroundAllowed;
        window = new Window(background);
    }

    // Only the process singleton observes activities. No background handoff over a
    // resumed Sedes panel or an unfocused but resumed main window.
    @Override public void onActivityResumed(Activity activity) { activityVisibility(activity, true); }
    @Override public void onActivityPaused(Activity activity) { activityVisibility(activity, false); }
    @Override public void onActivityCreated(Activity activity, Bundle state) {}
    @Override public void onActivityStarted(Activity activity) {}
    @Override public void onActivityStopped(Activity activity) {}
    @Override public void onActivitySaveInstanceState(Activity activity, Bundle state) {}
    @Override public void onActivityDestroyed(Activity activity) { activityVisibility(activity, false); }

    void activityVisibility(Object activity, boolean resumed) {
        if (resumed) resumedActivities.add(activity);
        else resumedActivities.remove(activity);
        visibility(background, resumedActivities.isEmpty());
    }

    /** Called on the main thread. Regaining focus never revives an earlier request. */
    void visibility(Host host, boolean active) {
        Window current = window;
        if (active) {
            if (current == null || current.host != host) window = new Window(host);
        } else if (current != null && current.host == host) window = null;
    }

    void cancelPending() { pending.set(null); }
    void clearHistory() { opened = new LinkedHashSet<>(); }

    private boolean eligible(Window target) {
        if (target == null) return false;
        if (target.host != background) return true;
        try { return backgroundAllowed.getAsBoolean(); }
        catch (SecurityException denied) { return false; }
    }

    static Result launch(Context context, String url) {
        if (NativeRealtimeCameraActivity.blocksLinkLaunch()) return Result.BACKGROUND;
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE);
        if (!(context instanceof Activity)) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
            return Result.OPENED;
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            return Result.UNAVAILABLE;
        }
    }

    /** The server sends an ASCII URL. Check raw authority before HttpUrl can repair it. */
    static String destination(JSONObject command) {
        NativeVoiceJson.keys(command, "id", "action", "sourceThreadId", "sourceTurnId", "expiresAt", "url");
        if (!"open_url".equals(command.opt("action"))) throw new IllegalArgumentException();
        NativeVoiceJson.string(command, "id", 128);
        NativeVoiceJson.string(command, "sourceThreadId", 128);
        NativeVoiceJson.string(command, "sourceTurnId", 128);
        String url = NativeVoiceJson.string(command, "url", 2048);
        if (!url.startsWith("https://") || !url.matches("[!-~]+") || url.indexOf('\\') >= 0)
            throw new IllegalArgumentException();
        int end = url.indexOf('/', 8);
        if (end <= 8 || url.substring(8, end).matches(".*[@?#%].*")) throw new IllegalArgumentException();
        HttpUrl parsed = HttpUrl.get(url);
        if (!parsed.isHttps() || parsed.host().isEmpty() || !parsed.username().isEmpty() || !parsed.password().isEmpty())
            throw new IllegalArgumentException();
        return url;
    }

    /** The owner serializes commands but stays available for voice, disconnect and the timeout. */
    void open(JSONObject command, BooleanSupplier fresh, Consumer<Result> done) {
        final String url;
        final long expires;
        try {
            url = destination(command);
            expires = NativeVoiceJson.integer(command, "expiresAt", 0, NativeVoiceJson.MAX_SAFE_INTEGER);
        } catch (IllegalArgumentException invalid) { done.accept(Result.INVALID); return; }
        if (!fresh.getAsBoolean() || expires <= System.currentTimeMillis()) { done.accept(Result.EXPIRED); return; }
        Window target = window;
        if (!eligible(target)) { done.accept(Result.BACKGROUND); return; }
        Source source = new Source(command.optString("sourceThreadId"), command.optString("sourceTurnId"));
        LinkedHashSet<Source> history = opened;
        Object claim = new Object();
        if (!pending.compareAndSet(null, claim)) { done.accept(Result.BUSY); return; }
        long started = System.nanoTime();
        timer.accept(() -> {
            if (pending.compareAndSet(claim, null)) done.accept(Result.TIMEOUT);
        }, CLAIM_TIMEOUT_MS);
        ui.accept(() -> {
            // Permission checks call Android services. Keep the claim revocable until they return.
            if (pending.get() != claim) return;
            boolean allowed = target == window && eligible(target);
            if (!pending.compareAndSet(claim, null)) return;
            Result result;
            if (!allowed) result = Result.BACKGROUND;
            else if (System.nanoTime() - started >= TimeUnit.MILLISECONDS.toNanos(CLAIM_TIMEOUT_MS)) result = Result.TIMEOUT;
            else if (!fresh.getAsBoolean() || expires <= System.currentTimeMillis()) result = Result.EXPIRED;
            else if (target.host == background && history.contains(source)) result = Result.REPEAT;
            else if (target.host != background && target.launched) result = Result.BUSY;
            else {
                result = target.host.openLink(url);
                if (result == Result.OPENED) {
                    target.launched = true;
                    history.remove(source);
                    history.add(source);
                    if (history.size() > RECENT_TURNS) history.remove(history.iterator().next());
                }
            }
            owner.accept(() -> done.accept(result));
        });
    }
}
