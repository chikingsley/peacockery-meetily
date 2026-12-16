//! `POST /v1/text`.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::client::{decode, VoiceClient};
use crate::error::{Error, Result};

/// The server caps each attempt at 10 s; this covers the primary plus 3 fallbacks.
const TEXT_TIMEOUT: Duration = Duration::from_secs(50);
/// Per-chunk caption translation timeout (fits slower iGPU turns).
const CAPTION_TRANSLATE_TIMEOUT: Duration = Duration::from_secs(20);
/// Maximum characters per caption translation chunk so long spoken turns stay fast.
const CAPTION_CHUNK_MAX_CHARS: usize = 600;
/// Most fallback models the server accepts.
pub const MAX_FALLBACK_MODELS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub content: String,
}

impl Message {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: Role::System,
            content: content.into(),
        }
    }
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
        }
    }
}

/// `context`: ids the server echoes back and records (meeting id, stable per-retry turn id).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

/// `routing`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Routing {
    /// Tried in order after the primary model; at most 3.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fallback_models: Vec<String>,
    /// 500–10000 ms per attempt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_timeout_ms: Option<u32>,
}

/// `POST /v1/text` body (strict on the server: only these fields).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRequest {
    pub model: String,
    pub messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<TextContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing: Option<Routing>,
}

impl TextRequest {
    pub fn new(model: impl Into<String>, messages: Vec<Message>) -> Self {
        Self {
            model: model.into(),
            messages,
            max_output_tokens: None,
            temperature: None,
            context: None,
            routing: None,
        }
    }
}

/// Token usage.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextUsage {
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub reasoning_tokens: Option<u64>,
    #[serde(default)]
    pub total_tokens: Option<u64>,
    #[serde(default)]
    pub provider_cost_usd: Option<f64>,
}

/// `POST /v1/text` response.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextResponse {
    #[serde(default)]
    pub text: String,
    /// The model that answered (a fallback when the primary failed).
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub upstream_model: Option<String>,
    /// `stop`, `length`, …
    #[serde(default)]
    pub finish_reason: Option<String>,
    #[serde(default)]
    pub provider_latency_ms: Option<f64>,
    #[serde(default)]
    pub usage: TextUsage,
    #[serde(default)]
    pub context: Option<Value>,
    #[serde(default)]
    pub warnings: Vec<Value>,
}

impl VoiceClient {
    /// Translate finalized text using the hosted caption model.
    pub async fn translate_caption(
        &self,
        source_lang: &str,
        target_lang: &str,
        text: &str,
    ) -> Result<String> {
        let mut translations = Vec::new();
        for chunk in split_caption_chunks(text, CAPTION_CHUNK_MAX_CHARS) {
            let response = self
                .api()
                .post(self.url("v1/text/translate")?)
                .timeout(CAPTION_TRANSLATE_TIMEOUT)
                .json(&serde_json::json!({
                    "source_lang": source_lang,
                    "target_lang": target_lang,
                    "text": chunk,
                }))
                .send()
                .await?;
            translations.push(decode::<TextResponse>(response).await?.text);
        }
        Ok(join_translated_chunks(&translations, target_lang))
    }

    /// Generate text. `finishReason: "length"` is returned as [`Error::Truncated`] with the partial response.
    pub async fn generate(&self, request: &TextRequest) -> Result<TextResponse> {
        validate(request)?;
        let response = self
            .api()
            .post(self.url("v1/text")?)
            .timeout(TEXT_TIMEOUT)
            .json(request)
            .send()
            .await?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let seconds = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok());
            let body = response.text().await?;
            let ms = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.pointer("/failure/retryAfterMs").and_then(Value::as_u64));
            if seconds.is_some() || ms.is_some() {
                let delay = std::time::Duration::from_secs(seconds.unwrap_or_default())
                    .max(std::time::Duration::from_millis(ms.unwrap_or_default()));
                return Err(Error::TextBackoff { status, delay });
            }
            return Err(Error::from_status(status, body));
        }
        let response: TextResponse = decode(response).await?;
        if response.finish_reason.as_deref() == Some("length") {
            return Err(Error::Truncated(Box::new(response)));
        }
        if response.text.trim().is_empty() {
            return Err(Error::Decode(format!(
                "model {} returned no text",
                response.model
            )));
        }
        Ok(response)
    }
}

/// Split long ASR turns into chunks of at most `max_chars` Unicode scalar values,
/// preferring sentence punctuation (`.?!。？！\n`), then whitespace, then a clean char boundary.
fn split_caption_chunks(text: &str, max_chars: usize) -> Vec<&str> {
    let mut chunks = Vec::new();
    let mut remaining = text.trim();
    let max_chars = max_chars.max(1);
    while !remaining.is_empty() {
        let limit = remaining
            .char_indices()
            .nth(max_chars)
            .map_or(remaining.len(), |(i, _)| i);
        let end = if limit < remaining.len() {
            let candidate = &remaining[..limit];
            let min_split = remaining
                .char_indices()
                .nth(max_chars / 2)
                .map_or(0, |(i, _)| i);
            candidate
                .rmatch_indices(['.', '?', '!', '。', '？', '！', '\n'])
                .find(|(i, _)| *i >= min_split)
                .or_else(|| {
                    candidate
                        .rmatch_indices(char::is_whitespace)
                        .find(|(i, _)| *i >= min_split)
                })
                .map_or(limit, |(i, stop)| i + stop.len())
        } else {
            limit
        };
        let piece = remaining[..end].trim_end();
        if !piece.is_empty() {
            chunks.push(piece);
        }
        remaining = remaining[end..].trim_start();
    }
    chunks
}

fn join_translated_chunks(chunks: &[String], target_lang: &str) -> String {
    if target_lang != "zh-TW" {
        return chunks.join(" ");
    }
    let mut out = String::new();
    for chunk in chunks {
        let piece = chunk.trim();
        if piece.is_empty() {
            continue;
        }
        if !out.is_empty()
            && out
                .chars()
                .last()
                .is_some_and(|c| c.is_ascii_alphanumeric())
            && piece
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
        {
            out.push(' ');
        }
        out.push_str(piece);
    }
    out
}

fn validate(request: &TextRequest) -> Result<()> {
    if request.model.trim().is_empty() {
        return Err(Error::Config("text model is empty".into()));
    }
    if request.messages.is_empty() || request.messages.iter().any(|m| m.content.is_empty()) {
        return Err(Error::Config("text messages must be non-empty".into()));
    }
    if let Some(routing) = &request.routing {
        if routing.fallback_models.len() > MAX_FALLBACK_MODELS {
            return Err(Error::Config(format!(
                "at most {MAX_FALLBACK_MODELS} fallback models"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_wire_shape() {
        let mut r = TextRequest::new(
            "google-gemini-3.8-flash",
            vec![Message::system("Summarize."), Message::user("transcript")],
        );
        r.max_output_tokens = Some(1500);
        r.context = Some(TextContext {
            conversation_id: Some("m1".into()),
            turn_id: None,
        });
        r.routing = Some(Routing {
            fallback_models: vec!["deepseek-deepseek-v4-flash".into()],
            attempt_timeout_ms: None,
        });
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "model": "google-gemini-3.8-flash",
                "messages": [{"role":"system","content":"Summarize."},{"role":"user","content":"transcript"}],
                "maxOutputTokens": 1500,
                "context": {"conversationId": "m1"},
                "routing": {"fallbackModels": ["deepseek-deepseek-v4-flash"]}
            })
        );
        assert!(validate(&r).is_ok());
        r.routing.as_mut().unwrap().fallback_models = vec!["a".into(); 4];
        assert!(matches!(validate(&r), Err(Error::Config(_))));
        assert!(matches!(
            validate(&TextRequest::new("m", vec![])),
            Err(Error::Config(_))
        ));
        assert!(matches!(
            validate(&TextRequest::new("m", vec![Message::user("")])),
            Err(Error::Config(_))
        ));
    }

    #[test]
    fn parses_live_response() {
        let body = r#"{"cache":{},"context":{"requestId":"request_c7","turnId":"turn_93"},"finishReason":"stop",
            "model":"google-gemini-3.8-flash","provider":"google","providerLatencyMs":4387,"upstreamModel":"gemini-3.8-flash",
            "usage":{"inputTokens":12464,"outputTokens":213,"textTokens":213,"totalTokens":12677},
            "warnings":[{"feature":"reasoning","type":"unsupported"}],"outputType":"text","text":"- Notes"}"#;
        let r: TextResponse = serde_json::from_str(body).unwrap();
        assert_eq!(r.text, "- Notes");
        assert_eq!(r.finish_reason.as_deref(), Some("stop"));
        assert_eq!(r.usage.total_tokens, Some(12677));
        assert_eq!(r.provider_latency_ms, Some(4387.0));
        assert_eq!(r.warnings.len(), 1);
    }

    #[test]
    fn split_caption_chunks_respects_sentence_whitespace_and_char_boundaries() {
        assert!(split_caption_chunks("   ", CAPTION_CHUNK_MAX_CHARS).is_empty());
        assert_eq!(
            split_caption_chunks("Short turn.", CAPTION_CHUNK_MAX_CHARS),
            vec!["Short turn."]
        );

        // Long English monologue with sentence boundaries splits cleanly under 600 chars.
        let sentence = "We need the updated Schedule 40 stainless fitting quote before Friday. ";
        let monologue = sentence.repeat(12); // ~852 chars
        let chunks = split_caption_chunks(&monologue, CAPTION_CHUNK_MAX_CHARS);
        assert_eq!(chunks.len(), 2);
        assert!(chunks
            .iter()
            .all(|c| c.chars().count() <= CAPTION_CHUNK_MAX_CHARS));
        assert!(chunks[0].ends_with('.'));
        assert!(chunks[1].ends_with('.'));

        // Long English turn with no punctuation falls back to whitespace.
        let run_on = "confirm the revised lead time and shipping cost ".repeat(16); // ~768 chars
        let ws_chunks = split_caption_chunks(&run_on, CAPTION_CHUNK_MAX_CHARS);
        assert_eq!(ws_chunks.len(), 2);
        assert!(ws_chunks
            .iter()
            .all(|c| c.chars().count() <= CAPTION_CHUNK_MAX_CHARS));
        assert!(!ws_chunks[0].ends_with(' '));
        assert_eq!(ws_chunks.join(" "), run_on.trim());

        // Continuous CJK without spaces or punctuation falls back cleanly on a UTF-8 char boundary.
        let continuous_cjk = "報價確認中".repeat(150); // 750 chars
        let cjk_chunks = split_caption_chunks(&continuous_cjk, CAPTION_CHUNK_MAX_CHARS);
        assert_eq!(cjk_chunks.len(), 2);
        assert_eq!(cjk_chunks[0].chars().count(), CAPTION_CHUNK_MAX_CHARS);
        assert_eq!(cjk_chunks[1].chars().count(), 150);
    }

    #[tokio::test]
    async fn translate_caption_posts_target_lang_and_chunks_long_turns() {
        use std::sync::{Arc, Mutex};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_server = Arc::clone(&captured);

        let server = tokio::spawn(async move {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = stream.read(&mut tmp).await.unwrap();
                    assert!(n > 0);
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let request_line = headers.lines().next().unwrap_or_default().to_string();
                let content_len: usize = headers
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while buf.len() < header_end + content_len {
                    let n = stream.read(&mut tmp).await.unwrap();
                    assert!(n > 0);
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body: Value =
                    serde_json::from_slice(&buf[header_end..header_end + content_len]).unwrap();
                captured_server.lock().unwrap().push((request_line, body));

                let reply_text = if idx == 0 {
                    "第一段翻譯。"
                } else {
                    "第二段翻譯。"
                };
                let reply_json =
                    serde_json::json!({"model": "translate-gemma", "text": reply_text}).to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply_json.len(),
                    reply_json
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let client = VoiceClient::new(crate::client::ClientConfig::new(
            format!("http://{addr}"),
            "pv_lab_testkey",
        ))
        .unwrap();
        let long_english =
            "Can you confirm the revised shipping schedule for the Moxa NPort units before noon? "
                .repeat(10); // ~840 chars -> 2 chunks
        let translated = client
            .translate_caption("en", "zh-TW", &long_english)
            .await
            .unwrap();
        server.await.unwrap();

        assert_eq!(translated, "第一段翻譯。第二段翻譯。");
        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for (request_line, payload) in requests.iter() {
            assert!(
                request_line.starts_with("POST /v1/text/translate "),
                "unexpected request line: {request_line}"
            );
            assert_eq!(payload["source_lang"], "en");
            assert_eq!(payload["target_lang"], "zh-TW");
            let chunk_text = payload["text"].as_str().unwrap();
            assert!(!chunk_text.is_empty());
            assert!(chunk_text.chars().count() <= CAPTION_CHUNK_MAX_CHARS);
        }
    }
}
