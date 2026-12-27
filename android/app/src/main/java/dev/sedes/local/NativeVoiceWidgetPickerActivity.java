package dev.sedes.local;

import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ListView;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import dev.sedes.local.NativeVoiceWidgetDestinations.Results;
import dev.sedes.local.NativeVoiceWidgetDestinations.Row;
import dev.sedes.local.NativeVoiceWidgetDestinations.Status;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Separate launcher task. This dialog never makes the WebView or its composer visible to voice. */
public final class NativeVoiceWidgetPickerActivity extends AppCompatActivity {
    private final Runnable observer = this::checkSession;
    private final Runnable search = this::searchNow;
    private final Choices choices = new Choices();
    private NativeVoiceRuntime runtime;
    private String token;
    private NativeVoiceWidgetDestinations.Context context;
    private NativeVoiceWidgetDestinations destinations;
    private EditText query;
    private TextView status;
    private ListView list;
    private Button more;
    private boolean selecting, recording;
    private final OnBackPressedCallback saving = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() { /* Selection is already submitted. */ }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN |
            WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        token = NativeVoiceWidgetProvider.token(getIntent());
        runtime = NativeVoiceRuntime.current();
        if (token != null && runtime != null) context = runtime.widgetPicker(token);
        if (context == null) { stale(); return; }
        NativeVoiceWidgetState.Frame frame = runtime.widgetFrame();
        recording = frame != null && frame.token().equals(token) && frame.view().listening();
        setContentView(R.layout.voice_picker);
        resize();
        getOnBackPressedDispatcher().addCallback(this, saving);
        query = findViewById(R.id.voice_picker_search);
        status = findViewById(R.id.voice_picker_status);
        list = findViewById(R.id.voice_picker_results);
        more = findViewById(R.id.voice_picker_more);
        findViewById(R.id.voice_picker_close).setOnClickListener(view -> finish());
        destinations = new NativeVoiceWidgetDestinations(context,
            (path, body, reply) -> runtime.widgetRequest(token, path, body, reply), this::render);
        list.setAdapter(choices);
        list.setOnItemClickListener((parent, view, position, id) -> {
            if (!list.isEnabled() || !checkSession() || position < 0 || position >= choices.getCount()) return;
            Row row = choices.getItem(position);
            if (view != null && row.id().equals(view.getTag())) select(row);
        });
        more.setOnClickListener(view -> { if (checkSession()) destinations.load(); });
        query.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                // Invalidate the old results immediately, including during the debounce interval.
                destinations.clear();
                query.removeCallbacks(search);
                render(new Results(Collections.emptyList(), Status.LOADING, false));
                query.postDelayed(search, 250);
            }
        });
        query.setOnEditorActionListener((view, action, event) -> {
            getSystemService(InputMethodManager.class).hideSoftInputFromWindow(view.getWindowToken(), 0);
            return true;
        });
        runtime.observeWidget(observer);
        searchNow();
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        resize();
    }

    private void resize() {
        int width = Math.min(480, getResources().getConfiguration().screenWidthDp - 16);
        getWindow().setLayout(Math.round(width * getResources().getDisplayMetrics().density), ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private void searchNow() {
        if (checkSession()) {
            list.setSelection(0);
            destinations.search(query.getText().toString());
        }
    }

    private boolean checkSession() {
        if (isFinishing() || isDestroyed() || selecting) return false;
        if (runtime.widgetPicker(token) != null) return true;
        stale();
        return false;
    }

    private void stale() {
        if (list != null) {
            list.setVisibility(View.INVISIBLE);
            query.setVisibility(View.INVISIBLE);
        }
        NativeVoiceWidgetProvider.refresh(this);
        Toast.makeText(this, runtime == null ? R.string.voice_picker_cold :
            recording ? R.string.voice_picker_finished : R.string.voice_picker_stale, Toast.LENGTH_SHORT).show();
        finish();
    }

    private void setSelecting(boolean pending) {
        selecting = pending;
        saving.setEnabled(pending);
        findViewById(R.id.voice_picker_close).setEnabled(!pending);
        setFinishOnTouchOutside(!pending);
    }

    private void select(Row row) {
        // Changing the target itself invalidates this token. Hide the previous account's data
        // while waiting for the runtime to verify the summary and acknowledge the selection.
        setSelecting(true);
        query.setVisibility(View.GONE);
        list.setVisibility(View.INVISIBLE);
        more.setVisibility(View.GONE);
        message(getString(R.string.voice_picker_saving));
        runtime.widgetSelect(token, row.id(), error -> {
            if (isFinishing() || isDestroyed()) return;
            if (error == null) { finish(); return; }
            setSelecting(false);
            if (!checkSession()) return;
            query.setVisibility(View.VISIBLE);
            list.setVisibility(View.VISIBLE);
            more.setVisibility(choices.more ? View.VISIBLE : View.GONE);
            message(error);
        });
    }

    private void message(String text) {
        status.setText(text);
        status.setVisibility(text == null ? View.GONE : View.VISIBLE);
    }

    private void render(Results results) {
        if (!checkSession()) return;
        if (results.status() == Status.CHANGED) { stale(); return; }
        choices.setRows(results.rows());
        choices.more = results.status() == Status.FAILED || results.more() && results.status() == Status.READY;
        list.setEnabled(results.status() != Status.LOADING);
        more.setVisibility(choices.more ? View.VISIBLE : View.GONE);
        more.setText(results.status() == Status.FAILED ? R.string.voice_picker_retry : R.string.voice_picker_more);
        message(switch (results.status()) {
            case LOADING -> getString(R.string.voice_picker_loading);
            case FAILED -> getString(R.string.voice_picker_error);
            case ENTER_QUERY -> getString(R.string.voice_picker_prompt);
            default -> choices.rows.isEmpty() ? getString(results.more() ? R.string.voice_picker_more_results : R.string.voice_picker_empty) : null;
        });
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (token == null || !token.equals(NativeVoiceWidgetProvider.token(intent))) stale();
    }

    @Override public void finish() { finishAndRemoveTask(); }

    @Override protected void onStop() {
        if (!isChangingConfigurations() && !isFinishing()) finish();
        super.onStop();
    }

    @Override protected void onDestroy() {
        if (destinations != null) {
            runtime.unobserveWidget(observer);
            query.removeCallbacks(search);
            destinations.clear();
        }
        super.onDestroy();
    }

    private final class Choices extends BaseAdapter {
        List<Row> rows = Collections.emptyList();
        final Set<String> duplicates = new HashSet<>();
        boolean more;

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
            View view = recycled != null ? recycled : getLayoutInflater().inflate(R.layout.voice_picker_row, parent, false);
            Row row = getItem(position);
            view.setTag(row.id());
            TextView title = view.findViewById(R.id.voice_picker_name);
            TextView detail = view.findViewById(R.id.voice_picker_detail);
            title.setText(row.title() == null ? getString(R.string.voice_picker_untitled) : row.title());
            List<String> labels = new ArrayList<>();
            if (row.id().equals(context.defaultId())) labels.add(getString(R.string.voice_picker_default));
            if (row.id().equals(context.targetId())) labels.add(getString(R.string.voice_picker_current));
            if (duplicates.contains(row.title())) labels.add(row.id().substring(0, 8));
            if (row.detail() != null) labels.add(row.detail());
            detail.setText(String.join(" · ", labels));
            detail.setVisibility(labels.isEmpty() ? View.GONE : View.VISIBLE);
            return view;
        }
    }
}
