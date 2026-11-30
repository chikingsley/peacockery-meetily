import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { act, create } from "react-test-renderer";
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";

const originalNavigation = { ...(await import("next/navigation")) };
const originalMeeting = { ...(await import("../src/contexts/MeetingContext")) };

const originalRecordingState = {
  ...(await import("../src/contexts/RecordingStateContext")),
};

const originalImportDialog = {
  ...(await import("../src/contexts/ImportDialogContext")),
};

const originalIsMobile = { ...(await import("../src/hooks/use-mobile")) };

afterAll(() => {
  mock.module("next/navigation", () => originalNavigation);
  mock.module("../src/contexts/MeetingContext", () => originalMeeting);
  mock.module(
    "../src/contexts/RecordingStateContext",
    () => originalRecordingState
  );
  mock.module(
    "../src/contexts/ImportDialogContext",
    () => originalImportDialog
  );
  mock.module("../src/hooks/use-mobile", () => originalIsMobile);
});

mock.module("next/navigation", () => ({
  ...originalNavigation,
  usePathname: () => "/",
}));

mock.module("../src/contexts/MeetingContext", () => ({
  ...originalMeeting,
  useMeetings: () => ({
    meetings: [
      {
        id: "m-1",
        title: "Daily Standup",
        created_at: new Date().toISOString(),
        final_status: "done",
      },
    ],
    currentMeeting: null,
    setCurrentMeeting: () => {},
    refetchMeetings: async () => {},
    searchTranscripts: async () => {},
    searchResults: [],
    isSearching: false,
  }),
}));

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => ({
    isRecording: false,
    isStopping: false,
    isStartingRecording: false,
    meetingId: null,
  }),
}));

mock.module("../src/contexts/ImportDialogContext", () => ({
  ...originalImportDialog,
  useImportDialog: () => ({ openImportDialog: () => {} }),
}));

mock.module("../src/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

const { default: AppSidebar } = await import("../src/components/Sidebar");
const { SidebarProvider } = await import("../src/components/ui/sidebar");
const { TooltipProvider } = await import("../src/components/ui/tooltip");

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
});

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

describe("AppSidebar layout", () => {
  test("places Settings in the header, renames Calls, and omits footer and scroll-down cue", async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(
      globalThis,
      "window"
    );

    const previousDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      "document"
    );

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        addEventListener: () => {},
        clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        location: { href: "http://localhost/" },
        removeEventListener: () => {},
        setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      },
    });

    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    try {
      await act(async () => {
        renderer = create(
          <TooltipProvider delayDuration={0}>
            <SidebarProvider>
              <AppSidebar />
            </SidebarProvider>
          </TooltipProvider>
        );
      });

      const root = renderer!.root;
      const header = root.findByProps({ "data-sidebar": "header" });

      const settingsLink = header.findByProps({
        href: "/settings",
        "aria-label": "Settings",
      });

      expect(settingsLink).toBeDefined();
      expect(root.findAllByProps({ "data-sidebar": "footer" })).toHaveLength(0);
      expect(
        root.findAllByProps({ "aria-label": "Scroll meetings down" })
      ).toHaveLength(0);

      const callsLink = root.findByProps({ href: "/calls" });
      expect(textOf(callsLink)).toBe("Calls");
      expect(textOf(root)).not.toContain("Calls and meeting prep");

      await act(() => renderer?.unmount());
      renderer = undefined;
    } finally {
      if (previousWindow) {
        Object.defineProperty(globalThis, "window", previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }

      if (previousDocument) {
        Object.defineProperty(globalThis, "document", previousDocument);
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
    }
  });
});
