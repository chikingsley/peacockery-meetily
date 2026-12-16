import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { act, create } from "react-test-renderer";
import type { ReactTestRenderer } from "react-test-renderer";

import type { SelectedDevices } from "@/contexts/ConfigContext";
import type { AudioDevice, RecordingPreferences } from "@/types/voice";

const originalConfig = { ...(await import("@/contexts/ConfigContext")) };

const originalRecordingState = {
  ...(await import("@/contexts/RecordingStateContext")),
};

const originalVoiceService = { ...(await import("@/services/voiceService")) };
const originalSonner = { ...(await import("sonner")) };

afterAll(() => {
  mock.module("@/contexts/ConfigContext", () => originalConfig);
  mock.module("@/contexts/RecordingStateContext", () => originalRecordingState);
  mock.module("@/services/voiceService", () => originalVoiceService);
  mock.module("sonner", () => originalSonner);
});

const sampleDevices: AudioDevice[] = [
  { device_type: "Input", name: "USB Mic" },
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
];

let backendPrefs: RecordingPreferences = {
  mic_isolation: "on",
  preferred_mic_device: null,
  preferred_system_device: null,
  save_folder: "/recordings/cica",
};

let currentSelectedDevices: SelectedDevices = {
  micDevice: null,
  systemDevice: null,
};

interface MockLiveState {
  activeSystemName: string | null;
  isRecording: boolean;
  isStopping: boolean;
}

const liveState: MockLiveState = {
  activeSystemName: "app:system",
  isRecording: false,
  isStopping: false,
};

const setSelectedDevicesMock = mock((next: SelectedDevices) => {
  currentSelectedDevices = next;
});

const setRecordingPreferencesMock = mock(
  async (_prefs: RecordingPreferences) => {}
);

const setPreferredAudioDevicesMock = mock(
  async (
    preferredMicDevice: string | null,
    preferredSystemDevice: string | null
  ): Promise<RecordingPreferences> => {
    backendPrefs = {
      ...backendPrefs,
      preferred_mic_device: preferredMicDevice,
      preferred_system_device: preferredSystemDevice,
    };

    return backendPrefs;
  }
);

const switchRecordingDevicesMock = mock(
  async (_mic: string | null, _sys: string | null) => {}
);

const getRecordingPreferencesMock = mock(async () => backendPrefs);

const toastSuccessMock = mock(() => {});
const toastErrorMock = mock(() => {});

mock.module("@/contexts/ConfigContext", () => ({
  ...originalConfig,
  useConfig: () => ({
    selectedDevices: currentSelectedDevices,
    setSelectedDevices: setSelectedDevicesMock,
  }),
}));

mock.module("@/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => liveState,
}));

mock.module("@/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    getRecordingPreferences: getRecordingPreferencesMock,
    setPreferredAudioDevices: setPreferredAudioDevicesMock,
    setRecordingPreferences: setRecordingPreferencesMock,
    switchRecordingDevices: switchRecordingDevicesMock,
  },
}));

mock.module("sonner", () => ({
  ...originalSonner,
  toast: {
    ...originalSonner.toast,
    error: toastErrorMock,
    success: toastSuccessMock,
  },
}));

const { useSwitchAudioDevices } = await import("./useSwitchAudioDevices");

describe("useSwitchAudioDevices", () => {
  let renderer: ReactTestRenderer | null = null;
  let hookApi: ReturnType<typeof useSwitchAudioDevices> | null = null;

  function Harness() {
    hookApi = useSwitchAudioDevices();

    return null;
  }

  beforeEach(() => {
    backendPrefs = {
      mic_isolation: "on",
      preferred_mic_device: null,
      preferred_system_device: null,
      save_folder: "/recordings/cica",
    };
    currentSelectedDevices = { micDevice: null, systemDevice: null };
    liveState.activeSystemName = "app:system";
    liveState.isRecording = false;
    liveState.isStopping = false;
    hookApi = null;
    setSelectedDevicesMock.mockClear();
    setRecordingPreferencesMock.mockClear();
    setPreferredAudioDevicesMock.mockClear();
    switchRecordingDevicesMock.mockReset();
    switchRecordingDevicesMock.mockImplementation(async () => {});
    getRecordingPreferencesMock.mockClear();
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  test("MEDIUM 6: uses atomic setPreferredAudioDevices and preserves newer mic_isolation='on' even when caller holds stale 'auto' snapshot", async () => {
    await act(async () => {
      renderer = create(<Harness />);
    });

    const stalePrefs: RecordingPreferences = {
      mic_isolation: "auto",
      preferred_mic_device: null,
      preferred_system_device: null,
      save_folder: "/recordings/cica",
    };

    const results: (RecordingPreferences | null)[] = [];

    await act(async () => {
      results.push(
        (await hookApi?.switchAudioDevices(
          {
            micDevice: "USB Mic (input)",
            systemDevice: "app:chrome (output)",
          },
          sampleDevices,
          stalePrefs
        )) ?? null
      );
    });

    expect(setPreferredAudioDevicesMock).toHaveBeenCalledTimes(1);
    expect(setPreferredAudioDevicesMock).toHaveBeenCalledWith(
      "USB Mic (input)",
      "app:chrome (output)"
    );
    expect(setRecordingPreferencesMock).toHaveBeenCalledTimes(0);
    expect(results[0]).toEqual({
      mic_isolation: "on",
      preferred_mic_device: "USB Mic (input)",
      preferred_system_device: "app:chrome (output)",
      save_folder: "/recordings/cica",
    });
    expect(backendPrefs.mic_isolation).toBe("on");
    expect(currentSelectedDevices).toEqual({
      micDevice: "USB Mic (input)",
      systemDevice: "app:chrome (output)",
    });
  });

  test("HIGH 4: failed live Chrome switch does not persist or display Chrome and keeps backend-persisted devices synced", async () => {
    liveState.isRecording = true;
    liveState.activeSystemName = "app:system";

    switchRecordingDevicesMock.mockImplementationOnce(async () => {
      // Backend rolls back to AllSystemAudio (`app:system`) and returns Err.
      liveState.activeSystemName = "app:system";

      throw new Error(
        "Google Chrome is not running - open Google Voice first (restored previous system audio source)"
      );
    });

    await act(async () => {
      renderer = create(<Harness />);
    });

    const results: (RecordingPreferences | null)[] = [];

    await act(async () => {
      results.push(
        (await hookApi?.switchAudioDevices(
          { micDevice: null, systemDevice: "app:chrome (output)" },
          sampleDevices
        )) ?? null
      );
    });

    expect(results[0]).toBeNull();
    expect(switchRecordingDevicesMock).toHaveBeenCalledWith(
      null,
      "app:chrome (output)"
    );
    expect(setPreferredAudioDevicesMock).toHaveBeenCalledTimes(0);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(currentSelectedDevices.systemDevice).toBeNull();
    expect(liveState.activeSystemName).toBe("app:system");
  });
});
