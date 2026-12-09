//! `POST /v1/voiceprint` and `POST /v1/voiceprints/identify`.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::client::{decode, VoiceClient};
use crate::error::Result;

const VOICEPRINT_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintSegment {
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub label: String,
    pub voiceprint: Vec<f32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintMatchingOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion_threshold: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_margin: Option<f32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prior_labels: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prior_threshold: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prior_min_margin: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintCreateRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<VoiceprintSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_speech_seconds: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintCreateResponse {
    pub model: String,
    pub embedding_dim: usize,
    pub voiceprint: Vec<f32>,
    pub speech_seconds: f64,
    pub windows_used: usize,
    pub device: String,
    pub processing_s: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintIdentifyRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segments_by_speaker: Option<BTreeMap<String, Vec<VoiceprintSegment>>>,
    #[serde(default)]
    pub voiceprints: Vec<VoiceprintEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matching: Option<VoiceprintMatchingOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_speech_seconds: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_embeddings: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remove_speaker_overlaps: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintCandidateScore {
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintSpeakerMatch {
    pub speaker: String,
    #[serde(default)]
    pub matched_label: Option<String>,
    #[serde(default)]
    pub matched_id: Option<String>,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub margin: Option<f64>,
    pub tier: String,
    #[serde(default)]
    pub candidates: Vec<VoiceprintCandidateScore>,
    pub speech_seconds: f64,
    pub windows_used: usize,
    #[serde(default)]
    pub embedding: Option<Vec<f32>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintIdentifyResponse {
    pub model: String,
    pub embedding_dim: usize,
    #[serde(default)]
    pub device: Option<String>,
    pub processing_s: f64,
    pub speakers: Vec<VoiceprintSpeakerMatch>,
}

impl VoiceClient {
    /// `POST /v1/voiceprint` — extract one 256-dim L2-normalized voiceprint.
    pub async fn create_voiceprint(
        &self,
        request: &VoiceprintCreateRequest,
    ) -> Result<VoiceprintCreateResponse> {
        let response = self
            .api()
            .post(self.url("v1/voiceprint")?)
            .timeout(VOICEPRINT_TIMEOUT)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    /// `POST /v1/voiceprints/identify` — extract & match diarized speakers against voiceprints.
    pub async fn identify_voiceprints(
        &self,
        request: &VoiceprintIdentifyRequest,
    ) -> Result<VoiceprintIdentifyResponse> {
        let response = self
            .api()
            .post(self.url("v1/voiceprints/identify")?)
            .timeout(VOICEPRINT_TIMEOUT)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }
}
