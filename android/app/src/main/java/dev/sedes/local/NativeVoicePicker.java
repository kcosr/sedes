package dev.sedes.local;

import android.app.Activity;
import android.content.Context;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import dev.sedes.local.NativeVoiceWidgetDestinations.Results;
import dev.sedes.local.NativeVoiceWidgetDestinations.Row;
import dev.sedes.local.NativeVoiceWidgetDestinations.Status;
import dev.sedes.local.NativeVoiceWidgetState.Action;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** One picker bound to the target and recording it opened on, in any native voice window. */
final class NativeVoicePicker {
    private final Context ui;
    private final FrameLayout host;
    private final NativeVoiceRuntime runtime;
    private final String token;
    private final Consumer<String> close;
    private final Consumer<Boolean> saving;
    private final Runnable observer = this::refresh;
    private final Runnable search = this::searchNow;
    private final Choices choices = new Choices();
    private final EditText query;
    private final TextView status;
    private final ListView list;
    private final Button more;
    private final LinearLayout content, body;
    private final LinearLayout.LayoutParams stackedQuery, stackedBody;
    private final int stackedPadding, statusHorizontal, statusVertical;
    private BooleanSupplier moving = () -> false;
    private NativeVoiceWidgetDestinations.Context context;
    private NativeVoiceWidgetState.Scope opening;
    private String selectedId;
    private NativeVoiceWidgetDestinations destinations;
    private boolean recording, loading, selecting, disposed;

    NativeVoicePicker(Context ui, FrameLayout host, NativeVoiceRuntime runtime, String token,
            Consumer<String> close) {
        this(ui, host, runtime, token, close, pending -> {});
    }

    NativeVoicePicker(Context ui, FrameLayout host, NativeVoiceRuntime runtime, String token,
            Consumer<String> close, Consumer<Boolean> saving) {
        this.ui = ui;
        this.host = host;
        this.runtime = runtime;
        this.token = token;
        this.close = close;
        this.saving = saving;
        LayoutInflater.from(ui).inflate(R.layout.voice_picker, host);
        query = host.findViewById(R.id.voice_picker_search);
        status = host.findViewById(R.id.voice_picker_status);
        list = host.findViewById(R.id.voice_picker_results);
        content = (LinearLayout) query.getParent();
        body = host.findViewById(R.id.voice_picker_body);
        stackedQuery = (LinearLayout.LayoutParams) query.getLayoutParams();
        stackedBody = (LinearLayout.LayoutParams) body.getLayoutParams();
        stackedPadding = content.getPaddingTop();
        statusHorizontal = status.getPaddingStart();
        statusVertical = status.getPaddingTop();
        more = (Button) LayoutInflater.from(ui).inflate(R.layout.voice_picker_more, list, false);
    }

    void guardSelection(BooleanSupplier moving) { this.moving = moving; }

    /** Fit search and results on one line above a landscape keyboard. Keep the IME attached. */
    void inlineSearch(int width) {
        boolean inline = width > 0;
        if (query.getLayoutParams().width == (inline ? width : stackedQuery.width)) return;
        content.setOrientation(inline ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        int pad = inline ? 0 : stackedPadding;
        content.setPadding(0, pad, 0, pad);
        if (inline) {
            LinearLayout.LayoutParams field = new LinearLayout.LayoutParams(width, stackedQuery.height);
            field.gravity = Gravity.CENTER_VERTICAL;
            field.setMarginEnd(stackedQuery.bottomMargin);
            query.setLayoutParams(field);
            body.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1));
            status.setPadding(0, 0, 0, 0);
            status.setEllipsize(TextUtils.TruncateAt.END);
        } else {
            query.setLayoutParams(stackedQuery);
            body.setLayoutParams(stackedBody);
            status.setPaddingRelative(statusHorizontal, statusVertical, statusHorizontal, statusVertical);
            status.setEllipsize(null);
        }
        fitStatus();
    }

    private void fitStatus() {
        // Keep a full-width row for the results or the Retry / Load more footer.
        boolean compact = content.getOrientation() == LinearLayout.HORIZONTAL && list.getCount() > 0;
        status.setMaxLines(compact ? 1 : Integer.MAX_VALUE);
    }

    void start() {
        context = runtime.widgetPicker(token);
        if (context == null || !NativeVoiceControls.unlocked(ui)) { stale(); return; }
        NativeVoiceWidgetState.Frame frame = runtime.widgetFrame();
        if (!frame.ownsPicker(token)) { stale(); return; }
        opening = frame.scope();
        recording = frame.view().listening();
        destinations = new NativeVoiceWidgetDestinations(context,
            (path, body, reply) -> runtime.widgetRequest(token, path, body, reply), this::render);
        list.setAdapter(choices);
        list.setOnItemClickListener((parent, view, position, id) -> {
            if (moving.getAsBoolean() || !refresh() || !list.isEnabled() || position < 0 || position >= choices.getCount()) return;
            Row row = choices.getItem(position);
            if (view != null && row.id().equals(view.getTag())) select(row);
        });
        more.setOnClickListener(view -> { if (refresh()) destinations.load(); });
        query.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                if (disposed || selecting) return;
                // Invalidate old choices immediately, including during the debounce interval.
                destinations.clear();
                query.removeCallbacks(search);
                render(new Results(Collections.emptyList(), Status.LOADING, false));
                if (!disposed) query.postDelayed(search, 250);
            }
        });
        query.setOnEditorActionListener((view, action, event) -> {
            hideKeyboard();
            return true;
        });
        runtime.observeWidget(observer);
        runtime.observeWidgetLookup(observer);
        searchNow();
    }

    boolean selecting() { return selecting; }

    void dispose() {
        if (disposed) return;
        disposed = true;
        runtime.unobserveWidget(observer);
        runtime.unobserveWidgetLookup(observer);
        query.removeCallbacks(search);
        hideKeyboard();
        clearRows();
        host.removeAllViews();
    }

    private void clearRows() {
        if (destinations != null) destinations.clear();
        query.setText(null);
        choices.setRows(Collections.emptyList());
    }

    private void hideKeyboard() {
        if (query.hasFocus()) {
            ui.getSystemService(InputMethodManager.class).hideSoftInputFromWindow(query.getWindowToken(), 0);
            query.clearFocus();
        }
    }

    private void searchNow() {
        if (refresh()) {
            list.setSelection(0);
            destinations.search(query.getText().toString());
        }
    }

    private boolean active() {
        return !disposed && (!(ui instanceof Activity activity) || !activity.isFinishing() && !activity.isDestroyed());
    }

    private boolean refresh() {
        if (!active()) return false;
        NativeVoiceWidgetState.Frame frame = runtime.widgetFrame();
        if (!NativeVoiceControls.unlocked(ui)) { stale(); return false; }
        if (!frame.ownsPicker(token)) {
            // The owner publishes our successful retarget just before acknowledging it.
            // A finished recording or a new session must close even while a lookup is pending.
            if (selecting && opening.sameOwner(frame.scope()) && frame.scope().selectable()
                    && selectedId.equals(frame.scope().target())) clearRows();
            else stale();
            return false;
        }
        if (selecting) return false;
        // A concurrent Home check or Keep listening edit only suspends selection.
        boolean enabled = !loading && frame.accepts(token, Action.PICK);
        if (!enabled) list.cancelPendingInputEvents();
        list.setEnabled(enabled);
        return true;
    }

    private void stale() {
        close.accept(ui.getString(recording ? R.string.voice_picker_finished : R.string.voice_picker_stale));
    }

    private void select(Row row) {
        selecting = true;
        selectedId = row.id();
        saving.accept(true);
        hideKeyboard();
        query.setVisibility(View.GONE);
        list.setVisibility(View.INVISIBLE);
        message(ui.getString(R.string.voice_picker_saving));
        runtime.widgetSelect(token, row.id(), error -> {
            if (!active()) return;
            if (error == null) { close.accept(null); return; }
            selecting = false;
            saving.accept(false);
            if (!refresh()) return;
            query.setVisibility(View.VISIBLE);
            list.setVisibility(View.VISIBLE);
            message(error);
        });
    }

    private void message(String text) {
        fitStatus();
        status.setText(text);
        status.setVisibility(text == null ? View.GONE : View.VISIBLE);
    }

    private void render(Results results) {
        loading = results.status() == Status.LOADING;
        if (!refresh()) return;
        if (results.status() == Status.CHANGED) { stale(); return; }
        choices.setRows(results.rows());
        // Let pagination scroll with the rows. The keyboard can leave room for just one row.
        boolean showMore = results.status() == Status.FAILED || results.more() && results.status() == Status.READY;
        if (showMore && list.getFooterViewsCount() == 0) list.addFooterView(more, null, false);
        if (!showMore && list.getFooterViewsCount() != 0) list.removeFooterView(more);
        more.setText(results.status() == Status.FAILED ? R.string.voice_picker_retry : R.string.voice_picker_more);
        message(switch (results.status()) {
            case LOADING -> ui.getString(R.string.voice_picker_loading);
            case FAILED -> ui.getString(R.string.voice_picker_error);
            case ENTER_QUERY -> ui.getString(R.string.voice_picker_prompt);
            default -> choices.rows.isEmpty() ? ui.getString(results.more() ? R.string.voice_picker_more_results : R.string.voice_picker_empty) : null;
        });
    }

    private final class Choices extends BaseAdapter {
        List<Row> rows = Collections.emptyList();
        final Set<String> duplicates = new HashSet<>();

        void setRows(List<Row> next) {
            rows = next;
            duplicates.clear();
            Set<String> seen = new HashSet<>();
            for (Row row : rows) if (!seen.add(row.title())) duplicates.add(row.title());
            notifyDataSetChanged();
        }

        @Override public int getCount() { return rows.size(); }
        @Override public Row getItem(int position) { return rows.get(position); }
        @Override public long getItemId(int position) { return position; }

        @Override public View getView(int position, View recycled, ViewGroup parent) {
            View view = recycled != null ? recycled : LayoutInflater.from(ui).inflate(R.layout.voice_picker_row, parent, false);
            Row row = getItem(position);
            view.setTag(row.id());
            boolean home = row.id().equals(context.defaultId());
            boolean current = row.id().equals(context.targetId());
            view.setActivated(current);
            ImageView icon = view.findViewById(R.id.voice_picker_icon);
            icon.setImageResource(home ? R.drawable.voice_widget_home : R.drawable.voice_picker_thread);
            view.findViewById(R.id.voice_picker_check).setVisibility(current ? View.VISIBLE : View.GONE);
            TextView title = view.findViewById(R.id.voice_picker_name);
            TextView detail = view.findViewById(R.id.voice_picker_detail);
            title.setText(row.title() == null ? ui.getString(R.string.voice_picker_untitled) : row.title());
            List<String> labels = new ArrayList<>();
            if (home) labels.add(ui.getString(R.string.voice_picker_default));
            if (duplicates.contains(row.title())) labels.add(row.id().substring(0, 8));
            if (row.detail() != null) labels.add(row.detail());
            detail.setText(String.join(" · ", labels));
            detail.setVisibility(labels.isEmpty() ? View.GONE : View.VISIBLE);
            return view;
        }
    }
}
