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
  DialogDescription: ({ children }: { children?: ReactNode }) => (
    <p>{children}</p>
  ),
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

describe("SpeakerRenameDialog explicit contact consent", () => {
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

  test("typing an exact directory name and pressing submit NEVER auto-attaches Outlook contact metadata", async () => {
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

    const form = renderer?.root.findByType("form");

    await act(async () => {
      form?.props.onSubmit({ preventDefault: () => {} });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  test("explicitly clicking one of two same-name contacts attaches ONLY that selected contact", async () => {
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

    // Click the second John Smith (Beta LLC), then submit the form.
    await act(async () => {
      secondButton?.props.onClick();
    });

    const form = renderer?.root.findByType("form");

    await act(async () => {
      form?.props.onSubmit({ preventDefault: () => {} });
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
  });

  test("editing typed text away from a clicked contact clears selectedContact and blocks metadata attachment", async () => {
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

    const acmeButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn).includes("john@acme.example"));

    await act(async () => {
      acmeButton?.props.onClick();
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    // Edit away from selection, then type the plain name back.
    await act(async () => {
      input?.props.onChange({ target: { value: "John Smit" } });
    });
    await act(async () => {
      input?.props.onChange({ target: { value: "John Smith" } });
    });

    const form = renderer?.root.findByType("form");

    await act(async () => {
      form?.props.onSubmit({ preventDefault: () => {} });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "John Smith");
    expect(onAttachContact).not.toHaveBeenCalled();
  });

  test("case-only edit clears selectedContact metadata before submit", async () => {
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

    const onRename = mock(async () => {});

    const onAttachContact = mock(
      async (_contact: SpeakerContactMetadata) => {}
    );

    const onClose = mock(() => {});

    await act(async () => {
      renderer = create(
        <SpeakerRenameDialog
          speaker="Speaker 1"
          suggestions={aliceSuggestions}
          onClose={onClose}
          onRename={onRename}
          onAttachContact={onAttachContact}
        />
      );
    });

    const aliceButton = renderer?.root
      .findAllByType("button")
      .find((btn) => flattenText(btn).includes("alice@acme.example"));

    expect(aliceButton).toBeDefined();

    await act(async () => {
      aliceButton?.props.onClick();
    });

    const input = renderer?.root.findByProps({ "aria-label": "Speaker name" });

    // Case-only edit ("Alice Chen" -> "alice chen") must clear selectedContact.
    await act(async () => {
      input?.props.onChange({ target: { value: "alice chen" } });
    });

    const form = renderer?.root.findByType("form");

    await act(async () => {
      form?.props.onSubmit({ preventDefault: () => {} });
      await Promise.resolve();
    });

    expect(onRename).toHaveBeenCalledWith("Speaker 1", "alice chen");
    expect(onAttachContact).not.toHaveBeenCalled();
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
});
