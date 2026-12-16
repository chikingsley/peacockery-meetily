import { useColorScheme } from "react-native";
import { speakerColorIndex } from "@peacockery-meetily/shared";

export interface ThemePalette {
  isDark: boolean;
  bg: string;
  surface: string;
  surfaceElevated: string;
  surfaceMuted: string;
  border: string;
  borderStrong: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  primary: string;
  primaryText: string;
  primarySoft: string;
  accent: string;
  accentSoft: string;
  danger: string;
  dangerSoft: string;
  warning: string;
  warningSoft: string;
  success: string;
  successSoft: string;
  tabBarBg: string;
  shadowColor: string;
}

export const LIGHT_THEME: ThemePalette = {
  isDark: false,
  bg: "#F8FAFC",
  surface: "#FFFFFF",
  surfaceElevated: "#FFFFFF",
  surfaceMuted: "#F1F5F9",
  border: "#E2E8F0",
  borderStrong: "#CBD5E1",
  text: "#0F172A",
  textSecondary: "#475569",
  textMuted: "#64748B",
  primary: "#2563EB",
  primaryText: "#FFFFFF",
  primarySoft: "#EFF6FF",
  accent: "#0D9488",
  accentSoft: "#F0FDFA",
  danger: "#DC2626",
  dangerSoft: "#FEF2F2",
  warning: "#D97706",
  warningSoft: "#FFFBEB",
  success: "#16A34A",
  successSoft: "#F0FDF4",
  tabBarBg: "#FFFFFF",
  shadowColor: "#0F172A",
};

export const DARK_THEME: ThemePalette = {
  isDark: true,
  bg: "#090D16",
  surface: "#111827",
  surfaceElevated: "#172033",
  surfaceMuted: "#1E293B",
  border: "#1F2937",
  borderStrong: "#334155",
  text: "#F8FAFC",
  textSecondary: "#CBD5E1",
  textMuted: "#94A3B8",
  primary: "#3B82F6",
  primaryText: "#FFFFFF",
  primarySoft: "#172554",
  accent: "#14B8A6",
  accentSoft: "#134E4A",
  danger: "#EF4444",
  dangerSoft: "#450A0A",
  warning: "#F59E0B",
  warningSoft: "#451A03",
  success: "#22C55E",
  successSoft: "#052E16",
  tabBarBg: "#0D1321",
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
  { bg: "#D1FAE5", text: "#065F46", dot: "#10B981" }, // emerald
  { bg: "#FEF3C7", text: "#92400E", dot: "#F59E0B" }, // amber
  { bg: "#F3E8FF", text: "#6B21A8", dot: "#A855F7" }, // purple
  { bg: "#FFE4E6", text: "#9F1239", dot: "#F43F5E" }, // rose
  { bg: "#CFFAFE", text: "#155E75", dot: "#06B6D4" }, // cyan
  { bg: "#ECFCCB", text: "#3F6212", dot: "#84CC16" }, // lime
];

const DARK_SPEAKER_PALETTE: SpeakerChipColors[] = [
  { bg: "#064E3B", text: "#A7F3D0", dot: "#34D399" },
  { bg: "#78350F", text: "#FDE68A", dot: "#FBBF24" },
  { bg: "#581C87", text: "#E9D5FF", dot: "#C084FC" },
  { bg: "#881337", text: "#FECDD3", dot: "#FB7185" },
  { bg: "#164E63", text: "#A5F3FC", dot: "#22D3EE" },
  { bg: "#365314", text: "#D9F99D", dot: "#A3E635" },
];

const ME_LIGHT: SpeakerChipColors = {
  bg: "#DBEAFE",
  text: "#1E40AF",
  dot: "#3B82F6",
};

const ME_DARK: SpeakerChipColors = {
  bg: "#1E3A8A",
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
