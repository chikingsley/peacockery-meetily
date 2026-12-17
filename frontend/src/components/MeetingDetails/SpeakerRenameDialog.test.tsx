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

import { buildSpeakerSuggestions } from "@/lib/speaker-suggestions";
import type { SpeakerContactMetadata } from "@/lib/speaker-suggestions";
import type { OutlookContactsSearchResult } from "@/types/voice";

const originalDialogModule = {
  ...(await import("@/components/ui/dialog")),
};

const originalConfigModule = {
  ...(await import("@/contexts/ConfigContext")),
};

const originalVoiceModule = {
  ...(await import("@/services/voiceService")),
};

const listSpeakersMock = mock(async () => []);

const searchContactsMock = mock(
  async (_query?: string): Promise<OutlookContactsSearchResult> => ({
    contacts: [],
    truncated: false,
  })
);

afterAll(() => {
  mock.module("@/components/ui/dialog", () => originalDialogModule);
  mock.module("@/contexts/ConfigContext", () => originalConfigModule);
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

mock.module("@/contexts/ConfigContext", () => ({
  ...originalConfigModule,
  useConfig: () => ({
    voiceSettings: {
      me_label: "Host",
      them_label: "Guest",
    },
  }),
}));

mock.module("@/components/ui/dialog", () => ({
  ...originalDialogModule,
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogDescription: ({
    children,
    className,
  }: {
    children?: ReactNode;
    className?: string;
  }) => <p className={className}>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

const { clearSpeakerDirectoryCache, useSpeakerDirectory } =
  await import("@/hooks/useSpeakerDirectory");

const { SpeakerRenameDialog } = await import("./SpeakerRenameDialog");

function flattenText(node: ReactTestInstance): string {
  const parts: string[] = [];

  for (const child of node.children) {
    if (child instanceof Object) {
      parts.push(flattenText(child));
    } else {
      parts.push(String(child));
    }
  }

  return parts.join(" ").replaceAll(/\s+/g, " ").trim();
}

describe("SpeakerRenameDialog search-first command picker", () => {
  let renderer: ReactTestRenderer | null = null;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const twoJohnsSuggestions = buildSpeakerSuggestions({
    currentSpeaker: "Speaker 1",
    directoryContacts: [
      {
        company: "Acme Corp",
        contact_ref: "outlook:contact:1",
        display_name: "John Smith",
        email: "john@acme.example",
        phone: "+1-555-1000",
      },
      {
        company: "Beta LLC",
        contact_ref: "outlook:contact:2",
        display_name: "John Smith",
        email: "john@beta.example",
        phone: "+1-555-2000",
      },
    ],
    meLabel: "Host",
    voiceprintSpeakers: [
      {
        aliases: [],
        company: "Northwind Labs",
        contact_ref: null,
        display_name: "Morgan Lee",
        email: "morgan@northwind.example",
        id: "spk_morgan",
        namespace: "default",
        notes: null,
        phone: null,
        sample_count: 3,
        source: "cloud",
        speech_seconds: 55,
        updated_at: "2026-12-16T00:00:00Z",
      },
    ],
  });

  beforeEach(() => {
    clearSpeakerDirectoryCache();
    listSpeakersMock.mockReset();
    listSpeakersMock.mockImplementation(async () => []);
    searchContactsMock.mockReset();
    searchContactsMock.mockImplementation(async () => ({
      contacts: [],
      truncated: false,
    }));
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }

    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  });

  test("generic speaker opens with empty search box, hides raw Voiceprints/Contacts A-Z lists, and shows search count footer", async () => {
    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Them 2"
          themLabel="Guest"
          suggestions={twoJohnsSuggestions}
          onClose={() => {}}
          onRename={async () => {}}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });
    expect(input?.props.value).toBe("");
    expect(input?.props.placeholder).toBe(
      "Search people, company, or type a name..."
    );

    const dialogText = renderer ? flattenText(renderer.root) : "";
    expect(dialogText).not.toContain("john@acme.example");
    expect(dialogText).not.toContain("morgan@northwind.example");
    expect(dialogText).toContain(
      "Type to search 1 voiceprint and 2 contacts by name, company, or email."
    );

    // Custom themLabel is also treated as generic and opens with an empty search input.
    await act(async () => {
      renderer?.update(
        <SpeakerRenameDialog
          speaker="Guest"
          themLabel="Guest"
          suggestions={twoJohnsSuggestions}
          onClose={() => {}}
          onRename={async () => {}}
        />
      );
    });

    const guestInput = renderer?.root.findByProps({
      "aria-label": "Speaker name",
    });

    expect(guestInput?.props.value).toBe("");
  });

  test("named speaker opens pre-filled, hides raw lists until edited, and clear button resets search", async () => {
    const namedSuggestions = buildSpeakerSuggestions({
      currentSpeaker: "Jeff Tilleman",
      directoryContacts: [
        {
          company: "Acme Corp",
          contact_ref: "outlook:contact:1",
          display_name: "John Smith",
          email: "john@acme.example",
          phone: null,
        },
      ],
      meLabel: "Host",
    });

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Jeff Tilleman"
          suggestions={namedSuggestions}
          onClose={() => {}}
          onRename={async () => {}}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });
    expect(input?.props.value).toBe("Jeff Tilleman");

    // Raw contacts stay hidden while input still equals current speaker.
    const initialText = renderer ? flattenText(renderer.root) : "";
    expect(initialText).not.toContain("john@acme.example");
    expect(initialText).toContain(
      "Type to search 1 contact by name, company, or email."
    );

    // Clicking clear button empties the input without closing.
    const clearButton = renderer?.root.findByProps({
      "aria-label": "Clear search",
    });

    await act(async () => {
      clearButton?.props.onClick();
    });

    expect(input?.props.value).toBe("");
  });

  test("single-clicking a filtered contact row immediately calls onRename and onAttachContact for ONLY that exact contact", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={twoJohnsSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John" } });
    });

    const contactButtons =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => flattenText(btn).includes("John Smith")) ?? [];

    expect(contactButtons).toHaveLength(2);
    const [firstButton, secondButton] = contactButtons;
    expect(firstButton ? flattenText(firstButton) : "").toContain(
      "john@acme.example"
    );
    expect(secondButton ? flattenText(secondButton) : "").toContain(
      "john@beta.example"
    );

    // Single-click the second John Smith (Beta LLC) -> immediately applies and closes.
    await act(async () => {
      secondButton?.props.onClick();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).toHaveBeenCalledTimes(1);
    expect(onAttachContact).toHaveBeenCalledWith({
      company: "Beta LLC",
      contact_ref: "outlook:contact:2",
      display_name: "John Smith",
      email: "john@beta.example",
      phone: "+1-555-2000",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("typing an exact directory name and pressing Enter or submitting with activeIndex -1 NEVER auto-attaches contact metadata", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={twoJohnsSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John Smith" } });
    });

    await act(async () => {
      input?.props.onKeyDown({
        key: "Enter",
        preventDefault: () => {},
      });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("ArrowDown then Enter picks the highlighted contact row and attaches ONLY its metadata; typing again resets activeIndex to -1", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={twoJohnsSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John" } });
    });

    // Move to first John Smith (Acme), then second John Smith (Beta).
    await act(async () => {
      input?.props.onKeyDown({
        key: "ArrowDown",
        preventDefault: () => {},
      });
    });
    await act(async () => {
      input?.props.onKeyDown({
        key: "ArrowDown",
        preventDefault: () => {},
      });
    });

    const activeButtons =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => btn.props["data-active"] === "true") ?? [];

    expect(activeButtons).toHaveLength(1);
    expect(activeButtons[0] ? flattenText(activeButtons[0]) : "").toContain(
      "john@beta.example"
    );

    // Pressing Enter commits the explicitly highlighted Beta contact.
    await act(async () => {
      input?.props.onKeyDown({
        key: "Enter",
        preventDefault: () => {},
      });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).toHaveBeenCalledTimes(1);
    expect(onAttachContact).toHaveBeenCalledWith({
      company: "Beta LLC",
      contact_ref: "outlook:contact:2",
      display_name: "John Smith",
      email: "john@beta.example",
      phone: "+1-555-2000",
    });

    // Re-test: ArrowDown then typing again resets activeIndex to -1 and blocks attachment.
    onRename.mockClear();
    onAttachContact.mockClear();
    onClose.mockClear();

    const aliceSuggestions = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Acme Corp",
          contact_ref: "outlook:contact:AAMkAlice",
          display_name: "Alice Chen",
          email: "alice@acme.example",
          phone: "+1-555-3000",
        },
      ],
      meLabel: "Host",
    });

    await act(async () => {
      renderer?.update(
        <SpeakerRenameDialog
          speaker="Speaker 2"
          suggestions={aliceSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const secondInput = renderer?.root.findByProps({
      "aria-label": "Speaker name",
    });

    await act(async () => {
      secondInput?.props.onChange({ target: { value: "Alice" } });
    });
    await act(async () => {
      secondInput?.props.onKeyDown({
        key: "ArrowDown",
        preventDefault: () => {},
      });
    });

    // Typing resets activeIndex back to -1 (including case-only edit).
    await act(async () => {
      secondInput?.props.onChange({ target: { value: "alice chen" } });
    });

    const activeAfterEdit =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => btn.props["data-active"] === "true") ?? [];

    expect(activeAfterEdit).toHaveLength(0);

    const form = renderer?.root.findByType("form");

    await act(async () => {
      form?.props.onSubmit({ preventDefault: () => {} });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 2", "alice chen");
    expect(onAttachContact).not.toHaveBeenCalled();
  });

  test("shows crisp Rename-to custom action row when typed query has no exact match and submits without contact metadata", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={twoJohnsSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "New Guest" } });
    });

    const customButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn).includes('Rename to "New Guest"'));

    expect(customButton).toBeDefined();

    await act(async () => {
      customButton?.props.onClick();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "New Guest");
    expect(onAttachContact).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("default view renders On this call, Related to this meeting, and Merge with speaker and applies related row on single click", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    const contextualSuggestions = buildSpeakerSuggestions({
      calendarEvents: [
        {
          end: "2026-12-02T17:00:00Z",
          id: "evt-1",
          invitees: [
            { email: "evan@northwind.example", name: "Evan Wilson" },
            { email: "host@selforg.example", name: "Host Person" },
          ],
          location: "Teams",
          online: true,
          organizer: null,
          start: "2026-12-02T16:00:00Z",
          title: "Northwind Sync",
        },
      ],
      currentSpeaker: "Speaker 2",
      directoryContacts: [
        {
          company: "Northwind Labs",
          contact_ref: "outlook:nw-sarah",
          display_name: "Sarah Jenkins",
          email: "sarah@northwind.example",
          phone: "+1-555-8800",
        },
        {
          company: "Aardvark Corp",
          contact_ref: "outlook:unrelated",
          display_name: "Aaron Unrelated",
          email: "aaron@aardvark.example",
          phone: null,
        },
      ],
      existingSpeakers: ["Speaker 2", "Host"],
      meLabel: "Host",
      meetingTitle: "Northwind Sync",
      selfEmail: "host@selforg.example",
      voiceprintSpeakers: [
        {
          aliases: [],
          company: "Northwind Labs",
          contact_ref: "outlook:nw-sarah",
          display_name: "Sarah Jenkins",
          email: "sarah@northwind.example",
          id: "spk_sarah",
          namespace: "default",
          notes: null,
          phone: "+1-555-8800",
          sample_count: 4,
          source: "cloud",
          speech_seconds: 80,
          updated_at: "2026-12-16T00:00:00Z",
        },
      ],
    });

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 2"
          suggestions={contextualSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const text = renderer ? flattenText(renderer.root) : "";
    expect(text).toContain("On this call");
    expect(text).toContain("Evan Wilson");
    expect(text).toContain("Related to this meeting");
    expect(text).toContain("Sarah Jenkins");
    expect(text).toContain("4 samples");
    expect(text).toContain("Merge with speaker");
    expect(text).toContain("Host You");
    expect(text).not.toContain("Aaron Unrelated");

    const sarahButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn).includes("Sarah Jenkins"));

    expect(sarahButton).toBeDefined();

    await act(async () => {
      sarahButton?.props.onClick();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 2", "Sarah Jenkins");
    expect(onAttachContact).toHaveBeenCalledWith({
      company: "Northwind Labs",
      contact_ref: "outlook:nw-sarah",
      display_name: "Sarah Jenkins",
      email: "sarah@northwind.example",
      phone: "+1-555-8800",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("typing a query when Outlook directory is truncated invokes search_outlook_contacts and renders post-page-20 contact", async () => {
    searchContactsMock.mockImplementation(async (query?: string) => {
      if (query === "Zoe") {
        return {
          contacts: [
            {
              company: "Tail Page Corp",
              contact_ref: "outlook:contact:AAMkZoe21",
              display_name: "Zoe Alvarez",
              email: "zoe@tailpage.example",
              phone: "+1-555-9000",
            },
          ],
          truncated: true,
        };
      }

      return {
        contacts: [
          {
            company: "Page One Corp",
            contact_ref: "outlook:contact:AAMkPage1",
            display_name: "Aaron PageOne",
            email: "aaron@pageone.example",
            phone: null,
          },
        ],
        truncated: true,
      };
    });

    const onRename = mock(async () => {});
    const onClose = mock(() => {});

    function WiredDialog() {
      const {
        directoryContacts,
        loading,
        searchContacts,
        searchingContacts,
        voiceprintSpeakers,
      } = useSpeakerDirectory(true, {
        accountKey: "user@example.test",
        namespaceKey: "default",
        voiceAccountKey: "https://voice-lab.peacockery.studio|fp1",
      });

      const suggestions = buildSpeakerSuggestions({
        currentSpeaker: "Speaker 1",
        directoryContacts,
        meLabel: "Host",
        voiceprintSpeakers,
      });

      return (
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={suggestions}
          loadingDirectory={loading || searchingContacts}
          onQueryChange={searchContacts}
          onClose={onClose}
          onRename={onRename}
        />
      );
    }

    await act(async () => {
      renderer = create(<WiredDialog />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(searchContactsMock).toHaveBeenCalledTimes(1);

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "Zoe" } });
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 260);
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(searchContactsMock).toHaveBeenCalledWith("Zoe");

    const zoeButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn).includes("Zoe Alvarez"));

    expect(zoeButton).toBeDefined();
    expect(zoeButton ? flattenText(zoeButton) : "").toContain(
      "zoe@tailpage.example"
    );
  });

  test("delayed directory load after highlighting Rename to John Smith invalidates custom selection and Enter NEVER attaches Contact A", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    const emptyDirectorySuggestions = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [],
      meLabel: "Host",
    });

    const loadedDirectorySuggestions = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Acme Corp",
          contact_ref: "outlook:contact:A",
          display_name: "John Smith",
          email: "john.a@acme.example",
          phone: "+1-555-1000",
        },
      ],
      meLabel: "Host",
    });

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={emptyDirectorySuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John Smith" } });
    });

    // Highlight `Rename to "John Smith"` while directory is still empty.
    await act(async () => {
      input?.props.onKeyDown({
        key: "ArrowDown",
        preventDefault: () => {},
      });
    });

    const activeBeforeLoad =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => btn.props["data-active"] === "true") ?? [];

    expect(activeBeforeLoad).toHaveLength(1);
    expect(
      activeBeforeLoad[0] ? flattenText(activeBeforeLoad[0]) : ""
    ).toContain('Rename to "John Smith"');

    // Delayed directory contact arrives with exact match "John Smith", removing custom row.
    await act(async () => {
      renderer?.update(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={loadedDirectorySuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    // Stale custom activeKey MUST be invalidated so Contact A is NOT highlighted.
    const activeAfterLoad =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => btn.props["data-active"] === "true") ?? [];

    expect(activeAfterLoad).toHaveLength(0);

    // Pressing Enter submits plain "John Smith" and NEVER attaches Contact A.
    const updatedInput = renderer?.root.findByProps({
      "aria-label": "Speaker name",
    });

    await act(async () => {
      updatedInput?.props.onKeyDown({
        key: "Enter",
        preventDefault: () => {},
      });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).not.toHaveBeenCalled();
  });

  test("list reorder while Contact A is highlighted preserves stable identity so Enter still attaches Contact A and never Contact B", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    const initialSuggestions = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Beta LLC",
          contact_ref: "outlook:contact:A",
          display_name: "John Smith",
          email: "john.a@beta.example",
          phone: "+1-555-1111",
        },
        {
          company: "Gamma Inc",
          contact_ref: "outlook:contact:B",
          display_name: "John Smith",
          email: "john.b@gamma.example",
          phone: "+1-555-2222",
        },
      ],
      meLabel: "Host",
    });

    // Reordered list: Contact B now appears first and a new Contact C also shifts indexes.
    const reorderedSuggestions = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Alpha Co",
          contact_ref: "outlook:contact:C",
          display_name: "John Adams",
          email: "john.c@alpha.example",
          phone: "+1-555-3333",
        },
        {
          company: "Gamma Inc",
          contact_ref: "outlook:contact:B",
          display_name: "John Smith",
          email: "john.b@gamma.example",
          phone: "+1-555-2222",
        },
        {
          company: "Beta LLC",
          contact_ref: "outlook:contact:A",
          display_name: "John Smith",
          email: "john.a@beta.example",
          phone: "+1-555-1111",
        },
      ],
      meLabel: "Host",
    });

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={initialSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John" } });
    });

    // Highlight Contact A (initially index 0).
    await act(async () => {
      input?.props.onKeyDown({
        key: "ArrowDown",
        preventDefault: () => {},
      });
    });

    // Reorder list so Contact C is index 0, Contact B is index 1, Contact A is index 2.
    await act(async () => {
      renderer?.update(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={reorderedSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const activeAfterReorder =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => btn.props["data-active"] === "true") ?? [];

    expect(activeAfterReorder).toHaveLength(1);
    expect(
      activeAfterReorder[0] ? flattenText(activeAfterReorder[0]) : ""
    ).toContain("john.a@beta.example");

    const updatedInput = renderer?.root.findByProps({
      "aria-label": "Speaker name",
    });

    await act(async () => {
      updatedInput?.props.onKeyDown({
        key: "Enter",
        preventDefault: () => {},
      });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).toHaveBeenCalledTimes(1);
    expect(onAttachContact).toHaveBeenCalledWith({
      company: "Beta LLC",
      contact_ref: "outlook:contact:A",
      display_name: "John Smith",
      email: "john.a@beta.example",
      phone: "+1-555-1111",
    });
  });

  test("clicking a transcript merge chip preserves exact existing casing and NEVER attaches contact metadata, while unassigned namesake invitees stay distinct", async () => {
    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    const calendarEvent = {
      end: "2026-12-02T17:00:00Z",
      id: "evt-namesakes",
      invitees: [
        { email: "john@acme.example", name: "John Smith" },
        { email: "john@beta.example", name: "John Smith" },
      ],
      location: "Teams",
      online: true,
      organizer: null,
      start: "2026-12-02T16:00:00Z",
      title: "Namesake Sync",
    };

    const directoryContacts = [
      {
        company: "Acme Corp",
        contact_ref: "outlook:contact:1",
        display_name: "John Smith",
        email: "john@acme.example",
        phone: "+1-555-1000",
      },
      {
        company: "Beta LLC",
        contact_ref: "outlook:contact:2",
        display_name: "John Smith",
        email: "john@beta.example",
        phone: "+1-555-2000",
      },
    ];

    const mergeSuggestions = buildSpeakerSuggestions({
      calendarEvents: [calendarEvent],
      currentSpeaker: "Speaker 2",
      directoryContacts,
      existingSpeakers: ["Speaker 2", "JOHN SMITH"],
      meLabel: "Host",
    });

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 2"
          suggestions={mergeSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const mergeButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn) === "JOHN SMITH");

    expect(mergeButton).toBeDefined();

    await act(async () => {
      mergeButton?.props.onClick();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 2", "JOHN SMITH");
    expect(onAttachContact).not.toHaveBeenCalled();

    // Unassigned namesake invitees render as two distinct On this call rows.
    onRename.mockClear();
    onAttachContact.mockClear();
    onClose.mockClear();

    const unassignedSuggestions = buildSpeakerSuggestions({
      calendarEvents: [calendarEvent],
      currentSpeaker: "Speaker 3",
      directoryContacts,
      existingSpeakers: ["Speaker 3"],
      meLabel: "Host",
    });

    await act(async () => {
      renderer?.update(
        <SpeakerRenameDialog
          speaker="Speaker 3"
          suggestions={unassignedSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const johnInvitees =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => flattenText(btn).includes("John Smith")) ?? [];

    expect(johnInvitees).toHaveLength(2);
    expect(johnInvitees[0] ? flattenText(johnInvitees[0]) : "").toContain(
      "john@acme.example"
    );
    expect(johnInvitees[1] ? flattenText(johnInvitees[1]) : "").toContain(
      "john@beta.example"
    );

    await act(async () => {
      johnInvitees[1]?.props.onClick();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 3", "John Smith");
    expect(onAttachContact).toHaveBeenCalledTimes(1);
    expect(onAttachContact).toHaveBeenCalledWith({
      company: "Beta LLC",
      contact_ref: "outlook:contact:2",
      display_name: "John Smith",
      email: "john@beta.example",
      phone: "+1-555-2000",
    });
  });

  test("two synchronous clicks in the same tick invoke onRename and onAttachContact strictly once", async () => {
    let resolveRename: (() => void) | null = null;

    const onRename = mock(
      () =>
        new Promise<void>((resolve) => {
          resolveRename = resolve;
        })
    );

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={twoJohnsSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John" } });
    });

    const firstJohnButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn).includes("john@acme.example"));

    expect(firstJohnButton).toBeDefined();

    // Two synchronous clicks before React re-renders `saving = true`.
    await act(async () => {
      firstJohnButton?.props.onClick();
      firstJohnButton?.props.onClick();
      resolveRename?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onAttachContact).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("IME composition events (isComposing, Process, keyCode 229) ignore Enter and ArrowDown without submitting or moving selection", async () => {
    const onRename = mock(async () => {});
    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={twoJohnsSuggestions}
          onClose={onClose}
          onRename={onRename}
        />
      );
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    await act(async () => {
      input?.props.onChange({ target: { value: "John" } });
    });

    const preventDefault = mock(() => {});

    await act(async () => {
      input?.props.onKeyDown({
        key: "ArrowDown",
        nativeEvent: { isComposing: true },
        preventDefault,
      });
      input?.props.onKeyDown({
        key: "Enter",
        nativeEvent: { isComposing: true },
        preventDefault,
      });
      input?.props.onKeyDown({
        key: "Process",
        nativeEvent: { isComposing: false },
        preventDefault,
      });
      input?.props.onKeyDown({
        key: "Enter",
        keyCode: 229,
        nativeEvent: { isComposing: false, keyCode: 229 },
        preventDefault,
      });
      await Promise.resolve();
    });

    const activeButtons =
      renderer?.root
        .findAllByType("button")
        .filter((btn) => btn.props["data-active"] === "true") ?? [];

    expect(activeButtons).toHaveLength(0);
    expect(onRename).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  test("long unbroken currentSpeaker label applies wrapping/truncation guards on DialogDescription and SpeakerChip", async () => {
    const longSpeaker = "VeryLongUnbrokenSpeakerIdentifierWithoutSpaces".repeat(
      2
    );

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker={longSpeaker}
          suggestions={buildSpeakerSuggestions({
            currentSpeaker: longSpeaker,
            meLabel: "Host",
          })}
          onClose={() => {}}
          onRename={async () => {}}
        />
      );
    });

    const description = renderer?.root
      .findAllByType("p")
      .find((node) => flattenText(node).includes("Every line by"));

    expect(description).toBeDefined();
    expect(String(description?.props.className ?? "")).toContain("min-w-0");
    expect(String(description?.props.className ?? "")).toContain("break-words");

    const chipSpan = renderer?.root
      .findAllByType("span")
      .find((node) => flattenText(node) === longSpeaker);

    expect(chipSpan).toBeDefined();
    expect(String(chipSpan?.props.className ?? "")).toContain("max-w-full");
    expect(String(chipSpan?.props.className ?? "")).toContain("truncate");
    expect(String(chipSpan?.props.className ?? "")).toContain("align-bottom");
  });
});
