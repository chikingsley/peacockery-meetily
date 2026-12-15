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

import type { MicIsolationPreference } from "@/types/voice";

const originalConfigModule = { ...(await import("@/contexts/ConfigContext")) };
const originalSonnerModule = { ...(await import("sonner")) };

let currentPref: MicIsolationPreference = "auto";

const saveMicIsolationPrefMock = mock(async (next: MicIsolationPreference) => {
  currentPref = next;
});

const toastErrorMock = mock(() => {});

afterAll(() => {
  mock.module("@/contexts/ConfigContext", () => originalConfigModule);
  mock.module("sonner", () => originalSonnerModule);
});

mock.module("@/contexts/ConfigContext", () => ({
  ...originalConfigModule,
  useConfig: () => ({
    micIsolationPref: currentPref,
    saveMicIsolationPref: saveMicIsolationPrefMock,
  }),
}));

mock.module("sonner", () => ({
  ...originalSonnerModule,
  toast: {
    ...originalSonnerModule.toast,
    error: toastErrorMock,
  },
}));

const {
  formatLiveMicIsolationStatus,
  hasLiveMicIsolationMismatch,
  VoiceIsolationSetting,
} = await import("./RecordingTab");

describe("VoiceIsolationSetting rollback status and retry", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    currentPref = "auto";
    saveMicIsolationPrefMock.mockReset();
    saveMicIsolationPrefMock.mockImplementation(
      async (next: MicIsolationPreference) => {
        currentPref = next;
      }
    );
    toastErrorMock.mockReset();
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  test("detects live mismatch for on/off disagreement and liveApplyFailed", () => {
    expect(
      hasLiveMicIsolationMismatch({
        isRecording: true,
        liveApplyFailed: false,
        micIsolationActive: false,
        micIsolationOverride: null,
        micIsolationPref: "on",
      })
    ).toBe(true);

    expect(
      hasLiveMicIsolationMismatch({
        isRecording: true,
        liveApplyFailed: false,
        micIsolationActive: true,
        micIsolationOverride: null,
        micIsolationPref: "off",
      })
    ).toBe(true);

    expect(
      hasLiveMicIsolationMismatch({
        isRecording: true,
        liveApplyFailed: true,
        micIsolationActive: false,
        micIsolationOverride: null,
        micIsolationPref: "auto",
      })
    ).toBe(true);

    expect(
      hasLiveMicIsolationMismatch({
        isRecording: true,
        liveApplyFailed: true,
        micIsolationActive: false,
        micIsolationOverride: false,
        micIsolationPref: "on",
      })
    ).toBe(false);
  });

  test("formats accurate status without false immediate-follow claim or em dashes", () => {
    const mismatchText = formatLiveMicIsolationStatus({
      liveMismatch: true,
      micIsolationActive: false,
      micIsolationOverride: null,
    });

    expect(mismatchText).not.toContain("follows this setting immediately");
    expect(mismatchText).not.toContain("—");
    expect(mismatchText).toContain("could not be applied");
    expect(mismatchText).toContain("retry");

    const syncedText = formatLiveMicIsolationStatus({
      liveMismatch: false,
      micIsolationActive: true,
      micIsolationOverride: null,
    });

    expect(syncedText).toContain("follows this setting immediately");
  });

  test("allows clicking the already-selected option to retry after a live rollback", async () => {
    let shouldFail = true;

    saveMicIsolationPrefMock.mockImplementation(
      async (next: MicIsolationPreference) => {
        currentPref = next;

        if (shouldFail) {
          throw new Error(
            "Saved voice isolation preference for future recordings, but could not switch the active recording"
          );
        }
      }
    );

    const onSaved = mock(() => {});
    const onSyncPreferences = mock(() => {});

    await act(async () => {
      renderer = create(
        <VoiceIsolationSetting
          isRecording
          micIsolationActive={false}
          micIsolationOverride={null}
          disabled={false}
          onSaved={onSaved}
          onSyncPreferences={onSyncPreferences}
        />
      );
    });

    const getButtons = () => renderer?.root.findAllByType("button") ?? [];

    const getStatusText = () =>
      renderer?.root.findByProps({ role: "status" }).children.join("") ?? "";

    // Click "Always on" -> preference saves as "on", live stream rolls back to open-room (active=false).
    await act(async () => {
      await getButtons()[1]?.props.onClick();
    });

    // Re-render with updated context pref ("on") while active recording remains rolled back (false).
    await act(async () => {
      renderer?.update(
        <VoiceIsolationSetting
          isRecording
          micIsolationActive={false}
          micIsolationOverride={null}
          disabled={false}
          onSaved={onSaved}
          onSyncPreferences={onSyncPreferences}
        />
      );
    });

    expect(saveMicIsolationPrefMock).toHaveBeenCalledTimes(1);
    expect(onSyncPreferences).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(getStatusText()).not.toContain("follows this setting immediately");
    expect(getStatusText()).toContain("retry");

    // Clicking the already-selected "Always on" option MUST retry live apply instead of returning early!
    shouldFail = false;
    await act(async () => {
      await getButtons()[1]?.props.onClick();
    });

    await act(async () => {
      renderer?.update(
        <VoiceIsolationSetting
          isRecording
          micIsolationActive
          micIsolationOverride={null}
          disabled={false}
          onSaved={onSaved}
          onSyncPreferences={onSyncPreferences}
        />
      );
    });

    expect(saveMicIsolationPrefMock).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledWith("on");
    expect(getStatusText()).toContain("follows this setting immediately");
  });
});
