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

import type { MeetingBriefPayload } from "@/types/voice";

const originalVoiceModule = { ...(await import("@/services/voiceService")) };

const callAttemptsMock = mock(async () => []);

const meetingBriefMock = mock(
  async (_itemKey: string): Promise<MeetingBriefPayload> => ({
    conflict_notes: null,
    conflict_version: null,
    notes: "",
    pending_push: false,
    version: 0,
  })
);

const saveMeetingBriefMock = mock(
  async (
    _itemKey: string,
    notes: string,
    version: number
  ): Promise<MeetingBriefPayload> => ({
    conflict_notes: null,
    conflict_version: null,
    notes,
    pending_push: true,
    version: version + 1,
  })
);

const resolveBriefConflictMock = mock(
  async (
    _itemKey: string,
    _choice: "keep_local" | "use_remote"
  ): Promise<MeetingBriefPayload> => ({
    conflict_notes: null,
    conflict_version: null,
    notes: "",
    pending_push: false,
    version: 1,
  })
);

afterAll(() => {
  mock.module("@/services/voiceService", () => originalVoiceModule);
});

mock.module("@/services/voiceService", () => ({
  ...originalVoiceModule,
  voiceService: {
    ...originalVoiceModule.voiceService,
    callAttempts: callAttemptsMock,
    meetingBrief: meetingBriefMock,
    resolveBriefConflict: resolveBriefConflictMock,
    saveMeetingBrief: saveMeetingBriefMock,
  },
}));

const { useMeetingBrief } = await import("./useMeetingBrief");

type HookResult = ReturnType<typeof useMeetingBrief>;

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("useMeetingBrief workspace switch isolation", () => {
  const listeners = new Map<string, Set<() => void>>();
  let originalWindow: typeof globalThis.window | undefined;

  function emitWorkspaceChanged() {
    for (const handler of listeners.get("meetily-workspace-changed") ?? []) {
      handler();
    }
  }

  beforeEach(() => {
    listeners.clear();
    originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        addEventListener: (event: string, fn: () => void) => {
          const set = listeners.get(event) ?? new Set<() => void>();
          set.add(fn);
          listeners.set(event, set);
        },
        removeEventListener: (event: string, fn: () => void) => {
          listeners.get(event)?.delete(fn);
        },
      },
      writable: true,
    });
    callAttemptsMock.mockReset();
    callAttemptsMock.mockImplementation(async () => []);
    meetingBriefMock.mockReset();
    saveMeetingBriefMock.mockReset();
    resolveBriefConflictMock.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
      writable: true,
    });
  });

  test("ignores delayed save and resolveConflict responses after switching workspace or disconnecting", async () => {
    let activeWorkspace: "A" | "B" | "disconnected" = "A";

    meetingBriefMock.mockImplementation(async () => {
      if (activeWorkspace === "A") {
        return {
          conflict_notes: "Workspace A server conflict",
          conflict_version: 2,
          notes: "Workspace A notes",
          pending_push: false,
          version: 1,
        };
      }

      if (activeWorkspace === "B") {
        return {
          conflict_notes: null,
          conflict_version: null,
          notes: "Workspace B notes",
          pending_push: false,
          version: 4,
        };
      }

      return {
        conflict_notes: null,
        conflict_version: null,
        notes: "",
        pending_push: false,
        version: 0,
      };
    });

    let finishSaveA!: (brief: MeetingBriefPayload) => void;
    saveMeetingBriefMock.mockImplementation(
      () =>
        new Promise<MeetingBriefPayload>((resolve) => {
          finishSaveA = resolve;
        })
    );

    let finishResolveA!: (brief: MeetingBriefPayload) => void;
    resolveBriefConflictMock.mockImplementation(
      () =>
        new Promise<MeetingBriefPayload>((resolve) => {
          finishResolveA = resolve;
        })
    );

    let latest!: HookResult;

    function Harness({ itemKey }: { itemKey: string | null }) {
      latest = useMeetingBrief(itemKey, { showAttempts: false });

      return null;
    }

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Harness itemKey="event:shared-1" />);
      await flushMicrotasks();
    });

    expect(latest.body).toBe("Workspace A notes");

    // 1. Start a delayed save under Workspace A, then switch to Workspace B before it finishes.
    let savePromise!: Promise<boolean>;
    await act(async () => {
      savePromise = latest.save("Workspace A edited notes");
      await Promise.resolve();
    });

    activeWorkspace = "B";
    await act(async () => {
      emitWorkspaceChanged();
      await flushMicrotasks();
    });
    expect(latest.body).toBe("Workspace B notes");
    expect(latest.saving).toBe(false);

    // Late Workspace A save resolves -> MUST NOT overwrite Workspace B's notes!
    await act(async () => {
      finishSaveA({
        conflict_notes: null,
        conflict_version: null,
        notes: "Workspace A edited notes",
        pending_push: true,
        version: 2,
      });
      const ok = await savePromise;
      expect(ok).toBe(false);
      await flushMicrotasks();
    });
    expect(latest.body).toBe("Workspace B notes");
    expect(latest.saved?.version).toBe(4);

    // 2. Start a delayed conflict resolution under Workspace B, then disconnect before it finishes.
    let resolvePromise!: Promise<boolean>;
    await act(async () => {
      resolvePromise = latest.resolveConflict("use_remote");
      await Promise.resolve();
    });

    activeWorkspace = "disconnected";
    await act(async () => {
      emitWorkspaceChanged();
      await flushMicrotasks();
    });
    expect(latest.body).toBe("");
    expect(latest.saving).toBe(false);

    // Late Workspace B conflict resolution resolves -> MUST NOT restore Workspace B's notes!
    await act(async () => {
      finishResolveA({
        conflict_notes: null,
        conflict_version: null,
        notes: "Workspace B stale conflict resolution",
        pending_push: false,
        version: 5,
      });
      const ok = await resolvePromise;
      expect(ok).toBe(false);
      await flushMicrotasks();
    });
    expect(latest.body).toBe("");
    expect(latest.saved?.version).toBe(0);

    await act(async () => {
      renderer.unmount();
    });
  });
});
