/**
 * Pure grouping & search logic for SpeakerRenameModal so unit tests verify
 * uncapped search across current-meeting speakers, cloud voiceprints, and
 * phone contacts without needing React Native rendering.
 */

import {
  isGenericSpeakerLabel,
  type WorkspaceContact,
} from "@peacockery-meetily/shared";

import type { VoiceprintSummary } from "../db/voiceprint-db";
import { filterPhoneContacts, type PhoneContact } from "../services/contacts";
import { filterWorkspaceContacts } from "../services/workspace-sync";

export interface MeetingSpeakerOption {
  name: string;
  badge: "Suggested" | "You" | "Invitee" | "In meeting";
}

export interface SpeakerPickerSections {
  meetingOptions: MeetingSpeakerOption[];
  cloudSpeakers: VoiceprintSummary[];
  workspaceContacts: WorkspaceContact[];
  totalWorkspaceContactsCount: number;
  contacts: PhoneContact[];
  totalContactsCount: number;
  isFiltered: boolean;
}

const DEFAULT_UNFILTERED_CLOUD_LIMIT = 40;
const DEFAULT_UNFILTERED_WORKSPACE_CONTACTS_LIMIT = 25;
const DEFAULT_UNFILTERED_CONTACTS_LIMIT = 25;

export function buildSpeakerPickerSections(params: {
  currentSpeaker: string;
  query: string;
  meLabel?: string | null;
  meetingSpeakers?: readonly string[];
  meetingParticipants?: readonly string[];
  suggestedNames?: readonly string[];
  voiceprintSpeakers: readonly VoiceprintSummary[];
  workspaceContacts?: readonly WorkspaceContact[];
  phoneContacts: readonly PhoneContact[];
}): SpeakerPickerSections {
  const currentLow = params.currentSpeaker.trim().toLowerCase();
  const trimmedQuery = params.query.trim();
  const queryLow = trimmedQuery.toLowerCase();
  const effectiveQuery =
    !queryLow || queryLow === currentLow ? "" : queryLow;
  const isFiltered = effectiveQuery.length > 0;

  // 1. Current meeting / voiceprint suggestions
  const meetingSeen = new Set<string>();
  const meetingOptions: MeetingSpeakerOption[] = [];

  const pushMeeting = (
    raw: string | null | undefined,
    badge: MeetingSpeakerOption["badge"]
  ) => {
    const cleaned = raw?.trim();
    if (!cleaned) return;
    const low = cleaned.toLowerCase();
    if (low === currentLow || meetingSeen.has(low)) return;
    if (isGenericSpeakerLabel(cleaned)) return;
    if (isFiltered && !low.includes(effectiveQuery)) return;
    meetingSeen.add(low);
    meetingOptions.push({ name: cleaned, badge });
  };

  for (const name of params.suggestedNames ?? []) {
    pushMeeting(name, "Suggested");
  }
  if (params.meLabel && params.meLabel.trim() !== "Me") {
    pushMeeting(params.meLabel, "You");
  }
  for (const name of params.meetingParticipants ?? []) {
    pushMeeting(name, "Invitee");
  }
  for (const name of params.meetingSpeakers ?? []) {
    pushMeeting(name, "In meeting");
  }

  // 2. Cloud Voiceprints (match across display_name, company, email, aliases)
  const matchingCloud = params.voiceprintSpeakers.filter((spk) => {
    const nameLow = spk.speaker_name.trim().toLowerCase();
    if (!nameLow || nameLow === currentLow) return false;
    if (!isFiltered) return true;
    if (nameLow.includes(effectiveQuery)) return true;
    if (spk.company?.toLowerCase().includes(effectiveQuery)) return true;
    if (spk.email?.toLowerCase().includes(effectiveQuery)) return true;
    if (
      spk.aliases.some((alias) => alias.toLowerCase().includes(effectiveQuery))
    ) {
      return true;
    }
    return false;
  });

  if (isFiltered) {
    matchingCloud.sort((a, b) => {
      const aLow = a.speaker_name.toLowerCase();
      const bLow = b.speaker_name.toLowerCase();
      const aScore = aLow === effectiveQuery ? 0 : aLow.startsWith(effectiveQuery) ? 1 : 2;
      const bScore = bLow === effectiveQuery ? 0 : bLow.startsWith(effectiveQuery) ? 1 : 2;
      return (
        aScore - bScore ||
        a.speaker_name.localeCompare(b.speaker_name, undefined, {
          sensitivity: "base",
        })
      );
    });
  }

  // Never cap cloud voiceprint results when user types a filter!
  const cloudSpeakers = isFiltered
    ? matchingCloud
    : matchingCloud.slice(0, DEFAULT_UNFILTERED_CLOUD_LIMIT);

  // 3. Workspace Contacts (preserve exact case-sensitive id; never collapse distinct same-name people)
  const rawWorkspaceContacts = params.workspaceContacts ?? [];
  const workspaceContacts = filterWorkspaceContacts(
    rawWorkspaceContacts,
    effectiveQuery,
    {
      limit: isFiltered ? undefined : DEFAULT_UNFILTERED_WORKSPACE_CONTACTS_LIMIT,
    }
  ).filter((c) => c.display_name.trim().toLowerCase() !== currentLow);

  // 4. Phone Contacts (never cap at 14 when searching; cap unfiltered list for responsiveness)
  const contacts = filterPhoneContacts(params.phoneContacts, effectiveQuery, {
    limit: isFiltered ? undefined : DEFAULT_UNFILTERED_CONTACTS_LIMIT,
  }).filter((c) => c.name.trim().toLowerCase() !== currentLow);

  return {
    meetingOptions,
    cloudSpeakers,
    workspaceContacts,
    totalWorkspaceContactsCount: rawWorkspaceContacts.length,
    contacts,
    totalContactsCount: params.phoneContacts.length,
    isFiltered,
  };
}

/**
 * Filter cloud merge targets for `VoiceprintSpeakerSheet` without any truncation cap.
 */
export function filterMergeCandidates(
  allSpeakers: readonly VoiceprintSummary[],
  currentSpeakerId: string | null | undefined,
  query: string
): VoiceprintSummary[] {
  if (!currentSpeakerId) return [];
  const q = query.trim().toLowerCase();
  return allSpeakers.filter((candidate) => {
    if (!candidate.id || candidate.id === currentSpeakerId) return false;
    if (!q) return true;
    return (
      candidate.speaker_name.toLowerCase().includes(q) ||
      (candidate.company?.toLowerCase().includes(q) ?? false) ||
      (candidate.email?.toLowerCase().includes(q) ?? false) ||
      candidate.aliases.some((alias) => alias.toLowerCase().includes(q))
    );
  });
}

export interface SpeakerRenameSubmitSelection {
  name: string;
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contactRef?: string | null;
}

/**
 * Pure async submission state machine for `SpeakerRenameModal`:
 * - Guards against double-submit via synchronous `inFlightRef`.
 * - Awaits the persistence callback before closing.
 * - Keeps the modal open and surfaces an inline error message on failure.
 */
export async function executeSpeakerRenameSubmit(params: {
  inFlightRef: { current: boolean };
  fromSpeaker: string;
  selection: SpeakerRenameSubmitSelection;
  onConfirm: (
    fromSpeaker: string,
    selection: SpeakerRenameSubmitSelection
  ) => void | Promise<void>;
  onSubmittingChange: (submitting: boolean) => void;
  onError: (message: string | null) => void;
  onClose: () => void;
}): Promise<boolean> {
  if (params.inFlightRef.current) {
    return false;
  }
  params.inFlightRef.current = true;
  params.onSubmittingChange(true);
  params.onError(null);
  try {
    await params.onConfirm(params.fromSpeaker, params.selection);
    params.onClose();
    return true;
  } catch (err) {
    const message =
      err instanceof Error && err.message.trim()
        ? err.message.trim()
        : "Could not save speaker rename. Please try again.";
    params.onError(message);
    return false;
  } finally {
    params.inFlightRef.current = false;
    params.onSubmittingChange(false);
  }
}
