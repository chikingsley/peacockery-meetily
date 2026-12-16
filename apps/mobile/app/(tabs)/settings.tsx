import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import {
  CAPTION_TRANSLATION_OPTIONS,
  CURATED_LIVE_MODELS,
  formatDurationLabel,
} from "@peacockery-meetily/shared";

import {
  activateWithInviteCode,
  storeApiKey,
} from "../../src/services/credentials";
import {
  bootstrapSeededVoiceprints,
  importVoiceprintsJson,
} from "../../src/services/voiceprints";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

export default function SettingsScreen() {
  const theme = useTheme();
  const {
    settings,
    keyStatus,
    voiceClient,
    voiceprints,
    updateSettings,
    setTranslationMode,
    refreshCredentials,
    refreshVoiceprints,
  } = useApp();

  const [inviteCode, setInviteCode] = useState("");
  const [activating, setActivating] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [showManualAuth, setShowManualAuth] = useState(false);
  const [manualBaseUrl, setManualBaseUrl] = useState(settings.baseUrl);
  const [manualApiKey, setManualApiKey] = useState("");
  const [speakerFilter, setSpeakerFilter] = useState("");
  const [importingVp, setImportingVp] = useState(false);

  const filteredSpeakers = useMemo(() => {
    const q = speakerFilter.trim().toLowerCase();
    if (!q) return voiceprints.speakers.slice(0, 30);
    return voiceprints.speakers
      .filter((s) => s.speaker_name.toLowerCase().includes(q))
      .slice(0, 50);
  }, [voiceprints.speakers, speakerFilter]);

  const handleActivate = async () => {
    const cleaned = inviteCode.replace(/[\s-]+/g, "");
    if (!/^\d{8}$/.test(cleaned)) {
      Alert.alert(
        "Invalid code",
        "Enter the 8-digit activation code from Meetily."
      );
      return;
    }
    setActivating(true);
    try {
      const result = await activateWithInviteCode(cleaned);
      await refreshCredentials();
      setInviteCode("");
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      Alert.alert(
        "Activated",
        `Connected as ${result.recipient} (${result.baseUrl}).`
      );
    } catch (error) {
      Alert.alert(
        "Activation failed",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setActivating(false);
    }
  };

  const handleTestConnection = async () => {
    if (!voiceClient) {
      setTestResult("Not configured. Enter an activation code first.");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await voiceClient.testConnection();
      if (res.ok) {
        setTestResult(
          `Connected (${res.environment ?? "voice"}) · ${res.latencyMs} ms`
        );
      } else {
        setTestResult(`Failed: ${res.error ?? "Unable to reach server"}`);
      }
    } finally {
      setTesting(false);
    }
  };

  const handleSaveManual = async () => {
    if (manualBaseUrl.trim()) {
      await updateSettings({ baseUrl: manualBaseUrl.trim() });
    }
    if (manualApiKey.trim()) {
      await storeApiKey(manualApiKey.trim());
      setManualApiKey("");
    }
    await refreshCredentials();
    setShowManualAuth(false);
    Alert.alert("Saved", "Server settings updated.");
  };

  const handleImportVoiceprints = async () => {
    setImportingVp(true);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ["application/json", "text/plain", "*/*"],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]?.uri) {
        return;
      }
      const file = new File(picked.assets[0].uri);
      const rawText = await file.text();
      const res = await importVoiceprintsJson(rawText);
      await refreshVoiceprints();
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      Alert.alert(
        "Voiceprints imported",
        `Loaded ${res.imported} samples (${res.speakerCount} speakers total).`
      );
    } catch (error) {
      Alert.alert(
        "Import failed",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setImportingVp(false);
    }
  };

  const handleReseedVoiceprints = async () => {
    setImportingVp(true);
    try {
      const res = await bootstrapSeededVoiceprints();
      await refreshVoiceprints();
      Alert.alert(
        "Voiceprints refreshed",
        `${res.speakerCount} speakers (${res.sampleCount} samples) ready on device.`
      );
    } finally {
      setImportingVp(false);
    }
  };

  return (
    <SafeAreaView
      edges={["top"]}
      style={[styles.safe, { backgroundColor: theme.bg }]}
    >
      <View style={[styles.header, { backgroundColor: theme.bg }]}>
        <Text style={[styles.heading, { color: theme.text }]}>Settings</Text>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* CONNECTION */}
        <View style={styles.section}>
          <Text style={[styles.sectionHeader, { color: theme.textMuted }]}>
            CONNECTION
          </Text>
          <View
            style={[
              styles.group,
              {
                backgroundColor: theme.surface,
                borderColor: theme.border,
              },
            ]}
          >
            <View
              style={[styles.kvRow, { borderBottomColor: theme.border }]}
            >
              <Text style={[styles.kvLabel, { color: theme.textSecondary }]}>
                Server
              </Text>
              <Text
                style={[styles.kvValue, { color: theme.text }]}
                numberOfLines={1}
              >
                {settings.baseUrl.replace(/^https?:\/\//, "")}
              </Text>
            </View>
            <View
              style={[styles.kvRow, { borderBottomColor: theme.border }]}
            >
              <Text style={[styles.kvLabel, { color: theme.textSecondary }]}>
                Account
              </Text>
              <Text style={[styles.kvValue, { color: theme.text }]}>
                {settings.recipient ??
                  (keyStatus.configured ? "Connected" : "Not activated")}
              </Text>
            </View>
            <View
              style={[styles.kvRow, { borderBottomColor: theme.border }]}
            >
              <Text style={[styles.kvLabel, { color: theme.textSecondary }]}>
                API Key
              </Text>
              <Text
                style={[
                  styles.kvValue,
                  {
                    color: keyStatus.configured ? theme.success : theme.danger,
                  },
                ]}
              >
                {keyStatus.configured ? keyStatus.masked : "Missing"}
              </Text>
            </View>

            <View
              style={[styles.blockPad, { borderBottomColor: theme.border }]}
            >
              <View style={styles.btnRow}>
                <Pressable
                  onPress={() => void handleTestConnection()}
                  disabled={testing}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.surfaceMuted,
                      borderColor: theme.borderStrong,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  {testing ? (
                    <ActivityIndicator size="small" color={theme.text} />
                  ) : (
                    <Text
                      style={[styles.secondaryBtnText, { color: theme.text }]}
                    >
                      Test Connection
                    </Text>
                  )}
                </Pressable>

                <Pressable
                  onPress={() => {
                    setManualBaseUrl(settings.baseUrl);
                    setShowManualAuth((v) => !v);
                  }}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.surfaceMuted,
                      borderColor: theme.border,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.secondaryBtnText,
                      { color: theme.textSecondary },
                    ]}
                  >
                    {showManualAuth ? "Hide Manual" : "Manual Config"}
                  </Text>
                </Pressable>
              </View>

              {testResult && (
                <Text
                  style={[
                    styles.testResult,
                    {
                      color: testResult.startsWith("Connected")
                        ? theme.success
                        : theme.danger,
                    },
                  ]}
                >
                  {testResult}
                </Text>
              )}
            </View>

            <View style={styles.blockPadLast}>
              <Text style={[styles.subLabel, { color: theme.textSecondary }]}>
                8-Digit Invite Code
              </Text>
              <View style={styles.inviteRow}>
                <TextInput
                  value={inviteCode}
                  onChangeText={setInviteCode}
                  placeholder="1234 5678"
                  placeholderTextColor={theme.textMuted}
                  keyboardType="number-pad"
                  maxLength={11}
                  style={[
                    styles.input,
                    {
                      flex: 1,
                      backgroundColor: theme.surfaceMuted,
                      borderColor: theme.border,
                      color: theme.text,
                    },
                  ]}
                />
                <Pressable
                  onPress={() => void handleActivate()}
                  disabled={activating}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    {
                      backgroundColor: theme.primary,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  {activating ? (
                    <ActivityIndicator size="small" color={theme.primaryText} />
                  ) : (
                    <Text
                      style={[
                        styles.primaryBtnText,
                        { color: theme.primaryText },
                      ]}
                    >
                      Activate
                    </Text>
                  )}
                </Pressable>
              </View>

              {showManualAuth && (
                <View style={styles.manualBox}>
                  <TextInput
                    value={manualBaseUrl}
                    onChangeText={setManualBaseUrl}
                    placeholder="https://voice-lab.peacockery.studio"
                    placeholderTextColor={theme.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.border,
                        color: theme.text,
                      },
                    ]}
                  />
                  <TextInput
                    value={manualApiKey}
                    onChangeText={setManualApiKey}
                    placeholder="Paste pv_lab_... API key (leave blank to keep)"
                    placeholderTextColor={theme.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    secureTextEntry
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.border,
                        color: theme.text,
                      },
                    ]}
                  />
                  <Pressable
                    onPress={() => void handleSaveManual()}
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      {
                        backgroundColor: theme.primary,
                        alignSelf: "flex-end",
                        opacity: pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.primaryBtnText,
                        { color: theme.primaryText },
                      ]}
                    >
                      Save Credentials
                    </Text>
                  </Pressable>
                </View>
              )}
            </View>
          </View>
        </View>

        {/* SPEECH ENGINE */}
        <View style={styles.section}>
          <Text style={[styles.sectionHeader, { color: theme.textMuted }]}>
            SPEECH ENGINE
          </Text>
          <View
            style={[
              styles.group,
              {
                backgroundColor: theme.surface,
                borderColor: theme.border,
              },
            ]}
          >
            {CURATED_LIVE_MODELS.map((model) => {
              const selected = settings.liveModel === model.id;
              return (
                <Pressable
                  key={model.id}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    void updateSettings({ liveModel: model.id });
                  }}
                  style={({ pressed }) => [
                    styles.choiceRow,
                    {
                      borderBottomColor: theme.border,
                      backgroundColor: pressed
                        ? theme.surfacePressed
                        : "transparent",
                    },
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.choiceTitle, { color: theme.text }]}>
                      {model.label}
                    </Text>
                    <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                      {model.note}
                    </Text>
                  </View>
                  {selected && (
                    <Ionicons
                      name="checkmark"
                      size={20}
                      color={theme.accent}
                    />
                  )}
                </Pressable>
              );
            })}

            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.choiceTitle, { color: theme.text }]}>
                  Automatic Nova-3 fallback
                </Text>
                <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                  Switch automatically if the live stream drops twice
                </Text>
              </View>
              <Switch
                value={settings.novaFallback}
                onValueChange={(val) =>
                  void updateSettings({ novaFallback: val })
                }
                trackColor={{
                  false: theme.surfaceMuted,
                  true: theme.success,
                }}
              />
            </View>
          </View>
        </View>

        {/* TRANSLATION */}
        <View style={styles.section}>
          <Text style={[styles.sectionHeader, { color: theme.textMuted }]}>
            TRANSLATION
          </Text>
          <View
            style={[
              styles.group,
              {
                backgroundColor: theme.surface,
                borderColor: theme.border,
              },
            ]}
          >
            {CAPTION_TRANSLATION_OPTIONS.map((opt) => {
              const selected = settings.captionTranslationMode === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => void setTranslationMode(opt.value)}
                  style={({ pressed }) => [
                    styles.choiceRow,
                    {
                      borderBottomColor: theme.border,
                      backgroundColor: pressed
                        ? theme.surfacePressed
                        : "transparent",
                    },
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.choiceTitle, { color: theme.text }]}>
                      {opt.menuLabel}
                    </Text>
                    <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                      {opt.description}
                    </Text>
                  </View>
                  {selected && (
                    <Ionicons
                      name="checkmark"
                      size={20}
                      color={theme.accent}
                    />
                  )}
                </Pressable>
              );
            })}

            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.choiceTitle, { color: theme.text }]}>
                  Translate while speaking
                </Text>
                <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                  Stream live preview translations before a turn commits
                </Text>
              </View>
              <Switch
                value={settings.translateLiveInterim}
                onValueChange={(val) =>
                  void updateSettings({ translateLiveInterim: val })
                }
                trackColor={{
                  false: theme.surfaceMuted,
                  true: theme.success,
                }}
              />
            </View>
          </View>
        </View>

        {/* VOICEPRINTS */}
        <View style={styles.section}>
          <Text style={[styles.sectionHeader, { color: theme.textMuted }]}>
            VOICEPRINTS
          </Text>
          <View
            style={[
              styles.group,
              {
                backgroundColor: theme.surface,
                borderColor: theme.border,
              },
            ]}
          >
            <View
              style={[styles.blockPad, { borderBottomColor: theme.border }]}
            >
              <Text style={[styles.vpSummary, { color: theme.text }]}>
                {voiceprints.speakerCount} speakers loaded
              </Text>
              <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                {voiceprints.totalSamples} samples · {voiceprints.seededCount}{" "}
                CICA gallery · {voiceprints.localCount} local
              </Text>
              {voiceprints.updatedAt && (
                <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                  Updated {new Date(voiceprints.updatedAt).toLocaleString()}
                </Text>
              )}

              <View style={[styles.btnRow, { marginTop: 12 }]}>
                <Pressable
                  onPress={() => void handleImportVoiceprints()}
                  disabled={importingVp}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.primary,
                      borderColor: theme.primary,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.secondaryBtnText,
                      { color: theme.primaryText },
                    ]}
                  >
                    Import JSON Pack
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => void handleReseedVoiceprints()}
                  disabled={importingVp}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.surfaceMuted,
                      borderColor: theme.border,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.secondaryBtnText,
                      { color: theme.textSecondary },
                    ]}
                  >
                    Reload Seed
                  </Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.blockPadLast}>
              <TextInput
                value={speakerFilter}
                onChangeText={setSpeakerFilter}
                placeholder="Filter known speakers"
                placeholderTextColor={theme.textMuted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.surfaceMuted,
                    borderColor: theme.border,
                    color: theme.text,
                    marginBottom: 8,
                  },
                ]}
              />

              <View>
                {filteredSpeakers.map((spk, idx) => {
                  const isLast = idx === filteredSpeakers.length - 1;
                  return (
                    <View
                      key={spk.speaker_name}
                      style={[
                        styles.vpRow,
                        !isLast && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.border,
                        },
                      ]}
                    >
                      <Text style={[styles.vpName, { color: theme.text }]}>
                        {spk.speaker_name}
                      </Text>
                      <Text style={[styles.vpMeta, { color: theme.textMuted }]}>
                        {spk.sample_count}× ·{" "}
                        {formatDurationLabel(spk.total_speech_seconds)} ·{" "}
                        {spk.is_seeded ? "CICA" : "Local"}
                      </Text>
                    </View>
                  );
                })}
                {voiceprints.speakers.length > filteredSpeakers.length && (
                  <Text style={[styles.vpMore, { color: theme.textMuted }]}>
                    Showing {filteredSpeakers.length} of{" "}
                    {voiceprints.speakers.length} speakers. Search above to
                    filter.
                  </Text>
                )}
              </View>
            </View>
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 8,
  },
  heading: {
    fontSize: 26,
    fontWeight: "700",
    letterSpacing: -0.5,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 40,
    gap: 24,
  },
  section: {
    gap: 8,
  },
  sectionHeader: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.6,
    paddingHorizontal: 6,
  },
  group: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  kvRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  kvLabel: {
    fontSize: 14,
  },
  kvValue: {
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  blockPad: {
    padding: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  blockPadLast: {
    padding: 16,
  },
  btnRow: {
    flexDirection: "row",
    gap: 10,
  },
  secondaryBtn: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  testResult: {
    fontSize: 12.5,
    fontWeight: "500",
    marginTop: 10,
  },
  subLabel: {
    fontSize: 12.5,
    fontWeight: "500",
    marginBottom: 8,
  },
  inviteRow: {
    flexDirection: "row",
    gap: 10,
    alignItems: "center",
  },
  input: {
    height: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14.5,
  },
  primaryBtn: {
    height: 40,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  manualBox: {
    gap: 10,
    marginTop: 12,
  },
  choiceRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  choiceTitle: {
    fontSize: 15,
    fontWeight: "500",
    letterSpacing: -0.1,
  },
  choiceNote: {
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: 2,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
  },
  vpSummary: {
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: -0.1,
  },
  vpRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
  },
  vpName: {
    fontSize: 14,
    fontWeight: "500",
  },
  vpMeta: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  vpMore: {
    fontSize: 12,
    textAlign: "center",
    paddingTop: 10,
  },
});
