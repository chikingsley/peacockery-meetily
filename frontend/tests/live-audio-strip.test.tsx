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

import type { AudioDevice, AudioLevels } from "@/types/voice";

const originalPopover = {
  ...(await import("../src/components/ui/popover")),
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

const recordingState = {
  activeMicName: "Headset Microphone (Jabra Evolve2 65)" as string | null,
  micUnavailable: false,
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

mock.module("../src/contexts/ConfigContext", () => ({
  ...originalConfig,
  useConfig: () => ({ selectedDevices }),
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
  recordingState.micUnavailable = false;
  selectedDevices.micDevice = null;
  selectedDevices.systemDevice = null;
  switchAudioDevicesMock.mockClear();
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
});
