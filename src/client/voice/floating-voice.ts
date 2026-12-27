import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { useEffect, useRef, useState } from "react";
import { useKeepSharingWithScreenOff, useRealtimeVideo, useTapFloatingIconToRecord } from "./voice-bar-preference.js";

type Visibility = { visible: boolean };
interface FloatingVoicePlugin {
  configure(options: { video: boolean; keepSharingWithScreenOff: boolean; showCallCost: boolean; tapToRecord: boolean }): Promise<Visibility>;
  addListener(event: "visibilityChanged", listener: (state: Visibility) => void): Promise<PluginListenerHandle>;
  addListener(event: "openControls", listener: () => void): Promise<PluginListenerHandle>;
}
const floatingVoice = registerPlugin<FloatingVoicePlugin>("FloatingVoice");

/** Native owns whether the bar or icon is on screen, independently of the in-app display preference. */
export function useFloatingVoice(android: boolean, showCallCost: boolean, openControls: () => void): boolean {
  const enabled = android && Capacitor.isPluginAvailable("FloatingVoice");
  const [video] = useRealtimeVideo();
  const [keepSharingWithScreenOff] = useKeepSharingWithScreenOff();
  const [tapToRecord] = useTapFloatingIconToRecord();
  const [visible, setVisible] = useState(false);
  const revision = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const visibility = floatingVoice.addListener("visibilityChanged", state => {
      if (!alive) return;
      ++revision.current;
      setVisible(state.visible === true);
    }).catch(() => undefined);
    const controls = floatingVoice.addListener("openControls", () => {
      if (alive) openControls();
    }).catch(() => undefined);
    return () => {
      alive = false;
      for (const listener of [visibility, controls]) void listener.then(handle => handle?.remove()).catch(() => undefined);
    };
  }, [enabled, openControls]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const configure = async () => {
      if (!alive) return;
      const request = ++revision.current;
      let present = false;
      try {
        present = (await floatingVoice.configure({ video, keepSharingWithScreenOff, showCallCost, tapToRecord })).visible === true;
      } catch { /* Keep the in-app controls available when native visibility is unknown. */ }
      // A new request or an actual window change takes precedence over this snapshot.
      if (alive && request === revision.current) setVisible(present);
    };
    void configure();
    const resume = CapacitorApp.addListener("resume", configure).catch(() => undefined);
    return () => {
      alive = false;
      void resume.then(handle => handle?.remove()).catch(() => undefined);
    };
  }, [enabled, video, keepSharingWithScreenOff, showCallCost, tapToRecord]);

  return enabled && visible;
}
