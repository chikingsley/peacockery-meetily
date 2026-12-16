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
  OutlookContact,
  OutlookContactsSearchResult,
  VoiceprintSpeakerItem,
} from "@/types/voice";

const originalVoiceModule = { ...(await import("@/services/voiceService")) };

const listSpeakersMock = mock(async (): Promise<VoiceprintSpeakerItem[]> => []);

const searchContactsMock = mock(
  async (_query?: string): Promise<OutlookContactsSearchResult> => ({
    contacts: [],
    truncated: false,
  })
);

afterAll(() => {
  mock.module("@/services/voiceService", () => originalVoiceModule);
});

mock.module("@/services/voiceService", () => ({
  ...originalVoiceModule,
  voiceService: {
    ...originalVoiceModule.voiceService,
    listVoiceprintSpeakers: listSpeakersMock,
    searchOutlookContacts: searchContactsMock,
  },
}));

const {
  buildVoiceAccountKey,
  clearOutlookContactsCache,
  clearSpeakerDirectoryCache,
  useSpeakerDirectory,
} = await import("./useSpeakerDirectory");

function makeSpeaker(
  id: string,
  displayName: string,
  namespace = "default"
): VoiceprintSpeakerItem {
  return {
    aliases: [],
    company: null,
    contact_ref: null,
    display_name: displayName,
    email: null,
    id,
    namespace,
    notes: null,
    phone: null,
    sample_count: 1,
    source: "cloud",
    speech_seconds: 20,
    updated_at: "2026-12-16T00:00:00Z",
  };
}

describe("useSpeakerDirectory account-scoped caching", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    clearSpeakerDirectoryCache();
    listSpeakersMock.mockReset();
    listSpeakersMock.mockImplementation(async () => []);
    searchContactsMock.mockReset();
    searchContactsMock.mockImplementation(async () => ({
      contacts: [],
      truncated: false,
    }));
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  test("clears cached contacts immediately when Outlook account changes or disconnects", async () => {
    const accountAContacts: OutlookContact[] = [
      {
        company: "Alpha Co",
        contact_ref: "outlook:contact:a1",
        display_name: "Alice Alpha",
        email: "alice@alpha.example",
        phone: null,
      },
    ];

    const accountBContacts: OutlookContact[] = [
      {
        company: "Beta Co",
        contact_ref: "outlook:contact:b1",
        display_name: "Bob Beta",
        email: "bob@beta.example",
        phone: null,
      },
    ];

    let activeBackendContacts = accountAContacts;
    searchContactsMock.mockImplementation(async () => ({
      contacts: activeBackendContacts,
      truncated: false,
    }));

    let latestContacts: OutlookContact[] = [];

    function Probe({
      enabled,
      accountKey,
    }: {
      enabled: boolean;
      accountKey: string | null;
    }) {
      const state = useSpeakerDirectory(enabled, { accountKey });
      latestContacts = state.directoryContacts;

      return null;
    }

    await act(async () => {
      renderer = create(<Probe enabled accountKey="user-a@alpha.example" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestContacts).toEqual(accountAContacts);
    expect(searchContactsMock).toHaveBeenCalledTimes(1);

    // Switching to Account B drops Account A's cached contacts and loads Account B's contacts.
    activeBackendContacts = accountBContacts;
    await act(async () => {
      renderer?.update(<Probe enabled accountKey="user-b@beta.example" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestContacts).toEqual(accountBContacts);
    expect(searchContactsMock).toHaveBeenCalledTimes(2);

    // Disconnecting Outlook (accountKey -> null) immediately clears contacts.
    activeBackendContacts = [];
    await act(async () => {
      renderer?.update(<Probe enabled={false} accountKey={null} />);
      await Promise.resolve();
    });
    expect(latestContacts).toEqual([]);
  });

  test("discards in-flight contact response if account disconnects before fetch resolves", async () => {
    let resolveInflight:
      | ((result: OutlookContactsSearchResult) => void)
      | null = null;

    searchContactsMock.mockImplementation(
      () =>
        new Promise<OutlookContactsSearchResult>((resolve) => {
          resolveInflight = resolve;
        })
    );

    let latestContacts: OutlookContact[] = [];

    function Probe({
      enabled,
      accountKey,
    }: {
      enabled: boolean;
      accountKey: string | null;
    }) {
      const state = useSpeakerDirectory(enabled, { accountKey });
      latestContacts = state.directoryContacts;

      return null;
    }

    await act(async () => {
      renderer = create(<Probe enabled accountKey="user-a@alpha.example" />);
      await Promise.resolve();
    });
    expect(resolveInflight).not.toBeNull();

    // Disconnect happens while searchOutlookContacts() is still in flight.
    clearOutlookContactsCache();

    await act(async () => {
      resolveInflight?.({
        contacts: [
          {
            company: "Stale Co",
            contact_ref: "outlook:contact:stale",
            display_name: "Stale Person",
            email: "stale@example.test",
            phone: null,
          },
        ],
        truncated: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestContacts).toEqual([]);
  });

  test("invalidates cached voiceprint speakers when Voice API base_url or key changes on the same namespace", async () => {
    const accountASpeakers = [
      makeSpeaker("spk_a", "Alice AccountA", "default"),
    ];

    const accountBSpeakers = [makeSpeaker("spk_b", "Bob AccountB", "default")];
    const accountCSpeakers = [makeSpeaker("spk_c", "Cara AccountC", "default")];

    let activeBackendSpeakers = accountASpeakers;
    listSpeakersMock.mockImplementation(async () => activeBackendSpeakers);

    let latestSpeakers: VoiceprintSpeakerItem[] = [];

    function Probe({
      enabled,
      namespaceKey,
      voiceAccountKey,
    }: {
      enabled: boolean;
      namespaceKey: string | null;
      voiceAccountKey: string;
    }) {
      const state = useSpeakerDirectory(enabled, {
        namespaceKey,
        voiceAccountKey,
      });

      latestSpeakers = state.voiceprintSpeakers;

      return null;
    }

    const keyA = buildVoiceAccountKey("https://voice-lab.peacockery.studio", {
      configured: true,
      fingerprint: "aaaa1111bbbb2222",
      masked: "pv_lab_...1a2b",
    });

    const keyB = buildVoiceAccountKey("https://voice.peacockery.studio", {
      configured: true,
      fingerprint: "aaaa1111bbbb2222",
      masked: "pv_lab_...1a2b",
    });

    const keyC = buildVoiceAccountKey("https://voice.peacockery.studio", {
      configured: true,
      fingerprint: "cccc3333dddd4444",
      masked: "pv_lab_...1a2b",
    });

    expect(keyA).not.toBe(keyB);
    expect(keyB).not.toBe(keyC);

    await act(async () => {
      renderer = create(
        <Probe enabled namespaceKey="default" voiceAccountKey={keyA} />
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSpeakers).toEqual(accountASpeakers);
    expect(listSpeakersMock).toHaveBeenCalledTimes(1);

    // Switching Voice API base_url on the SAME namespace ("default") invalidates cache and refetches.
    activeBackendSpeakers = accountBSpeakers;
    await act(async () => {
      renderer?.update(
        <Probe enabled namespaceKey="default" voiceAccountKey={keyB} />
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSpeakers).toEqual(accountBSpeakers);
    expect(listSpeakersMock).toHaveBeenCalledTimes(2);

    // Rotating API key (same base_url, same mask, new fingerprint) on the SAME namespace also invalidates cache.
    activeBackendSpeakers = accountCSpeakers;
    await act(async () => {
      renderer?.update(
        <Probe enabled namespaceKey="default" voiceAccountKey={keyC} />
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestSpeakers).toEqual(accountCSpeakers);
    expect(listSpeakersMock).toHaveBeenCalledTimes(3);
  });

  test("invokes debounced server search when Outlook contacts are truncated and merges tail-page matches", async () => {
    const initialContact: OutlookContact = {
      company: "Page One Corp",
      contact_ref: "outlook:contact:p1",
      display_name: "Aaron PageOne",
      email: "aaron@pageone.example",
      phone: null,
    };

    const tailContact: OutlookContact = {
      company: "Tail Page Corp",
      contact_ref: "outlook:contact:AAMkZoe",
      display_name: "Zoe Alvarez",
      email: "zoe@tailpage.example",
      phone: "+1-555-9000",
    };

    searchContactsMock.mockImplementation(async (query?: string) => {
      if (query === "Zoe") {
        return { contacts: [tailContact], truncated: true };
      }

      return { contacts: [initialContact], truncated: true };
    });

    let latestContacts: OutlookContact[] = [];
    let latestTruncated = false;
    let triggerSearch: (query: string) => void = () => {};

    function Probe({ enabled }: { enabled: boolean }) {
      const state = useSpeakerDirectory(enabled, {
        accountKey: "user@example.test",
      });

      latestContacts = state.directoryContacts;
      latestTruncated = state.contactsTruncated;
      triggerSearch = state.searchContacts;

      return null;
    }

    await act(async () => {
      renderer = create(<Probe enabled />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestTruncated).toBe(true);
    expect(latestContacts).toEqual([initialContact]);
    expect(searchContactsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      triggerSearch("Zoe");
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 260);
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(searchContactsMock).toHaveBeenCalledWith("Zoe");
    expect(latestContacts.map((c) => c.display_name)).toContain("Zoe Alvarez");
    expect(latestContacts.map((c) => c.display_name)).toContain(
      "Aaron PageOne"
    );
  });
});
