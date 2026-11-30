import type { PublicationStatus } from "@/types/voice";

export function canTogglePublication(
  status: PublicationStatus | null,
  error: string | null
): boolean {
  if (error) {
    return false;
  }

  if (status === null) {
    return true;
  }

  return (
    ["queued", "approved", "failed", "held"].includes(status.state) &&
    !status.url
  );
}
