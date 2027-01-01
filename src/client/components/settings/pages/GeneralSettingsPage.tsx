import { DesktopSettings } from "../../../desktop/DesktopSettings.js";
import { DefaultThreadSetting } from "../DefaultThreadSetting.js";
import type { ApplicationClientStore } from "../../../stores/ApplicationClientStore.js";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ActivityDetailMode } from "../../../../shared/protocol/conversation.js";
import {
  getActivityDetail,
  getClickNamesToFilter,
  getHistoryPageSize,
  getRightOptionFocusesComposer,
  getSeekOnSubmit,
  HISTORY_PAGE_SIZE_OPTIONS,
  setActivityDetail,
  setClickNamesToFilter,
  setHistoryPageSize,
  setRightOptionFocusesComposer,
  setSeekOnSubmit,
  subscribeActivityDetail,
  subscribeClickNamesToFilter,
  subscribeHistoryPageSize,
  subscribeRightOptionFocusesComposer,
  subscribeSeekOnSubmit,
} from "../../../app/settings.js";
import { Button } from "@client/components/ui/button";
import { Callout } from "@client/components/ui/callout";
import { NativeSelect } from "@client/components/ui/native-select";
import { Tag } from "@client/components/ui/tag";
import { SettingsField, SwitchField } from "../SettingsField.js";
import { SettingsPage } from "../SettingsPage.js";
import { SettingsSection } from "../SettingsSection.js";
import { useAccountPreferences, type ApplicationPreferenceControls } from "../use-account-preferences.js";

/** Device-local behavior and account-wide application preferences. */
export function GeneralSettingsPage({
  applicationPreferences,
  applicationStore,
}: {
  readonly applicationStore?: ApplicationClientStore;
  readonly applicationPreferences?: ApplicationPreferenceControls;
}): React.JSX.Element {
  const account = useAccountPreferences(applicationPreferences);
  const clickNamesToFilter = useSyncExternalStore(
    subscribeClickNamesToFilter,
    getClickNamesToFilter,
  );
  const [activityDetail, setActivityDetailState] =
    useState<ActivityDetailMode>(getActivityDetail);
  const [historyPageSize, setHistoryPageSizeState] = useState(getHistoryPageSize);
  const [seekOnSubmit, setSeekOnSubmitState] = useState(getSeekOnSubmit);
  const [rightOptionFocusesComposer, setRightOptionFocusesComposerState] =
    useState(getRightOptionFocusesComposer);
  useEffect(() => subscribeSeekOnSubmit(setSeekOnSubmitState), []);
  useEffect(
    () => subscribeRightOptionFocusesComposer(setRightOptionFocusesComposerState),
    [],
  );
  useEffect(() => subscribeHistoryPageSize(setHistoryPageSizeState), []);
  useEffect(() => subscribeActivityDetail(setActivityDetailState), []);
  return (
    <SettingsPage
      title="General"
      description="Preferences for this browser, unless a setting names another scope. Changes apply as you make them."
    >
      {applicationStore ? <DefaultThreadSetting store={applicationStore} /> : null}
      <DesktopSettings />
      <SettingsSection title="Workspace" card>
        <SwitchField
          id="setting-click-names-to-filter"
          label="Click project and environment names to filter"
          description="Make project and environment names on sidebar thread cards clickable. Click or tap a name to filter the thread list."
          checked={clickNamesToFilter}
          onCheckedChange={setClickNamesToFilter}
        />
        {applicationPreferences ? (
          <SwitchField
            id="setting-show-delegated-unread"
            label={<>Show unread replies from helpers <Tag>Account</Tag></>}
            description="Count successful replies from threads that agents create or fork. Failures, questions and reminders still appear when this is off."
            checked={account.preferences?.showDelegatedUnread ?? false}
            disabled={!account.preferences || account.saving}
            onCheckedChange={(showDelegatedUnread) =>
              account.update({ showDelegatedUnread })
            }
          />
        ) : null}
      </SettingsSection>
      {applicationPreferences ? (
        <SettingsSection title="Error recovery" card>
          <SwitchField
            id="setting-auto-retry-model-failures"
            label="Automatically retry failed model requests"
            description="Retry once after a short delay. Applies to all backends and servers."
            checked={account.preferences?.autoRetryModelFailures ?? false}
            disabled={!account.preferences || account.saving}
            switchProps={{ "data-testid": "auto-retry-model-failures-toggle" }}
            onCheckedChange={(autoRetryModelFailures) =>
              account.update({ autoRetryModelFailures })
            }
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title="Conversation" card>
        <SettingsField
          id="setting-activity-detail"
          label="Activity detail"
          description="Summaries show activity counts, status, elapsed time, and explicit provider reasoning summaries when available. The server omits detailed reasoning, tool inputs, and tool output before sending the conversation to this browser, reducing transfer size."
        >
          <NativeSelect
            data-testid="activity-detail-setting"
            value={activityDetail}
            onChange={(event) => {
              const next = event.target.value as ActivityDetailMode;
              setActivityDetailState(next);
              setActivityDetail(next);
            }}
          >
            <option value="full">Detailed activity</option>
            <option value="summary">Activity summaries</option>
          </NativeSelect>
        </SettingsField>
        <SettingsField
          id="setting-history-page-size"
          label="Earlier messages"
          description="Number of earlier conversation turns loaded at a time on this browser."
        >
          <NativeSelect
            data-testid="history-page-size-setting"
            value={historyPageSize}
            onChange={(event) =>
              setHistoryPageSize(
                Number(event.target.value) as 5 | 10 | 25 | 50 | 100,
              )
            }
          >
            {HISTORY_PAGE_SIZE_OPTIONS.map((turns) => (
              <option value={turns} key={turns}>
                {turns} turns
              </option>
            ))}
          </NativeSelect>
        </SettingsField>
        <SwitchField
          id="setting-seek-on-submit"
          label="Seek on send"
          description="After you send a message, it stays pinned at the top while the reply streams. The reserved space remains until you scroll the last message to the composer or send again."
          checked={seekOnSubmit}
          onCheckedChange={(next) => {
            setSeekOnSubmitState(next);
            setSeekOnSubmit(next);
          }}
          switchProps={{ "data-testid": "seek-on-submit-toggle" }}
        />
      </SettingsSection>
      <SettingsSection title="Composer" card>
        {applicationPreferences ? (
          <SwitchField
            id="setting-show-openai-composer-skills"
            label={
              <>Show OpenAI skills in composer <Tag>Account</Tag></>
            }
            description="Show OpenAI Templates, Sites, and Visualize skills across every Codex connection for this account."
            checked={account.preferences?.showOpenAIComposerSkills ?? false}
            disabled={!account.preferences || account.saving}
            switchProps={{ "data-testid": "show-openai-composer-skills-toggle" }}
            onCheckedChange={(showOpenAIComposerSkills) =>
              account.update({ showOpenAIComposerSkills })
            }
          />
        ) : null}
        <SwitchField
          id="setting-right-option-focuses-composer"
          label="Right Option focuses composer"
          description="Press the physical right Option or Alt key to focus the chat composer before dictation. Off by default because right Alt types AltGr characters on some keyboard layouts."
          checked={rightOptionFocusesComposer}
          onCheckedChange={(next) => {
            setRightOptionFocusesComposerState(next);
            setRightOptionFocusesComposer(next);
          }}
          switchProps={{ "data-testid": "right-option-focuses-composer-toggle" }}
        />
      </SettingsSection>
      {account.error ? (
        <Callout
          tone="danger"
          role="alert"
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void account.load()}
            >
              Retry
            </Button>
          }
        >
          {account.error}
        </Callout>
      ) : null}
    </SettingsPage>
  );
}
