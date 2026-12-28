import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const phase = process.argv[2];

if (phase !== "--synced" && phase !== "--assembled") {
  throw new Error("android_package_verification_phase_required");
}

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const androidRoot = path.join(repositoryRoot, "android");
const expectedAppId = "dev.sedes.local";

if (phase === "--synced") {
  await verifySyncedAssets();
} else {
  await verifyAssembledPackage();
}

async function verifySyncedAssets() {
  const sourceConfig = await readJson(
    path.join(repositoryRoot, "capacitor.config.json"),
  );
  const copiedConfig = await readJson(
    path.join(androidRoot, "app/src/main/assets/capacitor.config.json"),
  );
  for (const [name, config] of [
    ["source", sourceConfig],
    ["copied", copiedConfig],
  ]) {
    assert(config.appId === expectedAppId, `${name}_app_id_changed`);
    assert(config.webDir === "dist/client", `${name}_web_dir_changed`);
    assert(config.server?.androidScheme === "http", `${name}_origin_not_http`);
    assert(config.server?.cleartext === true, `${name}_cleartext_not_explicit`);
    assert(
      config.server?.hostname === undefined ||
        config.server.hostname === "localhost",
      `${name}_origin_hostname_changed`,
    );
    assert(
      config.android?.loggingBehavior === "none",
      `${name}_capacitor_payload_logging_enabled`,
    );
    assert(!hasKey(config, "url"), `${name}_remote_server_url_forbidden`);
    assert(
      !hasKey(config, "allowNavigation"),
      `${name}_allow_navigation_forbidden`,
    );
  }

  const publicRoot = path.join(androidRoot, "app/src/main/assets/public");
  const indexPath = path.join(publicRoot, "index.html");
  const index = await readFile(indexPath, "utf8");
  assert(index.includes('id="root"'), "packaged_root_missing");
  assert(index.includes("'wasm-unsafe-eval'"), "ghostty_wasm_csp_missing");
  assert(
    index.includes("img-src 'self' data: blob:"),
    "composer_thumbnail_blob_csp_missing",
  );
  assert(
    index.includes("connect-src 'self' data:"),
    "ghostty_data_csp_missing",
  );

  const assetReferences = Array.from(
    index.matchAll(/\b(?:src|href)=["']([^"']+)["']/gu),
    (match) => match[1],
  );
  assert(assetReferences.length > 0, "packaged_asset_references_missing");
  for (const reference of assetReferences) {
    assert(
      !reference.startsWith("//") && !/^[a-z][a-z0-9+.-]*:/iu.test(reference),
      `packaged_remote_asset_forbidden:${reference}`,
    );
    const pathname = reference.split(/[?#]/u, 1)[0].replace(/^\//u, "");
    const target = path.resolve(publicRoot, pathname);
    assert(
      target.startsWith(`${publicRoot}${path.sep}`),
      `packaged_asset_path_escaped:${reference}`,
    );
    assert(
      (await stat(target)).isFile(),
      `packaged_asset_missing:${reference}`,
    );
  }

  const javascriptFiles = (await filesBelow(publicRoot)).filter((file) =>
    file.endsWith(".js"),
  );
  assert(javascriptFiles.length > 0, "packaged_javascript_missing");
  const javascript = (
    await Promise.all(javascriptFiles.map((file) => readFile(file, "utf8")))
  ).join("\n");
  for (const required of [
    "sedes.codex-tui.v1",
    "/api/provider-feature-terminal",
    "terminal-admission",
    "OutputImageActions",
    "ClientCredentials",
    "NativeVoice",
    "FloatingVoice",
    "StartupDiagnostics",
    "PageSafety",
  ]) {
    assert(
      javascript.includes(required),
      `packaged_terminal_client_missing:${required}`,
    );
  }

  const sourceManifest = await readFile(
    path.join(androidRoot, "app/src/main/AndroidManifest.xml"),
    "utf8",
  );
  assertRequestedPermissions(sourceManifest, false);
  assert(
    /android:windowSoftInputMode=["']adjustResize["']/u.test(sourceManifest),
    "android_keyboard_resize_policy_missing",
  );
  assertOutputImageNativeContract(sourceManifest);
  assertVoiceNativeContract(sourceManifest);
  assertNetworkSecurityManifest(sourceManifest);
  const networkSecurity = await readFile(
    path.join(androidRoot, "app/src/main/res/xml/network_security_config.xml"),
    "utf8",
  );
  assert(/<base-config\b[^>]*\bcleartextTrafficPermitted=["']true["']/u.test(networkSecurity), "android_explicit_http_support_missing");
  const certificateSources = [...networkSecurity.matchAll(/<certificates\b[^>]*\bsrc=["']([^"']+)["']/gu)]
    .map(match => match[1]).sort();
  assert(JSON.stringify(certificateSources) === JSON.stringify(["system", "user"]), "android_certificate_trust_sources_changed");

  const mainActivity = await readFile(
    path.join(
      androidRoot,
      "app/src/main/java/dev/sedes/local/MainActivity.java",
    ),
    "utf8",
  );
  assert(
    mainActivity.includes("registerPlugin(OutputImageActionsPlugin.class)"),
    "output_image_actions_plugin_not_registered",
  );
  assert(mainActivity.includes("registerPlugin(ClientCredentialsPlugin.class)"), "client_credentials_plugin_not_registered");
  assert(mainActivity.includes("registerPlugin(NativeVoicePlugin.class)"), "native_voice_plugin_not_registered");
  assert(mainActivity.includes("registerPlugin(FloatingVoicePlugin.class)"), "floating_voice_plugin_not_registered");
  assert(mainActivity.includes("NativeVoiceShortcut.publish("), "voice_shortcut_publication_missing");
  assert(mainActivity.includes("registerPlugin(StartupDiagnosticsPlugin.class)"), "startup_diagnostics_plugin_not_registered");
  assert(mainActivity.includes("registerPlugin(PageSafetyPlugin.class)"), "page_safety_plugin_not_registered");
  assert(mainActivity.includes("new SedesWebViewClient(getBridge())"), "page_native_client_guard_missing");
  assert(mainActivity.includes("new SedesWebChromeClient(getBridge())"), "page_native_capture_guard_missing");
  assert(mainActivity.includes("WebViewFeature.WEB_MESSAGE_LISTENER") && mainActivity.includes("showWebViewUpdateRequired()") && mainActivity.includes("hasRejectedLegacyBridge()"), "page_secure_bridge_startup_check_missing");
  const pageWebViewLayout = await readFile(path.join(androidRoot, "app/src/main/res/layout/capacitor_bridge_layout_main.xml"), "utf8");
  assert(pageWebViewLayout.includes("dev.sedes.local.SedesWebView"), "page_isolated_webview_missing");
  const pageWebView = await readFile(path.join(androidRoot, "app/src/main/java/dev/sedes/local/SedesWebView.java"), "utf8");
  assert(/public void addJavascriptInterface\(Object object, String name\)/u.test(pageWebView), "page_all_frame_bridge_guard_missing");
  assert(!pageWebView.includes("super.addJavascriptInterface"), "page_all_frame_bridge_enabled");
  assert(pageWebView.includes("client instanceof SedesWebChromeClient"), "page_unrestricted_chrome_client");
  assert(/android:allowBackup=["']false["']/u.test(sourceManifest), "android_credential_backup_enabled");
  const outputImagePaths = await readFile(
    path.join(androidRoot, "app/src/main/res/xml/output_image_paths.xml"),
    "utf8",
  );
  assert(
    /<cache-path\b[^>]*\bpath=["']output-image-clipboard\/["'][^>]*\/>/u.test(
      outputImagePaths,
    ),
    "output_image_clipboard_path_missing",
  );
}

async function verifyAssembledPackage() {
  const mergedManifest = await readFile(
    path.join(
      androidRoot,
      "app/build/intermediates/merged_manifest/debug/processDebugMainManifest/AndroidManifest.xml",
    ),
    "utf8",
  );
  assertRequestedPermissions(mergedManifest, true);
  assert(
    mergedManifest.includes(`package="${expectedAppId}"`),
    "android_application_id_changed",
  );
  assert(
    /android:targetSdkVersion=["']36["']/u.test(mergedManifest),
    "android_target_sdk_changed",
  );
  assert(
    /android:windowSoftInputMode=["']adjustResize["']/u.test(mergedManifest),
    "merged_keyboard_resize_policy_missing",
  );
  assertVoiceNativeContract(mergedManifest);
  assertOutputImageNativeContract(mergedManifest);
  assertNetworkSecurityManifest(mergedManifest);

  const debugApk = path.join(
    androidRoot,
    "app/build/outputs/apk/debug/app-debug.apk",
  );
  const instrumentationApk = path.join(
    androidRoot,
    "app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk",
  );
  assert((await stat(debugApk)).size > 0, "debug_apk_missing");
  assert(
    (await stat(instrumentationApk)).size > 0,
    "instrumentation_apk_missing",
  );

  const { stdout } = await execFileAsync("unzip", ["-Z1", debugApk], {
    maxBuffer: 4 * 1024 * 1024,
  });
  const entries = new Set(stdout.split(/\r?\n/u).filter(Boolean));
  assert(entries.has("res/xml/network_security_config.xml"), "apk_network_security_config_missing");
  assert(entries.has("assets/public/index.html"), "apk_index_asset_missing");
  assert(
    entries.has("assets/capacitor.config.json"),
    "apk_capacitor_config_missing",
  );
  assert(
    Array.from(entries).some(
      (entry) =>
        entry.startsWith("assets/public/assets/") && entry.endsWith(".js"),
    ),
    "apk_javascript_assets_missing",
  );
}

function assertNetworkSecurityManifest(manifest) {
  assert(/android:networkSecurityConfig=["']@xml\/network_security_config["']/u.test(manifest), "android_network_security_config_missing");
}

function assertOutputImageNativeContract(manifest) {
  const provider = manifest.match(
    /<provider\b[^>]*\bandroid:name=["'][^"']*OutputImageFileProvider["'][^>]*>[\s\S]*?<\/provider>/iu,
  )?.[0];
  assert(provider, "output_image_file_provider_missing");
  assert(
    /android:exported=["']false["']/u.test(provider),
    "output_image_file_provider_exported",
  );
  assert(
    /android:grantUriPermissions=["']true["']/u.test(provider),
    "output_image_file_provider_grants_missing",
  );
  assert(
    /android:authorities=["'][^"']*\.output-image-files["']/u.test(provider),
    "output_image_file_provider_authority_changed",
  );
  assert(
    /android:resource=["']@xml\/output_image_paths["']/u.test(provider),
    "output_image_file_provider_paths_changed",
  );
}

function assertRequestedPermissions(manifest, merged) {
  const permissions = Array.from(
    manifest.matchAll(
      /<uses-permission\b[^>]*\bandroid:name=["']([^"']+)["'][^>]*>/giu,
    ),
    (match) => match[1],
  );
  const platformPermissions = permissions.filter((permission) =>
    permission.startsWith("android.permission."),
  );
  const approved = ["INTERNET", "ACCESS_NETWORK_STATE", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK",
    "FOREGROUND_SERVICE_MICROPHONE", "FOREGROUND_SERVICE_CAMERA", "POST_NOTIFICATIONS", "POST_PROMOTED_NOTIFICATIONS",
    "MODIFY_AUDIO_SETTINGS", "RECORD_AUDIO", "CAMERA", "WAKE_LOCK", "SYSTEM_ALERT_WINDOW"].map(name => `android.permission.${name}`);
  assert(
    platformPermissions.length === approved.length && approved.every(permission => platformPermissions.includes(permission)),
    `android_platform_permissions_changed:${platformPermissions.join(",")}`,
  );
  if (!merged) {
    assert(permissions.length === approved.length, "source_manifest_permission_changed");
    return;
  }
  assert(
    permissions.every(
      (permission) =>
        approved.includes(permission) ||
        permission ===
          `${expectedAppId}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`,
    ),
    `merged_manifest_permission_changed:${permissions.join(",")}`,
  );
}

function assertVoiceNativeContract(manifest) {
  const activities = [...manifest.matchAll(/<activity\b[^>]*>/giu)].map(match => match[0]);
  const main = manifest.match(/<activity\s[^>]*android:name=["'](?:dev\.sedes\.local)?\.MainActivity["'][^>]*>[\s\S]*?<\/activity>/u)?.[0];
  assert(main && /android:launchMode=["']singleTask["']/u.test(main) && main.includes("android.intent.action.MAIN") &&
    main.includes("android.intent.category.LAUNCHER") && manifest.match(/android\.intent\.category\.LAUNCHER\b/gu)?.length === 1,
    "android_launcher_entry_changed");
  const panel = activities.find(activity => /android:name=["'](?:dev\.sedes\.local)?\.NativeVoicePanelActivity["']/u.test(activity));
  assert(panel && /android:exported=["']false["']/u.test(panel) && /android:resizeableActivity=["']true["']/u.test(panel) &&
    /android:taskAffinity=["'](?:\$\{applicationId\}|dev\.sedes\.local)\.voicepanel["']/u.test(panel) &&
    /android:launchMode=["']standard["']/u.test(panel) && /android:documentLaunchMode=["']always["']/u.test(panel) &&
    /android:excludeFromRecents=["']true["']/u.test(panel) && /android:windowSoftInputMode=["']adjustResize["']/u.test(panel),
    "voice_panel_task_invalid");
  const overlay = activities.find(activity => /android:name=["'](?:dev\.sedes\.local)?\.NativeVoiceOverlayActivity["']/u.test(activity));
  assert(overlay && /android:exported=["']false["']/u.test(overlay) && /android:launchMode=["']singleTask["']/u.test(overlay) &&
    /android:taskAffinity=["'](?:\$\{applicationId\}|dev\.sedes\.local)\.voiceoverlay["']/u.test(overlay) &&
    /android:excludeFromRecents=["']true["']/u.test(overlay), "voice_overlay_setup_task_invalid");
  const call = activities.find(activity => /android:name=["'](?:dev\.sedes\.local)?\.NativeVoiceCallActivity["']/u.test(activity));
  assert(call && /android:exported=["']false["']/u.test(call) && /android:taskAffinity=["']["']/u.test(call) &&
    /android:launchMode=["']singleTask["']/u.test(call) && /android:excludeFromRecents=["']true["']/u.test(call),
    "voice_call_task_invalid");
  const cameraLaunch = activities.find(activity => /android:name=["'](?:dev\.sedes\.local)?\.NativeCameraLaunchActivity["']/u.test(activity));
  assert(cameraLaunch && /android:exported=["']false["']/u.test(cameraLaunch) && /android:taskAffinity=["']["']/u.test(cameraLaunch) &&
    /android:launchMode=["']singleTask["']/u.test(cameraLaunch) && /android:excludeFromRecents=["']true["']/u.test(cameraLaunch),
    "camera_launch_task_invalid");
  const picker = activities.find(activity => /android:name=["'](?:dev\.sedes\.local)?\.NativeVoiceWidgetPickerActivity["']/u.test(activity));
  assert(picker && /android:exported=["']false["']/u.test(picker) && /android:taskAffinity=["']["']/u.test(picker) &&
    /android:launchMode=["']singleInstance["']/u.test(picker) && /android:excludeFromRecents=["']true["']/u.test(picker),
    "voice_widget_picker_task_invalid");
  const receivers = [...manifest.matchAll(/<receiver\b[^>]*>/giu)].map(match => match[0]);
  const widget = receivers.find(receiver => /android:name=["'](?:dev\.sedes\.local)?\.NativeVoiceWidgetProvider["']/u.test(receiver));
  assert(widget && /android:exported=["']false["']/u.test(widget), "voice_widget_receiver_invalid");
  const pip = activities.filter(activity => /android:supportsPictureInPicture=["']true["']/u.test(activity));
  assert(pip.length === 1 && /android:name=["'](?:dev\.sedes\.local)?\.NativeRealtimeCameraActivity["']/u.test(pip[0]) &&
    /android:exported=["']false["']/u.test(pip[0]), "camera_pip_activity_invalid");
  const features = [...manifest.matchAll(/<uses-feature\b[^>]*>/giu)].map(match => match[0]);
  for (const name of ["android.hardware.camera", "android.hardware.camera.any", "android.hardware.camera.autofocus"]) {
    const matches = features.filter(feature => feature.match(/android:name=["']([^"']+)["']/u)?.[1] === name);
    assert(matches.length === 1 && /android:required=["']false["']/u.test(matches[0]), `camera_must_be_optional:${name}`);
  }
  const services = [...manifest.matchAll(/<service\b[^>]*>/giu)].map(match => match[0]);
  assert(services.length === 1, "unexpected_android_service");
  const service = services[0];
  assert(/android:name=["'](?:dev\.sedes\.local)?\.NativeVoiceRuntimeService["']/u.test(service), "native_voice_service_missing");
  assert(/android:exported=["']false["']/u.test(service), "native_voice_service_exported");
  const types = service.match(/android:foregroundServiceType=["']([^"']+)["']/u)?.[1]?.split("|").sort();
  assert(JSON.stringify(types) === JSON.stringify(["camera", "mediaPlayback", "microphone"]), "native_voice_service_types_changed");
}

async function filesBelow(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await filesBelow(target)));
    if (entry.isFile()) files.push(target);
  }
  return files;
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

function hasKey(value, key) {
  if (Array.isArray(value)) return value.some((item) => hasKey(item, key));
  if (!value || typeof value !== "object") return false;
  if (Object.hasOwn(value, key)) return true;
  return Object.values(value).some((item) => hasKey(item, key));
}

function assert(condition, code) {
  if (!condition) throw new Error(code);
}
