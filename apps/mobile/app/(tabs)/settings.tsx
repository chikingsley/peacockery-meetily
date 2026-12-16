import React, { useEffect, useMemo, useState } from "react";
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
  DEFAULT_VOICEPRINT_NAMESPACE,
  formatDurationLabel,
  isValidVoiceprintNamespace,
} from "@peacockery-meetily/shared";

import { VoiceprintSpeakerSheet } from "../../src/components/VoiceprintSpeakerSheet";
import type { VoiceprintSummary } from "../../src/db/database";
import {
  activateWithInviteCode,
  storeApiKey,
} from "../../src/services/credentials";
import {
  bootstrapSeededVoiceprints,
  importVoiceprintsJson,
} from "../../src/services/voiceprints";
import { canReuseSavedWorkspaceToken } from "../../src/services/workspace-sync";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

export default function SettingsScreen() {
  const theme = useTheme();
  const {
    settings,
    keyStatus,
    voiceClient,
    voiceprints,
    workspace,
    saveWorkspaceConfig,
    testWorkspaceConnection,
    syncWorkspace,
    disconnectWorkspace,
    updateSettings,
    setTranslationMode,
    refreshCredentials,
    refreshVoiceprints,
    syncVoiceprints,
  } = useApp();

  const [inviteCode, setInviteCode] = useState("");
  const [activating, setActivating] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [showManualAuth, setShowManualAuth] = useState(false);
  const [manualBaseUrl, setManualBaseUrl] = useState(settings.baseUrl);
  const [manualApiKey, setManualApiKey] = useState("");
  const [showWorkspaceConfig, setShowWorkspaceConfig] = useState(false);
  const [wsUrlDraft, setWsUrlDraft] = useState(settings.workspaceUrl ?? "");
  const [wsLabelDraft, setWsLabelDraft] = useState(settings.workspaceLabel ?? "");
  const [wsTokenDraft, setWsTokenDraft] = useState("");
  const [wsBusy, setWsBusy] = useState(false);
  const [wsMessage, setWsMessage] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [namespaceDraft, setNamespaceDraft] = useState(
    settings.voiceprintNamespace
  );
  const [syncStatusMessage, setSyncStatusMessage] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [speakerFilter, setSpeakerFilter] = useState("");
  const [importingVp, setImportingVp] = useState(false);
  const [selectedSpeaker, setSelectedSpeaker] =
    useState<VoiceprintSummary | null>(null);

  useEffect(() => {
    setNamespaceDraft(settings.voiceprintNamespace);
  }, [settings.voiceprintNamespace]);

  useEffect(() => {
    setWsUrlDraft(settings.workspaceUrl ?? "");
    setWsLabelDraft(settings.workspaceLabel ?? "");
  }, [settings.workspaceUrl, settings.workspaceLabel]);

  const canReuseSavedWsToken =
    Boolean(workspace.tokenMasked) &&
    canReuseSavedWorkspaceToken(settings.workspaceUrl, wsUrlDraft);
  const hasPersistedWorkspaceCredentials =
    workspace.configured ||
    Boolean(workspace.tokenMasked) ||
    Boolean(settings.workspaceUrl);

  const handleSaveWorkspace = async () => {
    setWsBusy(true);
    setWsMessage(null);
    try {
      await saveWorkspaceConfig({
        url: wsUrlDraft,
        label: wsLabelDraft,
        token: wsTokenDraft,
      });
      setWsTokenDraft("");
      setShowWorkspaceConfig(false);
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      setWsMessage({ ok: true, text: "Workspace Sync settings saved." });
    } catch (error) {
      setWsMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setWsBusy(false);
    }
  };

  const handleTestWorkspace = async () => {
    setWsBusy(true);
    setWsMessage(null);
    try {
      const res = await testWorkspaceConnection({
        url: wsUrlDraft,
        token: wsTokenDraft,
      });
      setWsMessage({
        ok: res.ok,
        text: res.ok
          ? `Connected to ${res.workspace_name ?? "workspace"}${res.features.length ? ` (${res.features.join(", ")})` : ""}.`
          : "Workspace reported not ready.",
      });
    } catch (error) {
      setWsMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setWsBusy(false);
    }
  };

  const handleSyncWorkspace = async () => {
    setWsBusy(true);
    setWsMessage(null);
    try {
      const snap = await syncWorkspace();
      if (!snap) {
        setWsMessage({ ok: false, text: "Workspace Sync is not configured." });
        return;
      }
      if (snap.lastSyncError) {
        setWsMessage({ ok: false, text: snap.lastSyncError });
      } else {
        void Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Success
        ).catch(() => {});
        const eventCount = snap.agenda?.events.length ?? 0;
        const briefCount = Object.keys(snap.briefsByKey).length;
        setWsMessage({
          ok: true,
          text: `Synced ${eventCount} event(s), ${briefCount} brief(s), ${snap.contacts.length} contact(s).`,
        });
      }
    } finally {
      setWsBusy(false);
    }
  };

  const handleDisconnectWorkspace = async () => {
    setWsBusy(true);
    setWsMessage(null);
    try {
      await disconnectWorkspace();
      setWsUrlDraft("");
      setWsLabelDraft("");
      setWsTokenDraft("");
      setShowWorkspaceConfig(false);
      setWsMessage({ ok: true, text: "Workspace Sync disconnected." });
    } catch (error) {
      setWsMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setWsBusy(false);
    }
  };

  const filteredSpeakers = useMemo(() => {
    const q = speakerFilter.trim().toLowerCase();
    if (!q) return voiceprints.speakers.slice(0, 30);
    return voiceprints.speakers.filter(
      (s) =>
        s.speaker_name.toLowerCase().includes(q) ||
        (s.company?.toLowerCase().includes(q) ?? false) ||
        (s.email?.toLowerCase().includes(q) ?? false) ||
        s.aliases.some((alias) => alias.toLowerCase().includes(q))
    );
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
      const res = await importVoiceprintsJson(
        rawText,
        undefined,
        voiceClient?.ownerScope ?? ""
      );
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
      const res = await bootstrapSeededVoiceprints(
        voiceClient?.ownerScope ?? ""
      );
      await refreshVoiceprints();
      Alert.alert(
        "Voiceprints refreshed",
        `${res.speakerCount} speakers (${res.sampleCount} samples) ready on device.`
      );
    } finally {
      setImportingVp(false);
    }
  };

  const handleSaveNamespace = async () => {
    const trimmed = namespaceDraft.trim() || DEFAULT_VOICEPRINT_NAMESPACE;
    if (!isValidVoiceprintNamespace(trimmed)) {
      setSyncStatusMessage({
        ok: false,
        text: "Namespace must start with a letter or number and use only letters, numbers, dots, underscores, or hyphens.",
      });
      return;
    }
    setSyncStatusMessage(null);
    await updateSettings({ voiceprintNamespace: trimmed });
    setSyncStatusMessage({
      ok: true,
      text: `Active gallery namespace set to "${trimmed}".`,
    });
  };

  const handleSyncNow = async () => {
    if (!voiceClient) {
      setSyncStatusMessage({
        ok: false,
        text: "Not connected. Activate or configure an API key first.",
      });
      return;
    }
    setSyncStatusMessage(null);
    const result = await syncVoiceprints();
    if (!result) {
      setSyncStatusMessage({
        ok: false,
        text: "Sync already in progress or client unavailable.",
      });
      return;
    }
    if (result.synced) {
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      const deltaNote =
        result.deltaSpeakers > 0 || result.deltaSamples > 0 || result.uploadedSamples > 0
          ? ` (${result.deltaSpeakers} speaker update(s), ${result.deltaSamples} sample update(s)${result.uploadedSamples > 0 ? `, ${result.uploadedSamples} uploaded` : ""})`
          : " (already up to date)";
      setSyncStatusMessage({
        ok: true,
        text: `Synced ${result.speakerCount} speakers, ${result.sampleCount} samples${deltaNote}.`,
      });
    } else {
      setSyncStatusMessage({
        ok: false,
        text: `Sync failed: ${result.error ?? "Unable to reach server"}`,
      });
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

        {/* WORKSPACE SYNC (OPTIONAL) */}
        <View style={styles.section}>
          <Text style={[styles.sectionHeader, { color: theme.textMuted }]}>
            WORKSPACE SYNC (OPTIONAL)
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
                Status
              </Text>
              <Text
                style={[
                  styles.kvValue,
                  {
                    color: workspace.configured
                      ? theme.success
                      : theme.textMuted,
                  },
                ]}
              >
                {workspace.configured
                  ? `Connected · ${workspace.label}`
                  : workspace.tokenMasked
                    ? "Disconnected (stored token pending removal)"
                    : "Off (local-only)"}
              </Text>
            </View>

            {workspace.configured && (
              <>
                <View
                  style={[styles.kvRow, { borderBottomColor: theme.border }]}
                >
                  <Text
                    style={[styles.kvLabel, { color: theme.textSecondary }]}
                  >
                    Workspace
                  </Text>
                  <Text
                    style={[styles.kvValue, { color: theme.text }]}
                    numberOfLines={1}
                  >
                    {(settings.workspaceUrl ?? "").replace(/^https?:\/\//, "")}
                  </Text>
                </View>
                <View
                  style={[styles.kvRow, { borderBottomColor: theme.border }]}
                >
                  <Text
                    style={[styles.kvLabel, { color: theme.textSecondary }]}
                  >
                    Token
                  </Text>
                  <Text style={[styles.kvValue, { color: theme.text }]}>
                    {workspace.tokenMasked ?? "Stored"}
                  </Text>
                </View>
              </>
            )}

            <View style={styles.blockPadLast}>
              <Text style={[styles.choiceNote, { color: theme.textMuted, marginBottom: 10 }]}>
                Optional. Connects to a compatible workspace server for upcoming
                meetings, prep briefs, and workspace contacts.
              </Text>
              <View style={styles.btnRow}>
                <Pressable
                  onPress={() => setShowWorkspaceConfig((v) => !v)}
                  disabled={wsBusy}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.surfaceMuted,
                      borderColor: theme.borderStrong,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[styles.secondaryBtnText, { color: theme.text }]}
                  >
                    {showWorkspaceConfig
                      ? "Hide"
                      : workspace.configured
                        ? "Edit"
                        : "Configure"}
                  </Text>
                </Pressable>

                {workspace.configured && (
                  <Pressable
                    onPress={() => void handleSyncWorkspace()}
                    disabled={wsBusy || workspace.syncing}
                    style={({ pressed }) => [
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.primary,
                        borderColor: theme.primary,
                        opacity: pressed || workspace.syncing ? 0.8 : 1,
                      },
                    ]}
                  >
                    {workspace.syncing ? (
                      <ActivityIndicator
                        size="small"
                        color={theme.primaryText}
                      />
                    ) : (
                      <Text
                        style={[
                          styles.secondaryBtnText,
                          { color: theme.primaryText },
                        ]}
                      >
                        Sync Now
                      </Text>
                    )}
                  </Pressable>
                )}
                {hasPersistedWorkspaceCredentials && (
                  <Pressable
                    onPress={() => void handleDisconnectWorkspace()}
                    disabled={wsBusy}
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
                        { color: theme.danger },
                      ]}
                    >
                      Disconnect
                    </Text>
                  </Pressable>
                )}
              </View>

              {showWorkspaceConfig && (
                <View style={styles.manualBox}>
                  <TextInput
                    value={wsUrlDraft}
                    onChangeText={setWsUrlDraft}
                    placeholder="https://portal.example.com"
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
                    value={wsLabelDraft}
                    onChangeText={setWsLabelDraft}
                    placeholder="Display label (default: Workspace Portal)"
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
                  <TextInput
                    value={wsTokenDraft}
                    onChangeText={setWsTokenDraft}
                    placeholder={
                      canReuseSavedWsToken && workspace.tokenMasked
                        ? `Saved (${workspace.tokenMasked}) - leave blank to keep`
                        : workspace.tokenMasked && wsUrlDraft.trim().length > 0
                          ? "Enter new bearer token for this workspace URL"
                          : "Paste workspace bearer token"
                    }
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
                  <View style={styles.btnRow}>
                    <Pressable
                      onPress={() => void handleTestWorkspace()}
                      disabled={wsBusy}
                      style={({ pressed }) => [
                        styles.secondaryBtn,
                        {
                          backgroundColor: theme.surfaceMuted,
                          borderColor: theme.borderStrong,
                          opacity: pressed ? 0.75 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.secondaryBtnText,
                          { color: theme.text },
                        ]}
                      >
                        Test Connection
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => void handleSaveWorkspace()}
                      disabled={wsBusy}
                      style={({ pressed }) => [
                        styles.primaryBtn,
                        {
                          flex: 1,
                          backgroundColor: theme.primary,
                          opacity: pressed ? 0.85 : 1,
                        },
                      ]}
                    >
                      {wsBusy ? (
                        <ActivityIndicator
                          size="small"
                          color={theme.primaryText}
                        />
                      ) : (
                        <Text
                          style={[
                            styles.primaryBtnText,
                            { color: theme.primaryText },
                          ]}
                        >
                          Save Workspace
                        </Text>
                      )}
                    </Pressable>
                  </View>
                </View>
              )}

              {(wsMessage || workspace.lastSyncError) && (
                <Text
                  style={[
                    styles.testResult,
                    {
                      color:
                        wsMessage?.ok && !workspace.lastSyncError
                          ? theme.success
                          : theme.danger,
                    },
                  ]}
                >
                  {wsMessage?.text ?? workspace.lastSyncError}
                </Text>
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
                {voiceprints.totalSamples} samples · {voiceprints.cloudCount}{" "}
                cloud · {voiceprints.localCount} local
              </Text>
              <Text style={[styles.choiceNote, { color: theme.textMuted }]}>
                {voiceprints.lastSyncedAt
                  ? `Last synced ${new Date(voiceprints.lastSyncedAt).toLocaleString()}`
                  : voiceprints.updatedAt
                    ? `Updated ${new Date(voiceprints.updatedAt).toLocaleString()}`
                    : "Not synced with cloud yet"}
              </Text>

              <View style={styles.namespaceBlock}>
                <Text
                  style={[styles.subLabel, { color: theme.textSecondary }]}
                >
                  Voiceprint Gallery Namespace
                </Text>
                <View style={styles.inviteRow}>
                  <TextInput
                    value={namespaceDraft}
                    onChangeText={setNamespaceDraft}
                    placeholder={DEFAULT_VOICEPRINT_NAMESPACE}
                    placeholderTextColor={theme.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="done"
                    onSubmitEditing={() => void handleSaveNamespace()}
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
                    onPress={() => void handleSaveNamespace()}
                    disabled={
                      namespaceDraft.trim() === settings.voiceprintNamespace
                    }
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      {
                        backgroundColor:
                          namespaceDraft.trim() !== settings.voiceprintNamespace
                            ? theme.primary
                            : theme.surfaceMuted,
                        opacity: pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.primaryBtnText,
                        {
                          color:
                            namespaceDraft.trim() !==
                            settings.voiceprintNamespace
                              ? theme.primaryText
                              : theme.textMuted,
                        },
                      ]}
                    >
                      Save
                    </Text>
                  </Pressable>
                </View>
              </View>

              <View style={[styles.btnRow, { marginTop: 12 }]}>
                <Pressable
                  onPress={() => void handleSyncNow()}
                  disabled={voiceprints.syncing || !voiceClient}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: voiceClient
                        ? theme.primary
                        : theme.surfaceMuted,
                      borderColor: voiceClient ? theme.primary : theme.border,
                      opacity: pressed || voiceprints.syncing ? 0.8 : 1,
                    },
                  ]}
                >
                  {voiceprints.syncing ? (
                    <ActivityIndicator size="small" color={theme.primaryText} />
                  ) : (
                    <Text
                      style={[
                        styles.secondaryBtnText,
                        {
                          color: voiceClient
                            ? theme.primaryText
                            : theme.textMuted,
                        },
                      ]}
                    >
                      Sync Now
                    </Text>
                  )}
                </Pressable>
                <Pressable
                  onPress={() => void handleImportVoiceprints()}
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
                    Import JSON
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

              {(syncStatusMessage || voiceprints.lastSyncError) && (
                <Text
                  style={[
                    styles.testResult,
                    {
                      color:
                        syncStatusMessage?.ok && !voiceprints.lastSyncError
                          ? theme.success
                          : theme.danger,
                    },
                  ]}
                >
                  {syncStatusMessage?.text ??
                    `Sync error: ${voiceprints.lastSyncError}`}
                </Text>
              )}
            </View>

            <View style={styles.blockPadLast}>
              <TextInput
                value={speakerFilter}
                onChangeText={setSpeakerFilter}
                placeholder="Search speakers by name, company, or email"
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
                  const subtitle = [spk.company, spk.email]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <Pressable
                      key={spk.id ?? `vp:${spk.speaker_name}`}
                      onPress={() => setSelectedSpeaker(spk)}
                      style={({ pressed }) => [
                        styles.vpRow,
                        !isLast && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.border,
                        },
                        pressed && { backgroundColor: theme.surfacePressed },
                      ]}
                    >
                      <View style={styles.vpRowLeft}>
                        <Text
                          style={[styles.vpName, { color: theme.text }]}
                          numberOfLines={1}
                        >
                          {spk.speaker_name}
                        </Text>
                        {subtitle.length > 0 && (
                          <Text
                            style={[styles.vpSub, { color: theme.textMuted }]}
                            numberOfLines={1}
                          >
                            {subtitle}
                          </Text>
                        )}
                      </View>
                      <View style={styles.vpRowRight}>
                        <Text style={[styles.vpMeta, { color: theme.textMuted }]}>
                          {spk.sample_count}× ·{" "}
                          {formatDurationLabel(spk.total_speech_seconds)} ·{" "}
                          {spk.is_cloud ? "Cloud" : "Local"}
                        </Text>
                        <Ionicons
                          name="chevron-forward"
                          size={15}
                          color={theme.textMuted}
                        />
                      </View>
                    </Pressable>
                  );
                })}
                {voiceprints.speakers.length === 0 && (
                  <Text style={[styles.vpMore, { color: theme.textMuted }]}>
                    No speakers in namespace "{settings.voiceprintNamespace}"
                    yet.
                  </Text>
                )}
                {!speakerFilter.trim() &&
                  voiceprints.speakers.length > filteredSpeakers.length && (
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

      <VoiceprintSpeakerSheet
        visible={selectedSpeaker !== null}
        speaker={selectedSpeaker}
        allSpeakers={voiceprints.speakers}
        voiceClient={voiceClient}
        onClose={() => setSelectedSpeaker(null)}
        onChanged={async (msg) => {
          await refreshVoiceprints();
          if (msg) {
            setSyncStatusMessage({ ok: true, text: msg });
          }
        }}
      />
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
  namespaceBlock: {
    marginTop: 12,
  },
  vpRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
    gap: 10,
  },
  vpRowLeft: {
    flex: 1,
    minWidth: 0,
  },
  vpRowRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  vpName: {
    fontSize: 14,
    fontWeight: "500",
  },
  vpSub: {
    fontSize: 12,
    marginTop: 1,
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
