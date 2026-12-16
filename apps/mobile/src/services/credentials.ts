import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  DEFAULT_VOICE_BASE_URL,
  DEFAULT_VOICEPRINT_NAMESPACE,
  isCaptionTranslationMode,
  isValidVoiceprintNamespace,
  maskApiKey,
  redeemActivationCode,
  VoiceApiClient,
  type CaptionTranslationMode,
} from "@peacockery-meetily/shared";

import { getLocalDevSeed } from "../config/local-seed";
import { getSetting, setSetting } from "../db/database";

const SECURE_API_KEY = "peacockery_meetily_voice_api_key";
const SECURE_INSTALL_ID = "peacockery_meetily_installation_id";

export interface MobileSettings {
  baseUrl: string;
  recipient: string | null;
  liveModel: string;
  novaFallback: boolean;
  summaryModel: string;
  language: string;
  captionTranslationMode: CaptionTranslationMode;
  translateLiveInterim: boolean;
  meLabel: string;
  voiceprintNamespace: string;
}

export const DEFAULT_MOBILE_SETTINGS: MobileSettings = {
  baseUrl: DEFAULT_VOICE_BASE_URL,
  recipient: null,
  liveModel: "elevenlabs-scribe_v3",
  novaFallback: true,
  summaryModel: "google-gemini-3.8-flash",
  language: "auto",
  captionTranslationMode: "both",
  translateLiveInterim: true,
  meLabel: "Me",
  voiceprintNamespace: DEFAULT_VOICEPRINT_NAMESPACE,
};

function generateUuidV4(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function getOrCreateInstallationId(): Promise<string> {
  try {
    const existing = await SecureStore.getItemAsync(SECURE_INSTALL_ID);
    if (existing && existing.length >= 20) {
      return existing;
    }
    const fresh = generateUuidV4();
    await SecureStore.setItemAsync(SECURE_INSTALL_ID, fresh);
    return fresh;
  } catch {
    const existing = await getSetting("installation_id");
    if (existing && existing.length >= 20) {
      return existing;
    }
    const fresh = generateUuidV4();
    await setSetting("installation_id", fresh);
    return fresh;
  }
}

export async function readApiKey(): Promise<string | null> {
  try {
    const stored = await SecureStore.getItemAsync(SECURE_API_KEY);
    if (stored && stored.trim()) {
      return stored.trim();
    }
  } catch {
    // Fallback below.
  }
  const seed = getLocalDevSeed();
  if (seed.apiKey && seed.apiKey.trim()) {
    return seed.apiKey.trim();
  }
  return null;
}

export async function storeApiKey(apiKey: string): Promise<void> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    await SecureStore.deleteItemAsync(SECURE_API_KEY).catch(() => {});
    return;
  }
  await SecureStore.setItemAsync(SECURE_API_KEY, trimmed);
}

export async function getApiKeyStatus(): Promise<{
  configured: boolean;
  masked: string | null;
}> {
  const key = await readApiKey();
  if (!key) {
    return { configured: false, masked: null };
  }
  return { configured: true, masked: maskApiKey(key) };
}

export async function loadMobileSettings(): Promise<MobileSettings> {
  const seed = getLocalDevSeed();

  // Bootstrap API key + baseUrl from local dev seed on first launch (if not yet configured).
  try {
    const existingKey = await SecureStore.getItemAsync(SECURE_API_KEY);
    if (!existingKey && seed.apiKey) {
      await SecureStore.setItemAsync(SECURE_API_KEY, seed.apiKey);
      if (seed.baseUrl) {
        const curBase = await getSetting("base_url");
        if (!curBase) {
          await setSetting("base_url", seed.baseUrl);
        }
      }
      if (seed.recipient) {
        const curRecipient = await getSetting("recipient");
        if (!curRecipient) {
          await setSetting("recipient", seed.recipient);
        }
      }
    }
  } catch {
    // Ignore SecureStore seed bootstrap issues in non-native environments.
  }

  const [
    baseUrl,
    recipient,
    liveModel,
    novaFallback,
    summaryModel,
    language,
    captionMode,
    translateLiveInterim,
    meLabel,
    storedNamespace,
  ] = await Promise.all([
    getSetting("base_url"),
    getSetting("recipient"),
    getSetting("live_model"),
    getSetting("nova_fallback"),
    getSetting("summary_model"),
    getSetting("language"),
    getSetting("caption_translation_mode"),
    getSetting("translate_live_interim"),
    getSetting("me_label"),
    getSetting("voiceprint_namespace"),
  ]);

  const seedRecipient = seed.recipient?.trim() || null;
  if (!meLabel && seedRecipient) {
    await setSetting("me_label", seedRecipient);
  }

  const rawSeedNamespace = seed.voiceprints?.namespace?.trim() || null;
  const seedNamespace =
    rawSeedNamespace && isValidVoiceprintNamespace(rawSeedNamespace)
      ? rawSeedNamespace
      : null;
  const validStoredNamespace =
    storedNamespace && isValidVoiceprintNamespace(storedNamespace)
      ? storedNamespace.trim()
      : null;
  if (!validStoredNamespace && seedNamespace) {
    await setSetting("voiceprint_namespace", seedNamespace);
  }

  return {
    baseUrl: baseUrl || seed.baseUrl || DEFAULT_MOBILE_SETTINGS.baseUrl,
    recipient: recipient || seedRecipient || null,
    liveModel: liveModel || DEFAULT_MOBILE_SETTINGS.liveModel,
    novaFallback:
      novaFallback === null
        ? DEFAULT_MOBILE_SETTINGS.novaFallback
        : novaFallback === "true",
    summaryModel: summaryModel || DEFAULT_MOBILE_SETTINGS.summaryModel,
    language: language || DEFAULT_MOBILE_SETTINGS.language,
    captionTranslationMode: isCaptionTranslationMode(captionMode)
      ? captionMode
      : DEFAULT_MOBILE_SETTINGS.captionTranslationMode,
    translateLiveInterim:
      translateLiveInterim === null
        ? DEFAULT_MOBILE_SETTINGS.translateLiveInterim
        : translateLiveInterim === "true",
    meLabel: meLabel || seedRecipient || DEFAULT_MOBILE_SETTINGS.meLabel,
    voiceprintNamespace:
      validStoredNamespace ||
      seedNamespace ||
      DEFAULT_MOBILE_SETTINGS.voiceprintNamespace,
  };
}

export async function saveMobileSettingsPatch(
  patch: Partial<MobileSettings>
): Promise<MobileSettings> {
  const writes: Promise<void>[] = [];
  if (patch.baseUrl !== undefined) {
    writes.push(setSetting("base_url", patch.baseUrl.trim()));
  }
  if (patch.recipient !== undefined) {
    writes.push(setSetting("recipient", patch.recipient ?? ""));
  }
  if (patch.liveModel !== undefined) {
    writes.push(setSetting("live_model", patch.liveModel));
  }
  if (patch.novaFallback !== undefined) {
    writes.push(setSetting("nova_fallback", String(patch.novaFallback)));
  }
  if (patch.summaryModel !== undefined) {
    writes.push(setSetting("summary_model", patch.summaryModel));
  }
  if (patch.language !== undefined) {
    writes.push(setSetting("language", patch.language));
  }
  if (patch.captionTranslationMode !== undefined) {
    writes.push(
      setSetting("caption_translation_mode", patch.captionTranslationMode)
    );
  }
  if (patch.translateLiveInterim !== undefined) {
    writes.push(
      setSetting("translate_live_interim", String(patch.translateLiveInterim))
    );
  }
  if (patch.meLabel !== undefined) {
    writes.push(setSetting("me_label", patch.meLabel));
  }
  if (patch.voiceprintNamespace !== undefined) {
    const trimmed = patch.voiceprintNamespace.trim();
    const nextNamespace =
      trimmed && isValidVoiceprintNamespace(trimmed)
        ? trimmed
        : DEFAULT_VOICEPRINT_NAMESPACE;
    writes.push(setSetting("voiceprint_namespace", nextNamespace));
  }
  await Promise.all(writes);
  return loadMobileSettings();
}

export async function createVoiceClient(
  settingsOverride?: Partial<MobileSettings>
): Promise<VoiceApiClient | null> {
  const apiKey = await readApiKey();
  if (!apiKey) {
    return null;
  }
  const settings = settingsOverride?.baseUrl
    ? settingsOverride
    : await loadMobileSettings();
  const installationId = await getOrCreateInstallationId();
  return new VoiceApiClient({
    baseUrl: settings.baseUrl || DEFAULT_VOICE_BASE_URL,
    apiKey,
    appId: "peacockery-meetily-mobile",
    appVersion: "0.1.0",
    platform: Platform.OS,
    installationId,
  });
}

export async function activateWithInviteCode(code: string): Promise<{
  recipient: string;
  baseUrl: string;
}> {
  const installationId = await getOrCreateInstallationId();
  const activation = await redeemActivationCode(code, installationId);

  const client = new VoiceApiClient({
    baseUrl: activation.base_url,
    apiKey: activation.api_key,
    appId: "peacockery-meetily-mobile",
    appVersion: "0.1.0",
    platform: Platform.OS,
    installationId,
  });

  // Verify the redeemed credential works before committing it.
  await client.models();

  await storeApiKey(activation.api_key);
  const existingMeLabel = await getSetting("me_label");
  const patch: Partial<MobileSettings> = {
    baseUrl: activation.base_url,
    recipient: activation.recipient,
  };
  if (!existingMeLabel && activation.recipient.trim()) {
    patch.meLabel = activation.recipient.trim();
  }
  await saveMobileSettingsPatch(patch);

  return {
    recipient: activation.recipient,
    baseUrl: activation.base_url,
  };
}
