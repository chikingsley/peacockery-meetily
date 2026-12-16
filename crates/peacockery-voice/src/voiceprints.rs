//! Voiceprints HTTP endpoints: extraction, identification, and cloud gallery CRUD/sync.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::client::{decode, VoiceClient, JSON_TIMEOUT};
use crate::error::{Error, Result};

const VOICEPRINT_TIMEOUT: Duration = Duration::from_secs(60);

/// Maximum number of voiceprint samples accepted per `POST /v1/voiceprints/samples` batch.
pub const MAX_GALLERY_BATCH_SAMPLES: usize = 100;

/// Maximum page size accepted by `GET /v1/voiceprints/gallery`.
pub const MAX_GALLERY_PAGE_LIMIT: usize = 500;

/// Maximum length accepted for `page_token` on `GET /v1/voiceprints/gallery`.
pub const MAX_GALLERY_PAGE_TOKEN_LEN: usize = 2048;

fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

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

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct VoiceprintIdentifyRequest {
    #[serde(default)]
    pub input_key: Option<String>,
    #[serde(default)]
    pub audio_base64: Option<String>,
    #[serde(default)]
    pub gallery_model: Option<String>,
    #[serde(default)]
    pub gallery_namespace: Option<String>,
    #[serde(default)]
    pub segments_by_speaker: Option<BTreeMap<String, Vec<VoiceprintSegment>>>,
    #[serde(default)]
    pub voiceprints: Vec<VoiceprintEntry>,
    #[serde(default)]
    pub matching: Option<VoiceprintMatchingOptions>,
    #[serde(default)]
    pub max_speech_seconds: Option<f32>,
    #[serde(default)]
    pub include_embeddings: Option<bool>,
    #[serde(default)]
    pub remove_speaker_overlaps: Option<bool>,
}

impl Serialize for VoiceprintIdentifyRequest {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        #[derive(Serialize)]
        struct Wire<'a> {
            #[serde(skip_serializing_if = "Option::is_none")]
            input_key: &'a Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            audio_base64: &'a Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            gallery_model: &'a Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            gallery_namespace: &'a Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            segments_by_speaker: &'a Option<BTreeMap<String, Vec<VoiceprintSegment>>>,
            #[serde(skip_serializing_if = "Option::is_none")]
            voiceprints: Option<&'a [VoiceprintEntry]>,
            #[serde(skip_serializing_if = "Option::is_none")]
            matching: &'a Option<VoiceprintMatchingOptions>,
            #[serde(skip_serializing_if = "Option::is_none")]
            max_speech_seconds: &'a Option<f32>,
            #[serde(skip_serializing_if = "Option::is_none")]
            include_embeddings: &'a Option<bool>,
            #[serde(skip_serializing_if = "Option::is_none")]
            remove_speaker_overlaps: &'a Option<bool>,
        }

        let voiceprints = if self.voiceprints.is_empty() && self.gallery_namespace.is_some() {
            None
        } else {
            Some(self.voiceprints.as_slice())
        };

        Wire {
            input_key: &self.input_key,
            audio_base64: &self.audio_base64,
            gallery_model: &self.gallery_model,
            gallery_namespace: &self.gallery_namespace,
            segments_by_speaker: &self.segments_by_speaker,
            voiceprints,
            matching: &self.matching,
            max_speech_seconds: &self.max_speech_seconds,
            include_embeddings: &self.include_embeddings,
            remove_speaker_overlaps: &self.remove_speaker_overlaps,
        }
        .serialize(serializer)
    }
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

// ---------------------------------------------------------------------------
// Cloud gallery CRUD & delta sync (`/v1/voiceprints/*`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GalleryQuery {
    pub namespace: Option<String>,
    pub since: Option<String>,
    pub since_revision: Option<u64>,
    pub page_token: Option<String>,
    pub limit: Option<usize>,
    pub include_deleted: Option<bool>,
    pub include_embeddings: Option<bool>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloudSpeaker {
    pub id: String,
    pub namespace: String,
    pub display_name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub company: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub contact_ref: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub revision: u64,
    pub sample_count: usize,
    pub speech_seconds: f64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CloudSample {
    pub id: String,
    pub speaker_id: String,
    pub speaker_name: String,
    pub namespace: String,
    pub model: String,
    pub source_id: String,
    pub source_kind: String,
    pub speaker_label: String,
    pub speech_seconds: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
    #[serde(default)]
    pub revision: u64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintGalleryResponse {
    pub namespace: String,
    pub server_time: String,
    #[serde(default)]
    pub snapshot_revision: Option<u64>,
    #[serde(default)]
    pub cursor_revision: u64,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub next_page_token: Option<String>,
    #[serde(default)]
    pub next_revision: Option<u64>,
    pub speaker_count: usize,
    pub sample_count: usize,
    pub speakers: Vec<CloudSpeaker>,
    pub samples: Vec<CloudSample>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertSpeakerRequest {
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub company: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contact_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// Patch fields for `PATCH /v1/voiceprints/speakers/{speaker_id}`.
///
/// Nullable text fields use `Option<Option<String>>`:
/// - `None` omits the field (preserves existing server value).
/// - `Some(None)` serializes `null` (clears the field on the server).
/// - `Some(Some(val))` updates the field.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateSpeakerRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub email: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub company: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub phone: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub contact_ref: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub notes: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct MergeSpeakerRequest<'a> {
    source_speaker_id: &'a str,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MergeSpeakerResponse {
    pub merged_source_speaker_id: String,
    pub moved_sample_count: usize,
    pub superseded_sample_count: usize,
    pub speaker: CloudSpeaker,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteSpeakerResponse {
    pub deleted: bool,
    pub speaker_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteSampleResponse {
    pub deleted: bool,
    pub sample_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct UpsertSampleItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub company: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contact_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub source_id: String,
    pub source_kind: String,
    pub speaker_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speech_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<VoiceprintSegment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_speech_seconds: Option<f32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct UpsertSamplesRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_embeddings: Option<bool>,
    pub samples: Vec<UpsertSampleItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpsertSamplesResponse {
    pub namespace: String,
    pub created_speaker_count: usize,
    pub upserted_count: usize,
    pub speakers: Vec<CloudSpeaker>,
    pub samples: Vec<CloudSample>,
}

impl VoiceClient {
    fn voiceprint_item_url(
        &self,
        base_path: &str,
        id: &str,
        suffix: Option<&str>,
    ) -> Result<url::Url> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(Error::Config(
                "voiceprint resource id cannot be empty".into(),
            ));
        }
        let mut url = self.url(base_path)?;
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| Error::Config("base_url cannot accept path segments".into()))?;
            segments.push(trimmed);
            if let Some(extra) = suffix {
                segments.push(extra);
            }
        }
        Ok(url)
    }

    /// `POST /v1/voiceprint`: extract one 256-dim L2-normalized voiceprint.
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

    /// `POST /v1/voiceprints/identify`: extract and match diarized speakers against voiceprints.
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

    /// `GET /v1/voiceprints/gallery`: list or delta-sync owned voiceprint speakers and samples.
    pub async fn get_gallery(&self, query: &GalleryQuery) -> Result<VoiceprintGalleryResponse> {
        let validated_page_token = match query.page_token.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed.len() > MAX_GALLERY_PAGE_TOKEN_LEN {
                    return Err(Error::Config(format!(
                        "page_token must be between 1 and {MAX_GALLERY_PAGE_TOKEN_LEN} characters"
                    )));
                }
                Some(trimmed)
            }
            None => None,
        };

        let mut url = self.url("v1/voiceprints/gallery")?;
        {
            let mut pairs = url.query_pairs_mut();
            if let Some(ns) = query.namespace.as_deref().filter(|s| !s.is_empty()) {
                pairs.append_pair("namespace", ns);
            }
            if let Some(since) = query.since.as_deref().filter(|s| !s.is_empty()) {
                pairs.append_pair("since", since);
            }
            if let Some(since_revision) = query.since_revision {
                pairs.append_pair("since_revision", &since_revision.to_string());
            }
            if let Some(page_token) = validated_page_token {
                pairs.append_pair("page_token", page_token);
            }
            if let Some(limit) = query.limit {
                pairs.append_pair("limit", &limit.to_string());
            }
            if let Some(include_deleted) = query.include_deleted {
                pairs.append_pair(
                    "include_deleted",
                    if include_deleted { "true" } else { "false" },
                );
            }
            if let Some(include_embeddings) = query.include_embeddings {
                pairs.append_pair(
                    "include_embeddings",
                    if include_embeddings { "true" } else { "false" },
                );
            }
            if let Some(model) = query.model.as_deref().filter(|s| !s.is_empty()) {
                pairs.append_pair("model", model);
            }
        }
        let response = self
            .api()
            .get(url)
            .timeout(VOICEPRINT_TIMEOUT)
            .send()
            .await?;
        decode(response).await
    }

    /// `POST /v1/voiceprints/speakers`: create or upsert a cloud voiceprint speaker.
    pub async fn upsert_speaker(&self, req: &UpsertSpeakerRequest) -> Result<CloudSpeaker> {
        let response = self
            .api()
            .post(self.url("v1/voiceprints/speakers")?)
            .timeout(JSON_TIMEOUT)
            .json(req)
            .send()
            .await?;
        decode(response).await
    }

    /// `PATCH /v1/voiceprints/speakers/{speaker_id}`: update speaker display name, aliases, or contact fields.
    pub async fn update_speaker(
        &self,
        speaker_id: &str,
        req: &UpdateSpeakerRequest,
    ) -> Result<CloudSpeaker> {
        let url = self.voiceprint_item_url("v1/voiceprints/speakers", speaker_id, None)?;
        let response = self
            .api()
            .patch(url)
            .timeout(JSON_TIMEOUT)
            .json(req)
            .send()
            .await?;
        decode(response).await
    }

    /// `POST /v1/voiceprints/speakers/{speaker_id}/merge`: merge `source_speaker_id` into `target_speaker_id`.
    pub async fn merge_speaker(
        &self,
        target_speaker_id: &str,
        source_speaker_id: &str,
    ) -> Result<MergeSpeakerResponse> {
        let source = source_speaker_id.trim();
        if source.is_empty() {
            return Err(Error::Config("source_speaker_id cannot be empty".into()));
        }
        let url =
            self.voiceprint_item_url("v1/voiceprints/speakers", target_speaker_id, Some("merge"))?;
        let response = self
            .api()
            .post(url)
            .timeout(JSON_TIMEOUT)
            .json(&MergeSpeakerRequest {
                source_speaker_id: source,
            })
            .send()
            .await?;
        decode(response).await
    }

    /// `DELETE /v1/voiceprints/speakers/{speaker_id}`: soft-delete a speaker and its live samples.
    pub async fn delete_speaker(&self, speaker_id: &str) -> Result<DeleteSpeakerResponse> {
        let url = self.voiceprint_item_url("v1/voiceprints/speakers", speaker_id, None)?;
        let response = self.api().delete(url).timeout(JSON_TIMEOUT).send().await?;
        decode(response).await
    }

    /// `POST /v1/voiceprints/samples`: upsert a batch of voiceprint samples.
    pub async fn upsert_samples(
        &self,
        req: &UpsertSamplesRequest,
    ) -> Result<UpsertSamplesResponse> {
        let response = self
            .api()
            .post(self.url("v1/voiceprints/samples")?)
            .timeout(VOICEPRINT_TIMEOUT)
            .json(req)
            .send()
            .await?;
        decode(response).await
    }

    /// `DELETE /v1/voiceprints/samples/{sample_id}`: soft-delete a single voiceprint sample.
    pub async fn delete_sample(&self, sample_id: &str) -> Result<DeleteSampleResponse> {
        let url = self.voiceprint_item_url("v1/voiceprints/samples", sample_id, None)?;
        let response = self.api().delete(url).timeout(JSON_TIMEOUT).send().await?;
        decode(response).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::ClientConfig;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_server(
        status_line: &'static str,
        response_body: String,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            let mut expected_total: Option<usize> = None;
            loop {
                let n = socket.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if expected_total.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let header_end = pos + 4;
                        let headers = String::from_utf8_lossy(&raw[..header_end]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        expected_total = Some(header_end + content_len);
                    }
                }
                if expected_total.is_some_and(|total| raw.len() >= total) {
                    break;
                }
            }
            let reply = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
            socket.shutdown().await.unwrap();
            String::from_utf8_lossy(&raw).into_owned()
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn identify_request_skips_empty_voiceprints_only_when_gallery_namespace_is_set() {
        let cloud_req = VoiceprintIdentifyRequest {
            audio_base64: Some("AAAA".into()),
            gallery_namespace: Some("team-alpha".into()),
            ..Default::default()
        };
        let cloud_json = serde_json::to_value(&cloud_req).unwrap();
        assert_eq!(cloud_json["gallery_namespace"], "team-alpha");
        assert!(cloud_json.get("voiceprints").is_none());

        let legacy_empty = VoiceprintIdentifyRequest {
            audio_base64: Some("AAAA".into()),
            ..Default::default()
        };
        let legacy_json = serde_json::to_value(&legacy_empty).unwrap();
        assert_eq!(legacy_json["voiceprints"], serde_json::json!([]));

        let inline_with_ns = VoiceprintIdentifyRequest {
            audio_base64: Some("AAAA".into()),
            gallery_namespace: Some("team-alpha".into()),
            voiceprints: vec![VoiceprintEntry {
                id: Some("spk_1".into()),
                label: "Alex Rivera".into(),
                voiceprint: vec![0.5, 0.5],
            }],
            ..Default::default()
        };
        let inline_json = serde_json::to_value(&inline_with_ns).unwrap();
        assert_eq!(inline_json["voiceprints"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn update_speaker_request_distinguishes_omitted_null_and_value() {
        let patch: UpdateSpeakerRequest = serde_json::from_value(serde_json::json!({
            "display_name": "Alex Rivera",
            "email": null,
            "company": "Acme Corp"
        }))
        .unwrap();
        assert_eq!(patch.display_name.as_deref(), Some("Alex Rivera"));
        assert_eq!(patch.email, Some(None));
        assert_eq!(patch.company, Some(Some("Acme Corp".to_string())));
        assert_eq!(patch.phone, None);

        let serialized = serde_json::to_value(&patch).unwrap();
        let obj = serialized.as_object().unwrap();
        assert_eq!(obj.get("email"), Some(&serde_json::Value::Null));
        assert_eq!(
            obj.get("company"),
            Some(&serde_json::Value::String("Acme Corp".into()))
        );
        assert!(!obj.contains_key("phone"));
        assert!(!obj.contains_key("notes"));
    }

    #[tokio::test]
    async fn gallery_crud_client_methods_match_routes_and_payloads() {
        let speaker_json = serde_json::json!({
            "id": "spk_1",
            "namespace": "team-alpha",
            "display_name": "Alex Rivera",
            "aliases": ["Alex"],
            "email": "alex@example.com",
            "company": "Acme Corp",
            "phone": "+15550101",
            "contact_ref": "outlook:contact:1",
            "notes": null,
            "revision": 12,
            "sample_count": 1,
            "speech_seconds": 32.5,
            "created_at": "2026-12-16T00:00:00Z",
            "updated_at": "2026-12-16T01:00:00Z",
            "deleted_at": null
        });

        // GET /v1/voiceprints/gallery
        let gallery_body = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T01:05:00Z",
            "snapshot_revision": 12,
            "cursor_revision": 12,
            "has_more": true,
            "next_page_token": "payload.sig",
            "next_revision": 12,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [speaker_json],
            "samples": [{
                "id": "vps_1",
                "speaker_id": "spk_1",
                "speaker_name": "Alex Rivera",
                "namespace": "team-alpha",
                "model": "wespeaker-samresnet100-vb2",
                "source_id": "m1",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 32.5,
                "embedding": [1.0, 0.0],
                "revision": 12,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T01:00:00Z",
                "deleted_at": null
            }]
        })
        .to_string();
        let (base_url, req_handle) = spawn_mock_server("200 OK", gallery_body).await;
        let client = VoiceClient::new(ClientConfig::new(base_url, "pv_lab_testkey123456")).unwrap();
        let resp = client
            .get_gallery(&GalleryQuery {
                namespace: Some("team-alpha".into()),
                since: Some("2026-12-15T00:00:00Z".into()),
                since_revision: Some(5),
                page_token: Some("  tok_page_1.sig  ".into()),
                limit: Some(MAX_GALLERY_PAGE_LIMIT),
                include_deleted: Some(true),
                include_embeddings: Some(true),
                model: Some("wespeaker-samresnet100-vb2".into()),
            })
            .await
            .unwrap();
        assert_eq!(resp.speaker_count, 1);
        assert_eq!(resp.samples.len(), 1);
        assert_eq!(resp.snapshot_revision, Some(12));
        assert_eq!(resp.cursor_revision, 12);
        assert!(resp.has_more);
        assert_eq!(resp.next_page_token.as_deref(), Some("payload.sig"));
        assert_eq!(resp.next_revision, Some(12));
        assert_eq!(resp.speakers[0].revision, 12);
        assert_eq!(resp.samples[0].revision, 12);
        let raw_req = req_handle.await.unwrap();
        let first_line = raw_req.lines().next().unwrap();
        assert!(first_line.starts_with("GET /v1/voiceprints/gallery?"));
        assert!(first_line.contains("namespace=team-alpha"));
        assert!(first_line.contains("since_revision=5"));
        assert!(first_line.contains("page_token=tok_page_1.sig"));
        assert!(first_line.contains("limit=500"));
        assert!(first_line.contains("include_deleted=true"));
        assert!(first_line.contains("include_embeddings=true"));
        assert!(first_line.contains("model=wespeaker-samresnet100-vb2"));

        // POST /v1/voiceprints/speakers/{id}/merge
        let merge_body = serde_json::json!({
            "merged_source_speaker_id": "spk_2",
            "moved_sample_count": 2,
            "superseded_sample_count": 1,
            "speaker": speaker_json
        })
        .to_string();
        let (base_url, req_handle) = spawn_mock_server("200 OK", merge_body).await;
        let client = VoiceClient::new(ClientConfig::new(base_url, "pv_lab_testkey123456")).unwrap();
        let merged = client.merge_speaker("spk_1", "spk_2").await.unwrap();
        assert_eq!(merged.merged_source_speaker_id, "spk_2");
        assert_eq!(merged.moved_sample_count, 2);
        let raw_req = req_handle.await.unwrap();
        assert!(raw_req
            .lines()
            .next()
            .unwrap()
            .starts_with("POST /v1/voiceprints/speakers/spk_1/merge "));
        assert!(raw_req.contains(r#""source_speaker_id":"spk_2""#));

        // PATCH /v1/voiceprints/speakers/{id} returning 409 Conflict
        let (base_url, req_handle) = spawn_mock_server(
            "409 Conflict",
            r#"{"error":"a live speaker with name 'Alex Rivera' already exists"}"#.into(),
        )
        .await;
        let client = VoiceClient::new(ClientConfig::new(base_url, "pv_lab_testkey123456")).unwrap();
        let err = client
            .update_speaker(
                "spk_2",
                &UpdateSpeakerRequest {
                    display_name: Some("Alex Rivera".into()),
                    expected_revision: Some(7),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(err, Error::BadRequest { status: 409, .. }));
        let raw_req = req_handle.await.unwrap();
        assert!(raw_req
            .lines()
            .next()
            .unwrap()
            .starts_with("PATCH /v1/voiceprints/speakers/spk_2 "));
        assert!(raw_req.contains(r#""expected_revision":7"#));

        // DELETE /v1/voiceprints/speakers/{id}
        let (base_url, req_handle) =
            spawn_mock_server("200 OK", r#"{"deleted":true,"speaker_id":"spk_2"}"#.into()).await;
        let client = VoiceClient::new(ClientConfig::new(base_url, "pv_lab_testkey123456")).unwrap();
        let del = client.delete_speaker("spk_2").await.unwrap();
        assert!(del.deleted);
        assert_eq!(del.speaker_id, "spk_2");
        let raw_req = req_handle.await.unwrap();
        assert!(raw_req
            .lines()
            .next()
            .unwrap()
            .starts_with("DELETE /v1/voiceprints/speakers/spk_2 "));

        // DELETE /v1/voiceprints/samples/{id}
        let (base_url, req_handle) =
            spawn_mock_server("200 OK", r#"{"deleted":true,"sample_id":"vps_1"}"#.into()).await;
        let client = VoiceClient::new(ClientConfig::new(base_url, "pv_lab_testkey123456")).unwrap();
        let del_sample = client.delete_sample("vps_1").await.unwrap();
        assert!(del_sample.deleted);
        assert_eq!(del_sample.sample_id, "vps_1");
        let raw_req = req_handle.await.unwrap();
        assert!(raw_req
            .lines()
            .next()
            .unwrap()
            .starts_with("DELETE /v1/voiceprints/samples/vps_1 "));
    }

    #[test]
    fn monotonic_revision_types_roundtrip_and_batch_constant_matches_server() {
        assert_eq!(MAX_GALLERY_BATCH_SAMPLES, 100);
        assert_eq!(MAX_GALLERY_PAGE_LIMIT, 500);

        let patch = UpdateSpeakerRequest {
            display_name: Some("Jordan Patel".into()),
            expected_revision: Some(42),
            ..Default::default()
        };
        let patch_val = serde_json::to_value(&patch).unwrap();
        assert_eq!(patch_val["expected_revision"], 42);
        let decoded_patch: UpdateSpeakerRequest = serde_json::from_value(patch_val).unwrap();
        assert_eq!(decoded_patch.expected_revision, Some(42));

        let omitted_patch = UpdateSpeakerRequest {
            display_name: Some("Jordan Patel".into()),
            ..Default::default()
        };
        let omitted_val = serde_json::to_value(&omitted_patch).unwrap();
        assert!(omitted_val.get("expected_revision").is_none());

        let page: VoiceprintGalleryResponse = serde_json::from_value(serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T01:05:00Z",
            "cursor_revision": 19,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        }))
        .unwrap();
        assert_eq!(page.snapshot_revision, None);
        assert_eq!(page.cursor_revision, 19);
        assert!(!page.has_more);
        assert_eq!(page.next_page_token, None);
        assert_eq!(page.next_revision, None);
    }

    #[tokio::test]
    async fn gallery_page_token_validation_and_conflict_status() {
        let client = VoiceClient::new(ClientConfig::new(
            "http://127.0.0.1:9",
            "pv_lab_testkey123456",
        ))
        .unwrap();

        // Empty or whitespace-only page_token fails validation before any network call.
        let empty_err = client
            .get_gallery(&GalleryQuery {
                page_token: Some("   ".into()),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert!(matches!(empty_err, Error::Config(_)));
        assert!(empty_err.to_string().contains("page_token"));

        // Overlong (> 2048 chars) page_token fails validation before any network call.
        let overlong_err = client
            .get_gallery(&GalleryQuery {
                page_token: Some("a".repeat(MAX_GALLERY_PAGE_TOKEN_LEN + 1)),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert!(matches!(overlong_err, Error::Config(_)));
        assert!(overlong_err.to_string().contains("page_token"));

        // Exactly 2048 chars succeeds and serializes cleanly, and 409 preserves HTTP status code.
        let max_token = "t".repeat(MAX_GALLERY_PAGE_TOKEN_LEN);
        let (base_url, req_handle) = spawn_mock_server(
            "409 Conflict",
            r#"{"error":"gallery snapshot changed during pagination"}"#.into(),
        )
        .await;
        let conflict_client =
            VoiceClient::new(ClientConfig::new(base_url, "pv_lab_testkey123456")).unwrap();
        let conflict_err = conflict_client
            .get_gallery(&GalleryQuery {
                namespace: Some("team-alpha".into()),
                page_token: Some(max_token.clone()),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert_eq!(conflict_err.status(), Some(409));
        assert!(matches!(
            conflict_err,
            Error::BadRequest { status: 409, .. }
        ));
        let raw_req = req_handle.await.unwrap();
        let first_line = raw_req.lines().next().unwrap();
        assert!(first_line.contains(&format!("page_token={max_token}")));
    }
}
