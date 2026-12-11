import { ALL_SYSTEM_DEVICE, CHROME_APP_DEVICE } from "@/types/voice";
import type { AudioDevice } from "@/types/voice";

/** Pseudo device selection values (`<name> (output)`). */
export const ALL_SYSTEM_SELECTION = `${ALL_SYSTEM_DEVICE} (output)`;
export const CHROME_APP_SELECTION = `${CHROME_APP_DEVICE} (output)`;

/** Selection value sent to Rust: the device name plus its direction, e.g. "Headset (Jabra) (input)". */
export function deviceValue(device: AudioDevice): string {
  return `${device.name} (${device.device_type.toLowerCase()})`;
}

/** Display name: the label Rust sends for pseudo devices such as `app:chrome`, else the name. */
export function deviceLabel(device: AudioDevice): string {
  return device.label || device.name;
}

/** Label of a stored selection value ("<name> (input|output)"); "Default" when none. */
export function selectionLabel(
  value: string | null,
  devices: AudioDevice[]
): string {
  if (!value) {
    return "Default";
  }

  const device = devices.find((d) => deviceValue(d) === value);

  return device
    ? deviceLabel(device)
    : value.replace(/ \((input|output)\)$/, "");
}

const WINDOWS_ENDPOINT_PREFIX =
  /^(?:Headset Microphone|Headset Earphone|Microphone Array|Microphone|Headphones|Headset|Speakers|Line In|Line Out|Digital Output|Output)\s*\((.+)\)$/i;

/** Compact a verbose Windows WASAPI endpoint name for fixed-width footer tiles. */
export function shortHardwareName(raw: string): string {
  const stripped = raw.trim().replace(/ \((input|output)\)$/, "");
  const wrapped = stripped.match(WINDOWS_ENDPOINT_PREFIX);

  const core = (wrapped?.[1] ?? stripped)
    .replaceAll(/\((?:R|TM|C)\)|[®™]/gi, "")
    .replaceAll(/\s+/g, " ")
    .trim();

  return core || stripped;
}

/** Compact label for the live bottom audio strip (full name stays in tooltip and popover). */
export function compactDeviceLabel(
  value: string | null,
  devices: AudioDevice[],
  kind: "mic" | "system",
  activeMicName?: string | null
): string {
  if (kind === "system") {
    if (!value || value === ALL_SYSTEM_SELECTION) {
      return "All audio";
    }

    if (value === CHROME_APP_SELECTION) {
      return "Chrome audio";
    }

    return shortHardwareName(selectionLabel(value, devices));
  }

  if (activeMicName?.trim()) {
    return shortHardwareName(activeMicName);
  }

  if (!value) {
    return "Default mic";
  }

  return shortHardwareName(selectionLabel(value, devices));
}

/** The device Start records from: the selection while it is connected, else null (the
 * Windows default). */
export function connectedSelection(
  value: string | null,
  devices: AudioDevice[]
): string | null {
  return value && devices.some((d) => deviceValue(d) === value) ? value : null;
}

const HEADSET_KEYWORDS = [
  "headset",
  "jabra",
  "airpods",
  "earpods",
  "bluetooth",
  "wireless",
  "hands-free",
  "bose",
  "sony",
  "beats",
  "buds",
  "galaxy",
  "poly",
  "plantronics",
  "sennheiser",
  "epos",
  "logi zone",
  "shokz",
  "aftershokz",
];

/** Mirrors Rust `mic_processing::is_headset_mic` for live UI status hints. */
export function isHeadsetMic(name: string | null | undefined): boolean {
  if (!name) {
    return false;
  }

  const lower = name.toLowerCase();

  return HEADSET_KEYWORDS.some((needle) => lower.includes(needle));
}

export function inputDevices(devices: AudioDevice[]): AudioDevice[] {
  return devices.filter((d) => d.device_type === "Input");
}

/** System sources with `app:system` first, then `app:chrome`, then endpoints. */
export function systemDevices(devices: AudioDevice[]): AudioDevice[] {
  const rank = (name: string) => {
    if (name === ALL_SYSTEM_DEVICE) {
      return 2;
    }

    if (name === CHROME_APP_DEVICE) {
      return 1;
    }

    return 0;
  };

  return devices
    .filter((d) => d.device_type === "Output")
    .toSorted((a, b) => rank(b.name) - rank(a.name));
}
