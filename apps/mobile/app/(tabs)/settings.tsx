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
      setTestResult("Not configured — enter an activation code first.");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await voiceClient.testConnection();
      if (res.ok) {
        setTestResult(
          `Connected (${res.environment ?? "voice"}) • ${res.latencyMs} ms`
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
      <View
        style={[
          styles.header,
          { backgroundColor: theme.surface, borderBottomColor: theme.border },
        ]}
      >
        <Text style={[styles.heading, { color: theme.text }]}>Settings</Text>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* Connection & Activation */}
        <View
          style={[
            styles.card,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <View style={styles.sectionHeader}>
            <Ionicons name="cloud-done-outline" size={18} color={theme.primary} />
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Connection & Activation
            </Text>
          </View>

          <View style={styles.kvRow}>
            <Text style={[styles.kvLabel, { color: theme.textMuted }]}>
              Server
            </Text>
            <Text
              style={[styles.kvValue, { color: theme.text }]}
              numberOfLines={1}
            >
              {settings.baseUrl.replace(/^https?:\/\//, "")}
            </Text>
          </View>
          <View style={styles.kvRow}>
            <Text style={[styles.kvLabel, { color: theme.textMuted }]}>
              Account
            </Text>
            <Text style={[styles.kvValue, { color: theme.text }]}>
              {settings.recipient ?? (keyStatus.configured ? "Connected" : "Not activated")}
            </Text>
          </View>
          <View style={styles.kvRow}>
            <Text style={[styles.kvLabel, { color: theme.textMuted }]}>
              API Key
            </Text>
            <Text style={[styles.kvValue, { color: keyStatus.configured ? theme.success : theme.danger }]}>
              {keyStatus.configured ? keyStatus.masked : "Missing"}
            </Text>
          </View>

          <View style={styles.btnRow}>
            <Pressable
              onPress={() => void handleTestConnection()}
              disabled={testing}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.primarySoft,
                  borderColor: theme.primary,
                },
              ]}
            >
              {testing ? (
                <ActivityIndicator size="small" color={theme.primary} />
              ) : (
                <Text
                  style={[styles.secondaryBtnText, { color: theme.primary }]}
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
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.surfaceMuted,
                  borderColor: theme.border,
                },
              ]}
            >
              <Text
                style={[styles.secondaryBtnText, { color: theme.textSecondary }]}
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

          <View
            style={[styles.divider, { backgroundColor: theme.border }]}
          />

          <Text style={[styles.subLabel, { color: theme.textSecondary }]}>
            8-Digit Invite Code Activation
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
              style={[
                styles.primaryBtn,
                { backgroundColor: theme.primary },
              ]}
            >
              {activating ? (
                <ActivityIndicator size="small" color={theme.primaryText} />
              ) : (
                <Text
                  style={[styles.primaryBtnText, { color: theme.primaryText }]}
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
                placeholder="Paste pv_lab_... API key (leave blank to keep current)"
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
                style={[
                  styles.primaryBtn,
                  { backgroundColor: theme.primary, alignSelf: "flex-end" },
                ]}
              >
                <Text
                  style={[styles.primaryBtnText, { color: theme.primaryText }]}
                >
                  Save Manual Credentials
                </Text>
              </Pressable>
            </View>
          )}
        </View>

        {/* Live Speech Engine */}
        <View
          style={[
            styles.card,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <View style={styles.sectionHeader}>
            <Ionicons name="radio-outline" size={18} color={theme.primary} />
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Live Speech Engine
            </Text>
          </View>

          <View style={styles.choiceList}>
            {CURATED_LIVE_MODELS.map((model) => {
              const selected = settings.liveModel === model.id;
              return (
                <Pressable
                  key={model.id}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    void updateSettings({ liveModel: model.id });
                  }}
                  style={[
                    styles.choiceRow,
                    {
                      backgroundColor: selected
                        ? theme.primarySoft
                        : theme.surfaceMuted,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text
                      style={[
                        styles.choiceTitle,
                        { color: selected ? theme.primary : theme.text },
                      ]}
                    >
                      {model.label}
                    </Text>
                    <Text
                      style={[styles.choiceNote, { color: theme.textMuted }]}
                    >
                      {model.note}
                    </Text>
                  </View>
                  <Ionicons
                    name={selected ? "radio-button-on" : "radio-button-off"}
                    size={20}
                    color={selected ? theme.primary : theme.borderStrong}
                  />
                </Pressable>
              );
            })}
          </View>

          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.switchTitle, { color: theme.text }]}>
                Automatic Nova-3 fallback
              </Text>
              <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                Switch automatically if the primary live stream drops twice
              </Text>
            </View>
            <Switch
              value={settings.novaFallback}
              onValueChange={(val) =>
                void updateSettings({ novaFallback: val })
              }
              trackColor={{ false: theme.borderStrong, true: theme.primary }}
            />
          </View>
        </View>

        {/* Translation Settings */}
        <View
          style={[
            styles.card,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <View style={styles.sectionHeader}>
            <Ionicons name="language-outline" size={18} color={theme.accent} />
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Translation (EN ↔ 繁體中文)
            </Text>
          </View>

          <View style={styles.modeGrid}>
            {CAPTION_TRANSLATION_OPTIONS.map((opt) => {
              const selected = settings.captionTranslationMode === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => void setTranslationMode(opt.value)}
                  style={[
                    styles.modeChip,
                    {
                      backgroundColor: selected
                        ? theme.primarySoft
                        : theme.surfaceMuted,
                      borderColor: selected ? theme.primary : theme.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.modeChipText,
                      { color: selected ? theme.primary : theme.text },
                    ]}
                  >
                    {opt.buttonLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.switchTitle, { color: theme.text }]}>
                Translate while speaking (live preview)
              </Text>
              <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                Show real-time debounced translation mid-sentence before a turn
                commits
              </Text>
            </View>
            <Switch
              value={settings.translateLiveInterim}
              onValueChange={(val) =>
                void updateSettings({ translateLiveInterim: val })
              }
              trackColor={{ false: theme.borderStrong, true: theme.primary }}
            />
          </View>
        </View>

        {/* Voiceprints Library */}
        <View
          style={[
            styles.card,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <View style={styles.sectionHeader}>
            <Ionicons name="people-outline" size={18} color={theme.primary} />
            <Text style={[styles.sectionTitle, { color: theme.text }]}>
              Voiceprints Library
            </Text>
          </View>

          <Text style={[styles.vpSummary, { color: theme.text }]}>
            {voiceprints.speakerCount} speakers loaded ({voiceprints.totalSamples}{" "}
            samples • {voiceprints.seededCount} CICA gallery,{" "}
            {voiceprints.localCount} learned locally)
          </Text>
          {voiceprints.updatedAt && (
            <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
              Gallery updated: {new Date(voiceprints.updatedAt).toLocaleString()}
            </Text>
          )}

          <View style={styles.btnRow}>
            <Pressable
              onPress={() => void handleImportVoiceprints()}
              disabled={importingVp}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.primarySoft,
                  borderColor: theme.primary,
                },
              ]}
            >
              <Text
                style={[styles.secondaryBtnText, { color: theme.primary }]}
              >
                Import JSON Pack
              </Text>
            </Pressable>
            <Pressable
              onPress={() => void handleReseedVoiceprints()}
              disabled={importingVp}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.surfaceMuted,
                  borderColor: theme.border,
                },
              ]}
            >
              <Text
                style={[styles.secondaryBtnText, { color: theme.textSecondary }]}
              >
                Reload Seed
              </Text>
            </Pressable>
          </View>

          <TextInput
            value={speakerFilter}
            onChangeText={setSpeakerFilter}
            placeholder="Filter known speakers…"
            placeholderTextColor={theme.textMuted}
            style={[
              styles.input,
              {
                backgroundColor: theme.surfaceMuted,
                borderColor: theme.border,
                color: theme.text,
              },
            ]}
          />

          <View style={styles.vpList}>
            {filteredSpeakers.map((spk) => (
              <View
                key={spk.speaker_name}
                style={[styles.vpRow, { borderBottomColor: theme.border }]}
              >
                <Text style={[styles.vpName, { color: theme.text }]}>
                  {spk.speaker_name}
                </Text>
                <Text style={[styles.vpMeta, { color: theme.textMuted }]}>
                  {spk.sample_count}× •{" "}
                  {formatDurationLabel(spk.total_speech_seconds)} •{" "}
                  {spk.is_seeded ? "CICA" : "Local"}
                </Text>
              </View>
            ))}
            {voiceprints.speakers.length > filteredSpeakers.length && (
              <Text style={[styles.vpMore, { color: theme.textMuted }]}>
                Showing {filteredSpeakers.length} of{" "}
                {voiceprints.speakers.length} speakers — search above to filter
              </Text>
            )}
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
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heading: {
    fontSize: 24,
    fontWeight: "800",
  },
  scrollContent: {
    padding: 14,
    gap: 14,
    paddingBottom: 36,
  },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  kvRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  kvLabel: {
    fontSize: 13.5,
  },
  kvValue: {
    fontSize: 13.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  btnRow: {
    flexDirection: "row",
    gap: 10,
  },
  secondaryBtn: {
    flex: 1,
    height: 40,
    borderRadius: 11,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  testResult: {
    fontSize: 13,
    fontWeight: "600",
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 2,
  },
  subLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  inviteRow: {
    flexDirection: "row",
    gap: 10,
    alignItems: "center",
  },
  input: {
    height: 42,
    borderRadius: 11,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 14.5,
  },
  primaryBtn: {
    height: 42,
    paddingHorizontal: 16,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "700",
  },
  manualBox: {
    gap: 10,
    marginTop: 4,
  },
  choiceList: {
    gap: 8,
  },
  choiceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  choiceTitle: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  choiceNote: {
    fontSize: 12.5,
    marginTop: 2,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    marginTop: 4,
  },
  switchTitle: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  modeGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  modeChip: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
  },
  modeChipText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  vpSummary: {
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 20,
  },
  vpList: {
    marginTop: 4,
  },
  vpRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  vpName: {
    fontSize: 14,
    fontWeight: "600",
  },
  vpMeta: {
    fontSize: 12,
  },
  vpMore: {
    fontSize: 12,
    textAlign: "center",
    marginTop: 10,
  },
});
