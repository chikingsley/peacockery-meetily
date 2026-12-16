import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import type { ReactNode } from "react";
import { act, create } from "react-test-renderer";
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";

import type {
  AudioDevice,
  AudioLevels,
  MicIsolationPreference,
} from "@/types/voice";

const originalPopover = {
  ...(await import("../src/components/ui/popover")),
};

const originalSwitch = {
  ...(await import("../src/components/ui/switch")),
};

const originalConfig = {
  ...(await import("../src/contexts/ConfigContext")),
};

const originalRecordingState = {
  ...(await import("../src/contexts/RecordingStateContext")),
};

const originalDesktopRuntime = {
  ...(await import("../src/hooks/useDesktopRuntime")),
};

const originalSwitchAudio = {
  ...(await import("../src/hooks/useSwitchAudioDevices")),
};

const originalVoiceService = {
  ...(await import("../src/services/voiceService")),
};

const originalTauriCore = {
  ...(await import("@tauri-apps/api/core")),
};

afterAll(() => {
  mock.module("../src/components/ui/popover", () => originalPopover);
  mock.module("../src/components/ui/switch", () => originalSwitch);
  mock.module("../src/contexts/ConfigContext", () => originalConfig);
  mock.module(
    "../src/contexts/RecordingStateContext",
    () => originalRecordingState
  );
  mock.module("../src/hooks/useDesktopRuntime", () => originalDesktopRuntime);
  mock.module("../src/hooks/useSwitchAudioDevices", () => originalSwitchAudio);
  mock.module("../src/services/voiceService", () => originalVoiceService);
  mock.module("@tauri-apps/api/core", () => originalTauriCore);
});

const sampleDevices: AudioDevice[] = [
  { device_type: "Input", name: "Headset Microphone (Jabra Evolve2 65)" },
  { device_type: "Input", name: "Microphone Array (Realtek)" },
  {
    device_type: "Output",
    label: "All computer audio (recommended)",
    name: "app:system",
  },
  {
    device_type: "Output",
    label: "Google Chrome app audio (Google Voice)",
    name: "app:chrome",
  },
  { device_type: "Output", name: "Speakers (Realtek)" },
];

let levelsListener: ((payload: AudioLevels) => void) | null = null;
let popoverOpenProp = false;
let popoverOnOpenChange: ((open: boolean) => void) | undefined;

const switchAudioDevicesMock = mock(async () => null);

const saveMicIsolationPrefMock = mock(
  async (_pref: MicIsolationPreference) => {}
);

const setRecordingMicIsolationMock = mock(async (enabled: boolean | null) => ({
  active: enabled ?? true,
  expected_active: enabled ?? true,
  override_enabled: enabled,
}));

let micIsolationPref: MicIsolationPreference = "auto";

const recordingState = {
  activeMicName: "Headset Microphone (Jabra Evolve2 65)" as string | null,
  activeSystemName: "app:system" as string | null,
  micIsolationActive: true,
  micIsolationExpectedActive: true,
  micIsolationOverride: null as boolean | null,
  micUnavailable: false,
  systemUnavailable: false,
};

const selectedDevices = {
  micDevice: null as string | null,
  systemDevice: null as string | null,
};

mock.module("@tauri-apps/api/core", () => ({
  ...originalTauriCore,
  isTauri: () => true,
}));

mock.module("../src/components/ui/popover", () => ({
  ...originalPopover,
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
  }) => {
    popoverOpenProp = Boolean(open);
    popoverOnOpenChange = onOpenChange;

    return <div data-testid="popover-root">{children}</div>;
  },
  PopoverTrigger: ({ children }: { children: ReactNode }) => (
    <div data-testid="popover-trigger">{children}</div>
  ),
  PopoverContent: ({ children }: { children: ReactNode }) =>
    popoverOpenProp ? (
      <div data-testid="popover-content">{children}</div>
    ) : null,
}));

mock.module("../src/components/ui/switch", () => ({
  ...originalSwitch,
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    "aria-label": ariaLabel,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    "aria-label"?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
}));

mock.module("../src/contexts/ConfigContext", () => ({
  ...originalConfig,
  useConfig: () => ({
    micIsolationPref,
    saveMicIsolationPref: saveMicIsolationPrefMock,
    selectedDevices,
  }),
}));

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => recordingState,
}));

mock.module("../src/hooks/useDesktopRuntime", () => ({
  ...originalDesktopRuntime,
  useDesktopRuntime: () => true,
}));

mock.module("../src/hooks/useSwitchAudioDevices", () => ({
  ...originalSwitchAudio,
  useSwitchAudioDevices: () => ({
    switchAudioDevices: switchAudioDevicesMock,
    switching: false,
  }),
}));

mock.module("../src/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    getAudioDevices: async () => sampleDevices,
    onAudioLevels: async (cb: (payload: AudioLevels) => void) => {
      levelsListener = cb;

      return () => {};
    },
    setRecordingMicIsolation: setRecordingMicIsolationMock,
  },
}));

const { LiveAudioStrip } = await import("../src/components/LiveAudioStrip");

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  levelsListener = null;
  popoverOpenProp = false;
  popoverOnOpenChange = undefined;
  recordingState.activeMicName = "Headset Microphone (Jabra Evolve2 65)";
  recordingState.activeSystemName = "app:system";
  recordingState.micIsolationActive = true;
  recordingState.micIsolationExpectedActive = true;
  recordingState.micIsolationOverride = null;
  recordingState.micUnavailable = false;
  recordingState.systemUnavailable = false;
  micIsolationPref = "auto";
  selectedDevices.micDevice = null;
  selectedDevices.systemDevice = null;
  switchAudioDevicesMock.mockClear();
  saveMicIsolationPrefMock.mockClear();
  setRecordingMicIsolationMock.mockClear();
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
});

describe("LiveAudioStrip (Concept B)", () => {
  test("shows compact active mic and system labels and switches live inside the popover", async () => {
    await act(async () => {
      renderer = create(<LiveAudioStrip isRecording isPaused={false} />);
    });

    const root = renderer!.root;
    expect(textOf(root)).toContain("Jabra Evolve2 65");
    expect(textOf(root)).toContain("All audio");

    await act(async () => {
      popoverOnOpenChange?.(true);
    });

    const content = root.findByProps({ "data-testid": "popover-content" });
    expect(textOf(content)).toContain("Active: Jabra Evolve2 65");
    expect(textOf(content)).toContain("Google Chrome app audio (Google Voice)");

    const chromeBtn = content
      .findAllByType("button")
      .find((b) => textOf(b).includes("Google Chrome app audio"));

    expect(chromeBtn).toBeDefined();

    await act(async () => {
      chromeBtn!.props.onClick();
    });

    expect(switchAudioDevicesMock).toHaveBeenCalledWith(
      { micDevice: null, systemDevice: "app:chrome (output)" },
      sampleDevices
    );
  });

  test("shows 1-click Switch to Chrome action inside popover when system audio is silent past threshold", async () => {
    await act(async () => {
      renderer = create(<LiveAudioStrip isRecording isPaused={false} />);
    });

    await act(async () => {
      popoverOnOpenChange?.(true);
    });

    act(() => {
      levelsListener?.({ mic: 0.4, system: 0, system_silent_seconds: 35.2 });
    });

    const content = renderer!.root.findByProps({
      "data-testid": "popover-content",
    });

    expect(textOf(content)).toContain("No call audio for 35s");

    const quickFix = content
      .findAllByType("button")
      .find((b) => textOf(b) === "Switch to Chrome");

    expect(quickFix).toBeDefined();

    await act(async () => {
      quickFix!.props.onClick();
    });

    expect(switchAudioDevicesMock).toHaveBeenCalledWith(
      { micDevice: null, systemDevice: "app:chrome (output)" },
      sampleDevices
    );
  });

  test("shows No mic error state when mic is unavailable", async () => {
    recordingState.activeMicName = null;
    recordingState.micUnavailable = true;

    await act(async () => {
      renderer = create(<LiveAudioStrip isRecording isPaused={false} />);
    });

    expect(textOf(renderer!.root)).toContain("No mic");
  });

  test("toggles voice isolation live during a recording and resets override to auto", async () => {
    await act(async () => {
      renderer = create(<LiveAudioStrip isRecording isPaused={false} />);
    });

    await act(async () => {
      popoverOnOpenChange?.(true);
    });

    const content = renderer!.root.findByProps({
      "data-testid": "popover-content",
    });

    expect(textOf(content)).toContain("Auto · Isolated for headset");

    const toggle = content.findByProps({
      "aria-label": "Voice isolation",
      role: "switch",
    });

    await act(async () => {
      toggle.props.onClick();
    });

    expect(setRecordingMicIsolationMock).toHaveBeenCalledWith(false);

    recordingState.micIsolationActive = false;
    recordingState.micIsolationOverride = false;

    await act(async () => {
      renderer!.update(<LiveAudioStrip isRecording isPaused={false} />);
    });

    const resetBtn = content
      .findAllByType("button")
      .find((b) => textOf(b) === "Reset");

    expect(resetBtn).toBeDefined();

    await act(async () => {
      resetBtn!.props.onClick();
    });

    expect(setRecordingMicIsolationMock).toHaveBeenCalledWith(null);
  });

  test("saves Auto / On / Off voice isolation preference while idle", async () => {
    recordingState.activeMicName = null;

    await act(async () => {
      renderer = create(
        <LiveAudioStrip isRecording={false} isPaused={false} />
      );
    });

    await act(async () => {
      popoverOnOpenChange?.(true);
    });

    const content = renderer!.root.findByProps({
      "data-testid": "popover-content",
    });

    const offBtn = content
      .findAllByType("button")
      .find((b) => textOf(b) === "Off");

    expect(offBtn).toBeDefined();

    await act(async () => {
      offBtn!.props.onClick();
    });

    expect(saveMicIsolationPrefMock).toHaveBeenCalledWith("off");
  });

  test("renders authoritative live activeSystemName after failed Chrome switch rollback and unavailable state when null", async () => {
    // HIGH 4 regression test:
    // Start recording on `app:system`, attempt switch to Chrome that fails and rolls back to
    // `app:system` (even if `selectedDevices.systemDevice` held a stale `app:chrome` selection).
    // LiveAudioStrip MUST display "All computer audio (recommended)" / "All audio" (NEVER "Chrome")!
    recordingState.activeSystemName = "app:system";
    recordingState.systemUnavailable = false;
    selectedDevices.systemDevice = "app:chrome (output)";

    switchAudioDevicesMock.mockImplementationOnce(async () => {
      // Simulate backend rollback emitting `system-device-changed` with `"app:system"` on failure.
      recordingState.activeSystemName = "app:system";
      recordingState.systemUnavailable = false;

      return null;
    });

    await act(async () => {
      renderer = create(<LiveAudioStrip isRecording isPaused={false} />);
    });

    await act(async () => {
      popoverOnOpenChange?.(true);
    });

    const content = renderer!.root.findByProps({
      "data-testid": "popover-content",
    });

    const chromeBtn = content
      .findAllByType("button")
      .find((b) => textOf(b).includes("Google Chrome app audio"));

    expect(chromeBtn).toBeDefined();

    await act(async () => {
      await chromeBtn!.props.onClick();
    });

    await act(async () => {
      renderer!.update(<LiveAudioStrip isRecording isPaused={false} />);
    });

    const trigger = renderer!.root.findByProps({
      "data-testid": "popover-trigger",
    });

    expect(textOf(trigger)).toContain("All audio");
    expect(textOf(trigger)).not.toContain("Chrome");

    const systemSpan = trigger
      .findAllByType("span")
      .find((s) => String(s.props.title ?? "").startsWith("System audio:"));

    expect(systemSpan?.props.title).toContain(
      "All computer audio (recommended)"
    );
    expect(systemSpan?.props.title).not.toContain("Chrome");

    const updatedContent = renderer!.root.findByProps({
      "data-testid": "popover-content",
    });

    const allSystemBtn = updatedContent
      .findAllByType("button")
      .find((b) => textOf(b).includes("All computer audio (recommended)"));

    const updatedChromeBtn = updatedContent
      .findAllByType("button")
      .find((b) => textOf(b).includes("Google Chrome app audio"));

    expect(allSystemBtn?.props["aria-pressed"]).toBe(true);
    expect(updatedChromeBtn?.props["aria-pressed"]).toBe(false);

    // Now simulate system audio unavailable (`activeSystemName = null`, e.g. double failure / exhaustion).
    recordingState.activeSystemName = null;
    recordingState.systemUnavailable = true;

    await act(async () => {
      renderer!.update(<LiveAudioStrip isRecording isPaused={false} />);
    });

    expect(textOf(trigger)).toContain("No system audio");
    expect(textOf(trigger)).not.toContain("Chrome");

    const unavailableContent = renderer!.root.findByProps({
      "data-testid": "popover-content",
    });

    expect(textOf(unavailableContent)).toContain("System audio unavailable");

    const unavailableAllBtn = unavailableContent
      .findAllByType("button")
      .find((b) => textOf(b).includes("All computer audio (recommended)"));

    const unavailableChromeBtn = unavailableContent
      .findAllByType("button")
      .find((b) => textOf(b).includes("Google Chrome app audio"));

    expect(unavailableAllBtn?.props["aria-pressed"]).toBe(false);
    expect(unavailableChromeBtn?.props["aria-pressed"]).toBe(false);
  });
});
