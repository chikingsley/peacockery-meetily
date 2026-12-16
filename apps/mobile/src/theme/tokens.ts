import { useColorScheme } from "react-native";
import { speakerColorIndex } from "@peacockery-meetily/shared";

export interface ThemePalette {
  isDark: boolean;
  bg: string;
  surface: string;
  surfaceElevated: string;
  surfaceMuted: string;
  surfacePressed: string;
  border: string;
  borderStrong: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  primary: string;
  primaryText: string;
  primarySoft: string;
  primaryInk: string;
  accent: string;
  accentSoft: string;
  accentBorder: string;
  danger: string;
  dangerSoft: string;
  warning: string;
  warningSoft: string;
  success: string;
  successSoft: string;
  tabBarBg: string;
  scrim: string;
  shadowColor: string;
}

export const LIGHT_THEME: ThemePalette = {
  isDark: false,
  bg: "#FFFFFF",
  surface: "#F8F8FA",
  surfaceElevated: "#FFFFFF",
  surfaceMuted: "#F1F1F4",
  surfacePressed: "rgba(9,9,11,0.04)",
  border: "rgba(9,9,11,0.08)",
  borderStrong: "rgba(9,9,11,0.15)",
  text: "#09090B",
  textSecondary: "#52525B",
  textMuted: "#8E8E93",
  primary: "#09090B",
  primaryText: "#FAFAFA",
  primarySoft: "rgba(9,9,11,0.06)",
  primaryInk: "#09090B",
  accent: "#0D9488",
  accentSoft: "rgba(13,148,136,0.09)",
  accentBorder: "rgba(13,148,136,0.24)",
  danger: "#DC2626",
  dangerSoft: "rgba(220,38,38,0.09)",
  warning: "#D97706",
  warningSoft: "rgba(217,119,6,0.09)",
  success: "#16A34A",
  successSoft: "rgba(22,163,74,0.09)",
  tabBarBg: "#FFFFFF",
  scrim: "rgba(0,0,0,0.42)",
  shadowColor: "#09090B",
};

export const DARK_THEME: ThemePalette = {
  isDark: true,
  bg: "#0A0A0B",
  surface: "#111113",
  surfaceElevated: "#161618",
  surfaceMuted: "#1C1C1F",
  surfacePressed: "rgba(255,255,255,0.05)",
  border: "rgba(255,255,255,0.08)",
  borderStrong: "rgba(255,255,255,0.14)",
  text: "#F4F4F5",
  textSecondary: "#A1A1AA",
  textMuted: "#71717A",
  primary: "#FAFAFA",
  primaryText: "#09090B",
  primarySoft: "rgba(255,255,255,0.08)",
  primaryInk: "#F4F4F5",
  accent: "#2DD4BF",
  accentSoft: "rgba(45,212,191,0.11)",
  accentBorder: "rgba(45,212,191,0.28)",
  danger: "#EF4444",
  dangerSoft: "rgba(239,68,68,0.12)",
  warning: "#F59E0B",
  warningSoft: "rgba(245,158,11,0.12)",
  success: "#22C55E",
  successSoft: "rgba(34,197,94,0.12)",
  tabBarBg: "#0A0A0B",
  scrim: "rgba(0,0,0,0.68)",
  shadowColor: "#000000",
};

export function useTheme(): ThemePalette {
  const scheme = useColorScheme();
  return scheme === "dark" ? DARK_THEME : LIGHT_THEME;
}

export interface SpeakerChipColors {
  bg: string;
  text: string;
  dot: string;
}

const LIGHT_SPEAKER_PALETTE: SpeakerChipColors[] = [
  { bg: "rgba(16,185,129,0.10)", text: "#047857", dot: "#10B981" },
  { bg: "rgba(217,119,6,0.10)", text: "#B45309", dot: "#D97706" },
  { bg: "rgba(124,58,237,0.10)", text: "#6D28D9", dot: "#7C3AED" },
  { bg: "rgba(225,29,72,0.10)", text: "#BE123C", dot: "#E11D48" },
  { bg: "rgba(2,132,199,0.10)", text: "#0369A1", dot: "#0284C7" },
  { bg: "rgba(101,163,13,0.10)", text: "#4D7C0F", dot: "#65A30D" },
];

const DARK_SPEAKER_PALETTE: SpeakerChipColors[] = [
  { bg: "rgba(52,211,153,0.12)", text: "#A7F3D0", dot: "#34D399" },
  { bg: "rgba(251,191,36,0.12)", text: "#FDE68A", dot: "#FBBF24" },
  { bg: "rgba(167,139,250,0.12)", text: "#DDD6FE", dot: "#A78BFA" },
  { bg: "rgba(251,113,133,0.12)", text: "#FECDD3", dot: "#FB7185" },
  { bg: "rgba(56,189,248,0.12)", text: "#BAE6FD", dot: "#38BDF8" },
  { bg: "rgba(163,230,53,0.12)", text: "#D9F99D", dot: "#A3E635" },
];

const ME_LIGHT: SpeakerChipColors = {
  bg: "rgba(37,99,235,0.10)",
  text: "#1D4ED8",
  dot: "#2563EB",
};

const ME_DARK: SpeakerChipColors = {
  bg: "rgba(96,165,250,0.12)",
  text: "#BFDBFE",
  dot: "#60A5FA",
};

export function getSpeakerChipColors(
  speaker: string,
  isDark: boolean,
  meLabel = "Me"
): SpeakerChipColors {
  const palette = isDark ? DARK_SPEAKER_PALETTE : LIGHT_SPEAKER_PALETTE;
  const idx = speakerColorIndex(speaker, palette.length, meLabel);
  if (idx === -1) {
    return isDark ? ME_DARK : ME_LIGHT;
  }
  return palette[idx] ?? palette[0];
}
