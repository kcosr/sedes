package dev.sedes.local;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import okhttp3.HttpUrl;
import org.json.JSONObject;

/** One foreground interval can hand off one link. Only the UI thread touches the Activity. */
final class NativeClientLinks {
    private static final long CLAIM_TIMEOUT_MS = 3000;
    interface Host { Result openLink(String url); }
    enum Result {
        OPENED("applied", "handed_to_android"),
        BACKGROUND("noop", "client_in_background"),
        BUSY("noop", "link_already_opening"),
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
    private volatile Window foreground;
    private final AtomicReference<Object> pending = new AtomicReference<>();
    private final Consumer<Runnable> ui, owner;
    private final BiConsumer<Runnable, Long> timer;

    NativeClientLinks(Consumer<Runnable> ui, Consumer<Runnable> owner, BiConsumer<Runnable, Long> timer) {
        this.ui = ui; this.owner = owner; this.timer = timer;
    }

    /** Called on the main thread. Regaining focus never revives an earlier request. */
    void visibility(Host host, boolean active) {
        Window current = foreground;
        if (active) {
            if (current == null || current.host != host) foreground = new Window(host);
        } else if (current != null && current.host == host) foreground = null;
    }

    void disconnect() { pending.set(null); }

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
    void open(JSONObject command, Consumer<Result> done) {
        final String url;
        final long expires;
        try {
            url = destination(command);
            expires = NativeVoiceJson.integer(command, "expiresAt", 0, NativeVoiceJson.MAX_SAFE_INTEGER);
        } catch (IllegalArgumentException invalid) { done.accept(Result.INVALID); return; }
        if (expires <= System.currentTimeMillis()) { done.accept(Result.EXPIRED); return; }
        Window window = foreground;
        if (window == null) { done.accept(Result.BACKGROUND); return; }
        Object claim = new Object();
        if (!pending.compareAndSet(null, claim)) { done.accept(Result.BUSY); return; }
        long started = System.nanoTime();
        timer.accept(() -> {
            if (pending.compareAndSet(claim, null)) done.accept(Result.TIMEOUT);
        }, CLAIM_TIMEOUT_MS);
        ui.accept(() -> {
            if (!pending.compareAndSet(claim, null)) return;
            Result result;
            if (window != foreground) result = Result.BACKGROUND;
            else if (System.nanoTime() - started >= TimeUnit.MILLISECONDS.toNanos(CLAIM_TIMEOUT_MS)) result = Result.TIMEOUT;
            else if (expires <= System.currentTimeMillis()) result = Result.EXPIRED;
            else if (window.launched) result = Result.BUSY;
            else {
                result = window.host.openLink(url);
                window.launched = result == Result.OPENED;
            }
            owner.accept(() -> done.accept(result));
        });
    }
}
