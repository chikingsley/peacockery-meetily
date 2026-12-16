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
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";

import {
  filterVoiceprintSpeakers,
  findMergeCandidateByName,
  formatSpeechDuration,
  isSpeakerNameConflictError,
  isSpeakerRevisionConflictError,
  isValidVoiceprintNamespace,
  parseAliasesInput,
} from "@/lib/voiceprints-ui";
import type {
  VoiceSettings,
  VoiceprintSpeakerItem,
  VoiceprintStatus,
} from "@/types/voice";

const originalConfigModule = { ...(await import("@/contexts/ConfigContext")) };

const originalVoiceServiceModule = {
  ...(await import("@/services/voiceService")),
};

const originalSonnerModule = { ...(await import("sonner")) };

let mockSpeakers: VoiceprintSpeakerItem[] = [];

let mockStatus: VoiceprintStatus = {
  enrolled_speakers: [],
  local_speakers: 0,
  model: "wespeaker-samresnet100-vb2",
  namespace: "team-alpha",
  synced_samples: 3,
  synced_speakers: 2,
  synced_updated_at: "2026-12-16T02:00:00Z",
  total_samples: 3,
};

const voiceprintStatusMock = mock(async () => mockStatus);
const listVoiceprintSpeakersMock = mock(async () => mockSpeakers);

const syncVoiceprintGalleryMock = mock(async () => ({
  cursor: "2026-12-16T03:00:00Z",
  last_synced_at: "2026-12-16T03:00:00Z",
  namespace: "team-alpha",
  pushed_samples: 0,
  samples_synced: 3,
  speakers_synced: 2,
}));

const updateVoiceprintSpeakerMock = mock(async () => ({
  aliases: [],
  company: "Acme Corp",
  contact_ref: null,
  created_at: "2026-12-16T00:00:00Z",
  deleted_at: null,
  display_name: "Alex Rivera",
  email: "alex@acme.example",
  id: "spk_1",
  namespace: "team-alpha",
  notes: null,
  phone: null,
  sample_count: 2,
  speech_seconds: 50,
  updated_at: "2026-12-16T03:00:00Z",
}));

const mergeVoiceprintSpeakerMock = mock(async () => ({
  merged_source_speaker_id: "spk_2",
  moved_sample_count: 1,
  speaker: {
    aliases: ["Morgan Duplicate"],
    company: "Acme Corp",
    contact_ref: null,
    created_at: "2026-12-16T00:00:00Z",
    deleted_at: null,
    display_name: "Alex Rivera",
    email: "alex@acme.example",
    id: "spk_1",
    namespace: "team-alpha",
    notes: null,
    phone: null,
    sample_count: 3,
    speech_seconds: 70,
    updated_at: "2026-12-16T03:00:00Z",
  },
  superseded_sample_count: 0,
}));

const deleteVoiceprintSpeakerMock = mock(async (speakerId: string) => ({
  deleted: true,
  speaker_id: speakerId,
}));

const toastErrorMock = mock(() => {});
const toastSuccessMock = mock(() => {});

afterAll(() => {
  mock.module("@/contexts/ConfigContext", () => originalConfigModule);
  mock.module("@/services/voiceService", () => originalVoiceServiceModule);
  mock.module("sonner", () => originalSonnerModule);
});

mock.module("@/contexts/ConfigContext", () => ({
  ...originalConfigModule,
  useConfig: () => ({
    keyStatus: { configured: true, masked: "pv_lab_...1234" },
  }),
}));

mock.module("@/services/voiceService", () => ({
  ...originalVoiceServiceModule,
  voiceService: {
    ...originalVoiceServiceModule.voiceService,
    deleteVoiceprintSpeaker: deleteVoiceprintSpeakerMock,
    listVoiceprintSpeakers: listVoiceprintSpeakersMock,
    mergeVoiceprintSpeaker: mergeVoiceprintSpeakerMock,
    syncVoiceprintGallery: syncVoiceprintGalleryMock,
    updateVoiceprintSpeaker: updateVoiceprintSpeakerMock,
    voiceprintStatus: voiceprintStatusMock,
  },
}));

mock.module("sonner", () => ({
  ...originalSonnerModule,
  toast: {
    ...originalSonnerModule.toast,
    error: toastErrorMock,
    success: toastSuccessMock,
  },
}));

const { VoiceprintsSection } = await import("./VoiceprintsSection");

const BASE_SETTINGS: VoiceSettings = {
  auto_final: "when_live_incomplete",
  auto_summary: false,
  base_url: "https://voice-lab.peacockery.studio",
  final_diarize: true,
  final_model: "elevenlabs-scribe_v3",
  keyterms: [],
  language: "auto",
  live_enabled: true,
  live_model: "elevenlabs-scribe_v3",
  me_label: "Host",
  nova_fallback: true,
  summary_fallback_models: [],
  summary_model: "google-gemini-3.8-flash",
  them_label: "Guest",
  transcript_corrections: [],
  voiceprint_namespace: "team-alpha",
};

function buttonText(node: ReactTestInstance): string {
  return node.children
    .map((child) => {
      const rendered = String(child);

      return rendered === "[object Object]" ? "" : rendered;
    })
    .join("")
    .trim();
}

describe("voiceprints-ui pure helpers", () => {
  test("validates namespaces, parses aliases, detects 409 conflicts, and formats durations", () => {
    expect(isValidVoiceprintNamespace("team-alpha.1")).toBe(true);
    expect(isValidVoiceprintNamespace("-bad")).toBe(false);
    expect(isValidVoiceprintNamespace("has space")).toBe(false);

    expect(parseAliasesInput("Alex, Al; alex\nA. Rivera")).toEqual([
      "Alex",
      "Al",
      "A. Rivera",
    ]);

    expect(
      isSpeakerNameConflictError(
        "Peacockery Voice rejected the request (409): a live speaker with name 'Alex' already exists; merge speakers instead"
      )
    ).toBe(true);
    expect(
      isSpeakerRevisionConflictError(
        "Peacockery Voice rejected the request (409): expected_revision 4 did not match current revision 6"
      )
    ).toBe(true);
    expect(
      isSpeakerNameConflictError(
        "Peacockery Voice rejected the request (409): expected_revision 4 did not match current revision 6"
      )
    ).toBe(false);
    expect(isSpeakerNameConflictError("Network error")).toBe(false);

    expect(formatSpeechDuration(0)).toBe("0s");
    expect(formatSpeechDuration(42.4)).toBe("42s");
    expect(formatSpeechDuration(125)).toBe("2m 5s");
  });

  test("filters speakers and resolves merge candidates by display name", () => {
    const items: VoiceprintSpeakerItem[] = [
      {
        aliases: ["Al"],
        company: "Acme Corp",
        contact_ref: null,
        display_name: "Alex Rivera",
        email: "alex@acme.example",
        id: "spk_1",
        namespace: "team-alpha",
        notes: null,
        phone: null,
        sample_count: 2,
        source: "cloud",
        speech_seconds: 50,
        updated_at: "2026-12-16T00:00:00Z",
      },
      {
        aliases: [],
        company: "Northwind",
        contact_ref: null,
        display_name: "Morgan Lee",
        email: "morgan@northwind.example",
        id: "spk_2",
        namespace: "team-alpha",
        notes: null,
        phone: null,
        sample_count: 1,
        source: "cloud",
        speech_seconds: 20,
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];

    expect(filterVoiceprintSpeakers(items, "northwind")).toHaveLength(1);
    expect(filterVoiceprintSpeakers(items, "al acme")[0]?.id).toBe("spk_1");
    expect(findMergeCandidateByName(items, "alex rivera", "spk_2")?.id).toBe(
      "spk_1"
    );
    expect(findMergeCandidateByName(items, "alex rivera", "spk_1")).toBeNull();
  });
});

describe("VoiceprintsSection interactions", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    mockSpeakers = [
      {
        aliases: ["Alex"],
        company: "Acme Corp",
        contact_ref: null,
        display_name: "Alex Rivera",
        email: "alex@acme.example",
        id: "spk_1",
        namespace: "team-alpha",
        notes: null,
        phone: null,
        sample_count: 2,
        source: "cloud",
        speech_seconds: 50,
        updated_at: "2026-12-16T00:00:00Z",
      },
      {
        aliases: [],
        company: "Northwind Labs",
        contact_ref: null,
        display_name: "Morgan Duplicate",
        email: "morgan@northwind.example",
        id: "spk_2",
        namespace: "team-alpha",
        notes: null,
        phone: null,
        sample_count: 1,
        source: "cloud",
        speech_seconds: 20,
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];
    mockStatus = {
      enrolled_speakers: [],
      local_speakers: 0,
      model: "wespeaker-samresnet100-vb2",
      namespace: "team-alpha",
      synced_samples: 3,
      synced_speakers: 2,
      synced_updated_at: "2026-12-16T02:00:00Z",
      total_samples: 3,
    };

    voiceprintStatusMock.mockClear();
    listVoiceprintSpeakersMock.mockClear();
    syncVoiceprintGalleryMock.mockClear();
    updateVoiceprintSpeakerMock.mockReset();
    mergeVoiceprintSpeakerMock.mockClear();
    deleteVoiceprintSpeakerMock.mockClear();
    toastErrorMock.mockClear();
    toastSuccessMock.mockClear();
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  test("handles Sync Now, 409 rename conflict offering merge, and confirmed delete", async () => {
    const updateSettingsMock = mock(() => {});

    updateVoiceprintSpeakerMock.mockImplementation(async () => {
      throw new Error(
        "Peacockery Voice rejected the request (409): a live speaker with name 'Alex Rivera' already exists; merge speakers instead"
      );
    });

    await act(async () => {
      renderer = create(
        <VoiceprintsSection
          settings={BASE_SETTINGS}
          update={updateSettingsMock}
        />
      );
      await Promise.resolve();
    });

    const findButton = (label: string) =>
      renderer?.root
        .findAllByType("button")
        .find((node) => buttonText(node) === label);

    // 1. Trigger Sync Now
    await act(async () => {
      await findButton("Sync Now")?.props.onClick();
    });
    expect(syncVoiceprintGalleryMock).toHaveBeenCalledWith(false);

    // 2. Rename second speaker ("Morgan Duplicate") to "Alex Rivera" -> triggers 409 merge prompt
    const renameButtons =
      renderer?.root
        .findAllByType("button")
        .filter((node) => buttonText(node) === "Rename") ?? [];

    expect(renameButtons).toHaveLength(2);

    await act(async () => {
      renameButtons[1]?.props.onClick();
    });

    const renameInput = renderer?.root.findByProps({
      "aria-label": "New name for Morgan Duplicate",
    });

    await act(async () => {
      renameInput?.props.onChange({ target: { value: "Alex Rivera" } });
    });

    await act(async () => {
      await findButton("Save name")?.props.onClick();
    });

    expect(updateVoiceprintSpeakerMock).toHaveBeenCalledWith("spk_2", {
      display_name: "Alex Rivera",
    });

    // Click the inline 409 Merge button ("Merge into Alex Rivera")
    const mergeOfferButton = findButton("Merge into Alex Rivera");
    expect(mergeOfferButton).toBeDefined();

    await act(async () => {
      await mergeOfferButton?.props.onClick();
    });
    expect(mergeVoiceprintSpeakerMock).toHaveBeenCalledWith("spk_1", "spk_2");

    // 3. Delete first speaker with confirmation
    const deleteButtons =
      renderer?.root
        .findAllByType("button")
        .filter((node) => buttonText(node) === "Delete") ?? [];

    await act(async () => {
      deleteButtons[0]?.props.onClick();
    });

    const confirmDelete = findButton("Confirm delete");
    expect(confirmDelete).toBeDefined();

    await act(async () => {
      await confirmDelete?.props.onClick();
    });
    expect(deleteVoiceprintSpeakerMock).toHaveBeenCalledWith("spk_1");
  });

  test("sends expected_revision on speaker edits and reloads on stale-revision 409", async () => {
    const updateSettingsMock = mock(() => {});

    if (mockSpeakers[0]) {
      mockSpeakers[0].revision = 7;
    }

    updateVoiceprintSpeakerMock.mockImplementation(async () => {
      throw new Error(
        "Peacockery Voice rejected the request (409): expected_revision 7 did not match current revision 9"
      );
    });

    await act(async () => {
      renderer = create(
        <VoiceprintsSection
          settings={BASE_SETTINGS}
          update={updateSettingsMock}
        />
      );
      await Promise.resolve();
    });

    const editButtons =
      renderer?.root
        .findAllByType("button")
        .filter((node) => buttonText(node) === "Edit") ?? [];

    await act(async () => {
      editButtons[0]?.props.onClick();
    });

    const saveDetailsButton = renderer?.root
      .findAllByType("button")
      .find((node) => buttonText(node) === "Save details");

    await act(async () => {
      await saveDetailsButton?.props.onClick();
    });

    expect(updateVoiceprintSpeakerMock).toHaveBeenCalledWith("spk_1", {
      aliases: ["Alex"],
      company: "Acme Corp",
      email: "alex@acme.example",
      expected_revision: 7,
      notes: null,
      phone: null,
    });
    expect(listVoiceprintSpeakersMock.mock.calls.length).toBeGreaterThanOrEqual(
      2
    );
    expect(toastErrorMock).toHaveBeenCalled();
  });
});
