import { AuthenticationSettings } from "../authentication/AuthenticationSettings.js";
import { NotificationSettingsPage } from "./NotificationSettingsPage.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft } from "lucide-react";
import { Button } from "@client/components/ui/button";
import { navigate, navigateUp, settingsPath, useRoute } from "../app/router.js";
import { isSettingsResourcePage, type SettingsPage } from "../app/settings-route.js";
import { SidebarNavTrigger } from "./SidebarNavTrigger.js";
import { ToolClientsSettingsPage } from "./tool-clients/ToolClientsSettingsPage.js";
import { CannedPromptsSettingsPage } from "./CannedPromptsSettingsPage.js";
import { ElectronConnectionSettings } from "./ElectronConnectionSettings.js";
import { ExecutionSettings, isExecutionPage } from "./execution-settings/ExecutionSettings.js";
import { ToolPoliciesSettingsPage } from "./tool-policies/ToolPoliciesSettingsPage.js";
import { AgentsSettingsPage } from "./agents/AgentsView.js";
import { ProjectsSettingsPage } from "./execution-settings/ProjectsSettingsPage.js";
import { EntityList, EntityRow } from "./settings/EntityList.js";
import { SettingsBackSlotContext, SettingsPage as SettingsPageLayout } from "./settings/SettingsPage.js";
import { SettingsSection } from "./settings/SettingsSection.js";
import { isPlainClick, openSettingsEntry } from "./settings/SettingsNav.js";
import {
  groupSettingsEntries,
  type SettingsPageEntry,
} from "./settings/settings-pages.js";
import { useSettingsPages, type SettingsSources } from "./settings/use-settings-pages.js";
import {
  installSettingsPageReselectListener,
  readLastSettingsPage,
  rememberSettingsPage,
  settingsLandingRedirect,
  useSettingsNavInSidebar,
} from "./settings/settings-navigation.js";
import { useSettingsEscape } from "./settings/settings-escape.js";
import { AppearanceSettingsPage } from "./settings/pages/AppearanceSettingsPage.js";
import { DiagnosticsSettingsPage } from "./settings/pages/DiagnosticsSettingsPage.js";
import { GeneralSettingsPage } from "./settings/pages/GeneralSettingsPage.js";
import { MobileSettingsPage } from "./settings/pages/MobileSettingsPage.js";
import { ServerSettingsPage } from "./settings/pages/ServerSettingsPage.js";
import { TerminalSettingsPage } from "./settings/pages/TerminalSettingsPage.js";
import { useNativeVoice } from "../voice/VoiceProvider.js";
import { ResetThreadPlayback } from "../voice/ResetThreadPlayback.js";
import { VoiceSettingsPage } from "../voice/VoiceSettingsPage.js";

/**
 * Routed settings surface. Preference ownership remains with each existing
 * store. With the desktop sidebar visible, the category nav lives in the
 * sidebar slot (ApplicationShell) and `/settings` opens a page; otherwise
 * `/settings` is the grouped list and each page links back to it.
 */
export function SettingsView({
  page,
  onReturn,
  returnLabel = "Back to workspace",
  ...sources
}: SettingsSources & {
  page?: SettingsPage;
  onReturn: () => void;
  returnLabel?: string;
}): React.JSX.Element {
  const {
    applicationStore,
    serverSettings,
    applicationPreferences,
    cannedPrompts,
    notifications,
    toolClients,
    electronConnectionSettings,
    configuration,
  } = sources;
  const pages = useSettingsPages(sources);
  const voice = useNativeVoice();
  const navInSidebar = useSettingsNavInSidebar();
  const route = useRoute();
  // Escape goes up a level, to the same places as the "‹" links and the return control.
  useSettingsEscape({ location: route.name === "settings" ? route : { page }, navInSidebar, onReturn });
  const content = useRef<HTMLElement>(null);
  const [backSlot, setBackSlot] = useState<HTMLElement | null>(null);
  const available = page === undefined || pages.some(entry => entry.id === page);
  const pageIds = pages.map(entry => entry.id).join(" ");
  useLayoutEffect(() => {
    if (!available) {
      navigate(settingsPath(), { replace: true });
      return;
    }
    if (page !== undefined) return;
    const target = settingsLandingRedirect({
      navInSidebar,
      lastPage: readLastSettingsPage(),
      available: pageIds.split(" ") as SettingsPage[],
    });
    if (target) navigate(settingsPath(target), { replace: true });
  }, [available, page, navInSidebar, pageIds]);
  useEffect(() => {
    if (page !== undefined && available) rememberSettingsPage(page);
  }, [page, available]);
  const focusPageStart = useCallback(() => {
    content.current?.scrollTo?.({ top: 0 });
    const heading = content.current?.querySelector<HTMLElement>("h1, h2, h3");
    if (heading) heading.tabIndex = -1;
    (heading ?? content.current)?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    // Inventory pages (Environments, Backends, Agents) route their own selection, scroll and focus.
    if (!available || isSettingsResourcePage(page)) return;
    if (page !== undefined || !navInSidebar) focusPageStart();
    // Only a page change moves focus; the nav moving in or out does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, available, focusPageStart]);
  // The nav link of the page already shown, at its root, returns it to its
  // start. From one of its entities the link is a route to the list instead.
  useEffect(() => installSettingsPageReselectListener(window, (selected) => {
    if (selected === page) focusPageStart();
  }), [page, focusPageStart]);
  const current = pages.find(entry => entry.id === page);
  const showList = (page === undefined || !available) && !navInSidebar;
  return (
    <main className="settings-view" data-testid="settings-view" data-page={page ?? "home"}
      data-nav={navInSidebar ? "sidebar" : "compact"} aria-label="Settings">
      {navInSidebar ? null : (
        <header className="settings-view-header">
          <SidebarNavTrigger />
          {/* A page's own "‹" link (an entity's list, an editor's entity) renders
              here and stands in for "‹ Settings": one way up, where Escape goes. */}
          <div ref={setBackSlot} className="settings-view-back-slot" />
          {current ? (
            <a className="settings-view-back" href={settingsPath()} data-testid="settings-list-link"
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                // Back through the page (and its entities) to the list when
                // opened from it, so the link and Back walk the same history.
                navigateUp(settingsPath());
              }}>
              <ChevronLeft aria-hidden="true" />Settings
            </a>
          ) : (
            <Button variant="ghost" className="settings-view-back" data-testid="settings-return" onClick={onReturn}>
              <ArrowLeft aria-hidden="true" />{returnLabel}
            </Button>
          )}
        </header>
      )}
      <SettingsBackSlotContext.Provider value={navInSidebar ? null : backSlot}>
        <section ref={content} className="settings-content" tabIndex={-1} aria-label={current?.label ?? "Settings"}>
          {showList ? <SettingsHome pages={pages} onOpen={openSettingsEntry} /> : null}
          {page === "general" ? (
            <GeneralSettingsPage applicationPreferences={applicationPreferences} applicationStore={applicationStore} />
          ) : page === "diagnostics" ? (
            <DiagnosticsSettingsPage applicationStore={applicationStore} />
          ) : page === "appearance" ? (
            <AppearanceSettingsPage />
          ) : page === "prompts" && cannedPrompts ? (
            <CannedPromptsSettingsPage store={cannedPrompts} />
          ) : page === "notifications" && notifications ? (
            <NotificationSettingsPage store={notifications} applicationStore={applicationStore} />
          ) : page === "voice" && voice && applicationStore ? (
            <VoiceSettingsPage store={voice} applicationStore={applicationStore} />
          ) : page === "voice" && applicationStore ? (
            <SettingsPageLayout title="Voice"><SettingsSection title="Thread playback" card>
              <ResetThreadPlayback store={applicationStore.threadPlayback} fallbackFocus={content} showEmpty />
            </SettingsSection></SettingsPageLayout>
          ) : page === "mobile" ? (
            <MobileSettingsPage />
          ) : page === "terminal" ? (
            <TerminalSettingsPage />
          ) : page === "projects" && applicationStore ? (
            <ProjectsSettingsPage store={applicationStore} />
          ) : page === "agents" && applicationStore ? (
            <AgentsSettingsPage applicationStore={applicationStore} />
          ) : page === "tool_policies" && applicationStore ? (
            <ToolPoliciesSettingsPage api={applicationStore.api} />
          ) : page === "tool_clients" && toolClients ? (
            <ToolClientsSettingsPage controls={toolClients} />
          ) : page === "paired_clients" ? (
            <AuthenticationSettings />
          ) : page === "connection" && electronConnectionSettings ? (
            <ElectronConnectionSettings
              controls={electronConnectionSettings}
              onSwitched={onReturn}
            />
          ) : page === "server" && available && serverSettings ? (
            <ServerSettingsPage controls={serverSettings} />
          ) : null}
          {configuration ? <div hidden={!isExecutionPage(page)}>
            <ExecutionSettings controls={configuration} toolPolicyApi={applicationStore?.api} />
          </div> : null}
        </section>
      </SettingsBackSlotContext.Provider>
    </main>
  );
}

/** `/settings` without the sidebar nav: every page by group, with what it holds. */
function SettingsHome({
  pages,
  onOpen,
}: {
  readonly pages: readonly SettingsPageEntry[];
  readonly onOpen: (entry: SettingsPageEntry) => void;
}): React.JSX.Element {
  return (
    <SettingsPageLayout title="Settings" description="Preferences for this device, your account, where agents run, and access.">
      {groupSettingsEntries(pages).map((group) => (
        <SettingsSection key={group.id} title={group.label} card>
          <EntityList>
            {group.entries.map((entry) => {
              const Icon = entry.icon;
              return (
                <EntityRow
                  key={entry.id}
                  data-testid="settings-page"
                  data-page={entry.id}
                  icon={<Icon />}
                  title={entry.label}
                  subtitle={entry.description}
                  href={settingsPath(entry.id)}
                  chevron
                  onSelect={(event) => {
                    if (!isPlainClick(event)) return;
                    event.preventDefault();
                    onOpen(entry);
                  }}
                />
              );
            })}
          </EntityList>
        </SettingsSection>
      ))}
    </SettingsPageLayout>
  );
}
