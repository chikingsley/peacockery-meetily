import { describe, expect, test } from "bun:test";

import type { PublicationState, PublicationStatus } from "@/types/voice";

import { canTogglePublication } from "./publication";

function status(
  state: PublicationState,
  url: string | null = null
): PublicationStatus {
  return {
    bytes_sent: 0,
    error: null,
    state,
    total_bytes: 0,
    url,
  };
}

describe("canTogglePublication", () => {
  test("allows toggling when local-only or pending without an upload URL", () => {
    expect(canTogglePublication(null, null)).toBe(true);
    expect(canTogglePublication(status("queued"), null)).toBe(true);
    expect(canTogglePublication(status("approved"), null)).toBe(true);
    expect(canTogglePublication(status("held"), null)).toBe(true);
    expect(canTogglePublication(status("failed"), null)).toBe(true);
  });

  test("locks toggling when upload has started, completed, has a URL, or errored", () => {
    expect(
      canTogglePublication(
        status("failed", "https://cica.grassinside.com/#meetings/up-1"),
        null
      )
    ).toBe(false);
    expect(canTogglePublication(status("uploading"), null)).toBe(false);
    expect(canTogglePublication(status("processing"), null)).toBe(false);
    expect(canTogglePublication(status("published"), null)).toBe(false);
    expect(canTogglePublication(status("linked"), null)).toBe(false);
    expect(canTogglePublication(status("partial"), null)).toBe(false);
    expect(canTogglePublication(null, "Failed to load")).toBe(false);
    expect(canTogglePublication(status("queued"), "Failed to load")).toBe(
      false
    );
  });
});
