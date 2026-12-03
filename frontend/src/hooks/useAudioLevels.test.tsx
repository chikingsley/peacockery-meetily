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

import type { AudioLevels } from "@/types/voice";

const originalVoiceModule = { ...(await import("@/services/voiceService")) };

let levelsListener: ((payload: AudioLevels) => void) | null = null;
const unlistenMock = mock(() => {});

afterAll(() => {
  mock.module("@/services/voiceService", () => originalVoiceModule);
});

mock.module("@/services/voiceService", () => ({
  ...originalVoiceModule,
  voiceService: {
    ...originalVoiceModule.voiceService,
    onAudioLevels: async (listener: (payload: AudioLevels) => void) => {
      levelsListener = listener;

      return unlistenMock;
    },
  },
}));

const { nextSystemSilenceSeconds, useAudioLevels, useSystemSilenceSeconds } =
  await import("./useAudioLevels");

interface DocStub {
  hidden: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  dispatchVisibility: (hidden: boolean) => void;
}

function installDocumentStub(initialHidden = false) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "document"
  );

  const listeners = new Set<() => void>();

  const stub: DocStub = {
    hidden: initialHidden,
    addEventListener: (type, listener) => {
      if (type === "visibilitychange") {
        listeners.add(listener);
      }
    },
    removeEventListener: (type, listener) => {
      if (type === "visibilitychange") {
        listeners.delete(listener);
      }
    },
    dispatchVisibility: (hidden) => {
      stub.hidden = hidden;

      for (const listener of listeners) {
        listener();
      }
    },
  };

  Object.defineProperty(globalThis, "document", {
    value: stub,
    configurable: true,
    writable: true,
  });

  return {
    stub,
    restore: () => {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, "document", prevDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
    },
  };
}

describe("nextSystemSilenceSeconds", () => {
  test("returns 0 while system audio is active or within grace window", () => {
    expect(
      nextSystemSilenceSeconds({
        mic: 0.5,
        system: 0.2,
        system_silent_seconds: 0,
      })
    ).toBe(0);
    expect(
      nextSystemSilenceSeconds({
        mic: 0.5,
        system: 0,
        system_silent_seconds: 30,
      })
    ).toBe(0);
  });

  test("returns rounded seconds once system silence exceeds threshold", () => {
    expect(
      nextSystemSilenceSeconds({
        mic: 0.5,
        system: 0,
        system_silent_seconds: 30.6,
      })
    ).toBe(31);
  });
});

describe("useAudioLevels & useSystemSilenceSeconds", () => {
  let restoreDoc: (() => void) | null = null;
  let docStub: DocStub;
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    levelsListener = null;
    unlistenMock.mockClear();
    const installed = installDocumentStub(false);

    docStub = installed.stub;
    restoreDoc = installed.restore;
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }

    restoreDoc?.();
    restoreDoc = null;
  });

  test("useAudioLevels ignores ticks when document.hidden is true and resumes when visible", async () => {
    interface LevelsBox {
      current: AudioLevels | null;
    }

    const latest: LevelsBox = { current: null };

    function Probe() {
      latest.current = useAudioLevels(true);

      return null;
    }

    await act(async () => {
      renderer = create(<Probe />);
    });
    expect(levelsListener).not.toBeNull();

    act(() => {
      levelsListener?.({ mic: 0.4, system: 0.2, system_silent_seconds: 0 });
    });
    expect(latest.current).toEqual({
      mic: 0.4,
      system: 0.2,
      system_silent_seconds: 0,
    });

    act(() => {
      docStub.dispatchVisibility(true);
    });
    expect(latest.current).toEqual({
      mic: 0,
      system: 0,
      system_silent_seconds: 0,
    });

    act(() => {
      levelsListener?.({ mic: 0.9, system: 0.8, system_silent_seconds: 0 });
    });
    expect(latest.current).toEqual({
      mic: 0,
      system: 0,
      system_silent_seconds: 0,
    });

    act(() => {
      docStub.dispatchVisibility(false);
      levelsListener?.({ mic: 0.7, system: 0.1, system_silent_seconds: 0 });
    });
    expect(latest.current).toEqual({
      mic: 0.7,
      system: 0.1,
      system_silent_seconds: 0,
    });
  });

  test("useSystemSilenceSeconds does not re-render when levels change below threshold or within the same second", async () => {
    let renders = 0;
    let latestSeconds = -1;

    function Probe() {
      renders += 1;
      latestSeconds = useSystemSilenceSeconds(true);

      return null;
    }

    await act(async () => {
      renderer = create(<Probe />);
    });
    const initialRenders = renders;

    act(() => {
      levelsListener?.({ mic: 0.2, system: 0.3, system_silent_seconds: 0 });
      levelsListener?.({ mic: 0.8, system: 0.6, system_silent_seconds: 12.4 });
      levelsListener?.({ mic: 0.1, system: 0, system_silent_seconds: 29.9 });
    });
    expect(latestSeconds).toBe(0);
    expect(renders).toBe(initialRenders);

    act(() => {
      levelsListener?.({ mic: 0.1, system: 0, system_silent_seconds: 31.1 });
    });
    expect(latestSeconds).toBe(31);
    expect(renders).toBe(initialRenders + 1);

    act(() => {
      levelsListener?.({ mic: 0.2, system: 0, system_silent_seconds: 31.4 });
    });
    expect(latestSeconds).toBe(31);
    expect(renders).toBe(initialRenders + 1);
  });
});
