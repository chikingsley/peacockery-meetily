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

import type {
  MicIsolationPreference,
  RecordingPreferences,
} from "@/types/voice";

const originalVoiceService = { ...(await import("@/services/voiceService")) };

let backendPrefs: RecordingPreferences = {
  mic_isolation: "auto",
  preferred_mic_device: "Room Mic (input)",
  preferred_system_device: null,
  save_folder: "/recordings/team",
};

let releaseIsolationSave: (() => void) | null = null;
let isolationSaveStarted: (() => void) | null = null;

const getRecordingPreferencesMock = mock(async () => ({ ...backendPrefs }));

const setRecordingPreferencesMock = mock(
  async (prefs: RecordingPreferences) => {
    backendPrefs = { ...prefs };
  }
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

    return { ...backendPrefs };
  }
);

const setMicIsolationPreferenceMock = mock(
  async (
    micIsolation: MicIsolationPreference
  ): Promise<RecordingPreferences> => {
    isolationSaveStarted?.();
    await new Promise<void>((resolve) => {
      releaseIsolationSave = resolve;
    });
    // Atomic backend merge: reads latest committed preferences under LIFECYCLE_LOCK and merges
    // ONLY `mic_isolation`.
    backendPrefs = {
      ...backendPrefs,
      mic_isolation: micIsolation,
    };

    return { ...backendPrefs };
  }
);

const getSettingsMock = mock(async () => null);
const getKeyStatusMock = mock(async () => null);
const listModelsMock = mock(async () => null);
const onVoiceSettingsUpdatedMock = mock(async () => () => {});

afterAll(() => {
  mock.module("@/services/voiceService", () => originalVoiceService);
});

mock.module("@/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    getKeyStatus: getKeyStatusMock,
    getRecordingPreferences: getRecordingPreferencesMock,
    getSettings: getSettingsMock,
    listModels: listModelsMock,
    onVoiceSettingsUpdated: onVoiceSettingsUpdatedMock,
    setMicIsolationPreference: setMicIsolationPreferenceMock,
    setPreferredAudioDevices: setPreferredAudioDevicesMock,
    setRecordingPreferences: setRecordingPreferencesMock,
  },
}));

const { ConfigProvider, useConfig } = await import("./ConfigContext");

describe("ConfigContext saveMicIsolationPref (M2 regression)", () => {
  let renderer: ReactTestRenderer | null = null;
  let configApi: ReturnType<typeof useConfig> | null = null;

  function Harness() {
    configApi = useConfig();

    return null;
  }

  beforeEach(() => {
    backendPrefs = {
      mic_isolation: "auto",
      preferred_mic_device: "Room Mic (input)",
      preferred_system_device: null,
      save_folder: "/recordings/team",
    };
    releaseIsolationSave = null;
    isolationSaveStarted = null;
    configApi = null;
    getRecordingPreferencesMock.mockClear();
    setRecordingPreferencesMock.mockClear();
    setPreferredAudioDevicesMock.mockClear();
    setMicIsolationPreferenceMock.mockClear();
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  test("M2: delayed isolation save preserves newer USB + Chrome device selections without calling setRecordingPreferences", async () => {
    await act(async () => {
      renderer = create(
        <ConfigProvider>
          <Harness />
        </ConfigProvider>
      );
      await Promise.resolve();
    });

    expect(configApi?.micIsolationPref).toBe("auto");

    const started = new Promise<void>((resolve) => {
      isolationSaveStarted = resolve;
    });

    // 1. Start (and delay) an isolation save to `"on"`.
    const isoSavePromise = configApi?.saveMicIsolationPref("on");
    await started;

    // 2. While the isolation save is in flight, persist newer `USB` + `Chrome` devices via
    //    `setPreferredAudioDevices`.
    await setPreferredAudioDevicesMock("USB (input)", "app:chrome (output)");

    // 3. Complete the delayed isolation save.
    await act(async () => {
      releaseIsolationSave?.();
      await isoSavePromise;
    });

    expect(setMicIsolationPreferenceMock).toHaveBeenCalledTimes(1);
    expect(setMicIsolationPreferenceMock).toHaveBeenCalledWith("on");
    expect(setRecordingPreferencesMock).toHaveBeenCalledTimes(0);
    expect(backendPrefs).toEqual({
      mic_isolation: "on",
      preferred_mic_device: "USB (input)",
      preferred_system_device: "app:chrome (output)",
      save_folder: "/recordings/team",
    });
    expect(configApi?.micIsolationPref).toBe("on");
  });
});
