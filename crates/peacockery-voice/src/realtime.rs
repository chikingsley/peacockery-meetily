//! `/v1/realtime` WebSocket: options → query, typed events, PCM sender, close handshake.

use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use url::Url;

use crate::artifact::{de_speaker, Artifact};
use crate::catalog::ModelFamily;
use crate::client::{
    check, ensure_crypto_provider, VoiceClient, HEADER_CLIENT_SESSION_ID, JSON_TIMEOUT,
};
use crate::error::{Error, Result};

/// Audio sample rate the app streams.
pub const SAMPLE_RATE: u32 = 16_000;
/// Samples in one 100 ms frame at 16 kHz.
pub const FRAME_SAMPLES: usize = 1_600;
/// How long `finish` waits for the terminal event by default.
pub const DEFAULT_FINISH_TIMEOUT: Duration = Duration::from_secs(20);
/// Buffered events between the socket reader and the consumer.
const EVENT_BUFFER: usize = 4096;

/// Options for one realtime session.
#[derive(Debug, Clone, PartialEq)]
pub struct RealtimeOptions {
    /// WebSocket model id (`routes.realtime.model`, see [`crate::Catalog::realtime_model_id`]).
    pub model: String,
    pub sample_rate: u32,
    /// ISO-639-1 code; `None` or `"auto"` lets the provider detect.
    pub language: Option<String>,
    /// Speaker labels on the stream (Scribe v3, Voxtral realtime 3, Deepgram, Cohere).
    pub diarize: bool,
    /// Voxtral realtime 3 only: 80–1200 or 2400 ms.
    pub target_streaming_delay_ms: Option<u32>,
    /// Vocabulary hints. Sent as `keyterm` on Deepgram/Scribe and merged into `context_bias` on Voxtral 3.
    pub keyterms: Vec<String>,
    /// Voxtral realtime 3 only.
    pub context_bias: Vec<String>,

    /// `X-Peacockery-Client-Session-ID` (the meeting id).
    pub client_session_id: Option<String>,
}

impl RealtimeOptions {
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            sample_rate: SAMPLE_RATE,
            language: Some("en".into()),
            diarize: false,
            target_streaming_delay_ms: None,
            keyterms: Vec::new(),
            context_bias: Vec::new(),
            client_session_id: None,
        }
    }

    /// Query pairs valid for this model family, in a stable order. Options the family does not
    /// support are left out; contradictory options are an error.
    pub fn query_pairs(&self) -> Result<Vec<(&'static str, String)>> {
        let family = ModelFamily::of(&self.model);
        if self.model.trim().is_empty() {
            return Err(Error::Config("realtime model is empty".into()));
        }
        if self.sample_rate == 0 {
            return Err(Error::Config("sample_rate must be positive".into()));
        }
        let mut pairs = vec![
            ("model", self.model.clone()),
            ("encoding", "linear16".to_string()),
            ("sample_rate", self.sample_rate.to_string()),
        ];
        if let Some(lang) = self
            .language
            .as_deref()
            .map(str::trim)
            .filter(|l| !l.is_empty() && *l != "auto")
        {
            pairs.push(("language", lang.to_string()));
        }
        if self.diarize {
            pairs.push(("diarize", "true".into()));
        }
        let terms = |list: &[String]| -> Vec<String> {
            let mut out: Vec<String> = Vec::new();
            for t in list.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
                if !out.iter().any(|o| o == t) {
                    out.push(t.to_string());
                }
            }
            out
        };
        match family {
            ModelFamily::VoxtralRealtime3 => {
                if let Some(delay) = self.target_streaming_delay_ms {
                    if !((80..=1200).contains(&delay) || delay == 2400) {
                        return Err(Error::Config(format!(
                            "target_streaming_delay_ms {delay} must be 80–1200 or 2400"
                        )));
                    }
                    pairs.push(("target_streaming_delay_ms", delay.to_string()));
                }
                for term in terms(&[self.context_bias.clone(), self.keyterms.clone()].concat()) {
                    pairs.push(("context_bias", term));
                }
            }
            ModelFamily::Deepgram | ModelFamily::Scribe => {
                for term in terms(&self.keyterms) {
                    pairs.push(("keyterm", term));
                }
            }
            ModelFamily::Mistral | ModelFamily::Cohere | ModelFamily::Other => {}
        }
        Ok(pairs)
    }

    /// Full `wss://…/v1/realtime?…` URL.
    pub fn url(&self, client: &VoiceClient) -> Result<Url> {
        let mut url = client.ws_url("v1/realtime")?;
        url.query_pairs_mut().extend_pairs(self.query_pairs()?);
        Ok(url)
    }
}

/// A word, segment or speaker turn inside a live transcript event (camelCase on the wire).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSegment {
    #[serde(default)]
    pub start_seconds: Option<f64>,
    #[serde(default)]
    pub end_seconds: Option<f64>,
    #[serde(default)]
    pub text: String,
    #[serde(default, deserialize_with = "de_speaker")]
    pub speaker: Option<String>,
}

/// Payload of `transcript.interim` / `transcript.delta` / `transcript.committed`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TranscriptEvent {
    #[serde(default)]
    pub sequence: u64,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub segments: Vec<LiveSegment>,
    #[serde(default)]
    pub speaker_turns: Vec<LiveSegment>,
    #[serde(default)]
    pub words: Vec<LiveSegment>,
    #[serde(default)]
    pub speech_final: Option<bool>,
}

/// `session.failed.error`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SessionError {
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
}

/// Every server event of protocol version 1. Unknown types are preserved as [`RealtimeEvent::Other`].
#[derive(Debug, Clone, PartialEq)]
pub enum RealtimeEvent {
    SessionStarted {
        session_id: String,
        model: String,
        language: Option<String>,
    },
    /// One per binary frame received by the server.
    AudioReceived {
        audio_bytes: u64,
        chunk_bytes: u64,
        message_count: u64,
    },
    /// Full current hypothesis (Deepgram, Scribe): replaces the preview.
    Interim(TranscriptEvent),
    /// Text fragment to append verbatim (Voxtral).
    Delta(TranscriptEvent),
    /// Final segment (Deepgram `is_final`, Scribe VAD commit, Voxtral diarized fragment).
    Committed(TranscriptEvent),
    TurnStart {
        time_seconds: f64,
    },
    TurnEagerEnd {
        time_seconds: f64,
    },
    TurnResume {
        time_seconds: f64,
    },
    TurnEnd {
        time_seconds: f64,
        end_reason: Option<String>,
    },
    SessionCompleted {
        session_id: String,
        result: Box<Artifact>,
    },
    SessionFailed {
        session_id: String,
        error: SessionError,
        result: Option<Box<Artifact>>,
    },
    SessionDiscarded {
        session_id: String,
    },
    Pong,
    /// Echo of a text frame the server did not understand as control.
    TextReceived(Value),
    /// Echo of an unknown JSON control message.
    EventReceived(Value),
    Other {
        kind: String,
        raw: Value,
    },
}

impl RealtimeEvent {
    /// Parse one text frame.
    pub fn parse(text: &str) -> Result<Self> {
        Self::from_value(serde_json::from_str(text)?)
    }

    /// Parse one event object.
    pub fn from_value(raw: Value) -> Result<Self> {
        let kind = raw
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let str_field = |k: &str| {
            raw.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let num = |k: &str| raw.get(k).and_then(Value::as_f64).unwrap_or(0.0);
        let int = |k: &str| raw.get(k).and_then(Value::as_u64).unwrap_or(0);
        let transcript = || TranscriptEvent::deserialize(&raw);
        let artifact = |v: Option<&Value>| -> Result<Option<Box<Artifact>>> {
            match v {
                Some(v) if v.is_object() => Ok(Some(Box::new(Artifact::from_value(v.clone())?))),
                _ => Ok(None),
            }
        };
        Ok(match kind.as_str() {
            "session.started" => RealtimeEvent::SessionStarted {
                session_id: str_field("session_id"),
                model: str_field("model"),
                language: raw
                    .get("language")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
            "audio.received" => RealtimeEvent::AudioReceived {
                audio_bytes: int("audio_bytes"),
                chunk_bytes: int("chunk_bytes"),
                message_count: int("message_count"),
            },
            "transcript.interim" => RealtimeEvent::Interim(transcript()?),
            "transcript.delta" => RealtimeEvent::Delta(transcript()?),
            "transcript.committed" => RealtimeEvent::Committed(transcript()?),
            "turn.start" => RealtimeEvent::TurnStart {
                time_seconds: num("time_seconds"),
            },
            "turn.eager_end" => RealtimeEvent::TurnEagerEnd {
                time_seconds: num("time_seconds"),
            },
            "turn.resume" => RealtimeEvent::TurnResume {
                time_seconds: num("time_seconds"),
            },
            "turn.end" => RealtimeEvent::TurnEnd {
                time_seconds: num("time_seconds"),
                end_reason: raw
                    .get("end_reason")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
            "session.completed" => RealtimeEvent::SessionCompleted {
                session_id: str_field("session_id"),
                result: artifact(raw.get("result"))?
                    .ok_or_else(|| Error::Decode("session.completed without result".into()))?,
            },
            "session.failed" => RealtimeEvent::SessionFailed {
                session_id: str_field("session_id"),
                error: raw
                    .get("error")
                    .map(SessionError::deserialize)
                    .transpose()?
                    .unwrap_or_default(),
                result: artifact(raw.get("result"))?,
            },
            "session.discarded" => RealtimeEvent::SessionDiscarded {
                session_id: str_field("session_id"),
            },
            "pong" => RealtimeEvent::Pong,
            "text.received" => RealtimeEvent::TextReceived(raw),
            "event.received" => RealtimeEvent::EventReceived(raw),
            _ => RealtimeEvent::Other { kind, raw },
        })
    }
}

/// How a session ended.
#[derive(Debug, Clone, PartialEq)]
pub enum RealtimeTerminal {
    Completed {
        session_id: String,
        result: Box<Artifact>,
    },
    Failed {
        session_id: String,
        error: SessionError,
        result: Option<Box<Artifact>>,
    },
    Discarded {
        session_id: String,
    },
}

impl RealtimeTerminal {
    pub fn session_id(&self) -> &str {
        match self {
            RealtimeTerminal::Completed { session_id, .. }
            | RealtimeTerminal::Failed { session_id, .. }
            | RealtimeTerminal::Discarded { session_id } => session_id,
        }
    }

    /// The provider's artifact, when the server sent one.
    pub fn result(&self) -> Option<&Artifact> {
        match self {
            RealtimeTerminal::Completed { result, .. } => Some(result),
            RealtimeTerminal::Failed { result, .. } => result.as_deref(),
            RealtimeTerminal::Discarded { .. } => None,
        }
    }
}

impl VoiceClient {
    /// `DELETE /v1/realtime/sessions/{session_id}`: remove a discarded realtime session on the server.
    /// Returns `Ok(true)` when the server confirms deletion (HTTP 204 or 200 with `deleted != false`).
    pub async fn delete_realtime_session(&self, session_id: &str) -> Result<bool> {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return Err(Error::Config("session_id is empty".into()));
        }
        let mut url = self.url("v1/realtime/sessions")?;
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| Error::Config("cannot build realtime session delete url".into()))?;
            segments.push(trimmed);
        }
        let response = self.api().delete(url).timeout(JSON_TIMEOUT).send().await?;
        let response = check(response).await?;
        if response.status().as_u16() == 204 {
            return Ok(true);
        }
        let bytes = response.bytes().await?;
        if bytes.is_empty() {
            return Ok(true);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|e| {
            let preview: String = String::from_utf8_lossy(&bytes).chars().take(300).collect();
            Error::Decode(format!("{e}; body starts {preview:?}"))
        })?;
        Ok(value
            .get("deleted")
            .and_then(Value::as_bool)
            .unwrap_or(true))
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Write half of a realtime session.
pub struct RealtimeSender {
    sink: SplitSink<Socket, Message>,
    reader: tokio::task::JoinHandle<()>,
    terminal: Option<oneshot::Receiver<Result<RealtimeTerminal>>>,
    /// Terminal outcome picked up early (after a failed send), handed out by `finish`.
    ended: Option<Result<RealtimeTerminal>>,
    bytes_sent: u64,
}

impl Drop for RealtimeSender {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

impl std::fmt::Debug for RealtimeSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RealtimeSender")
            .field("bytes_sent", &self.bytes_sent)
            .finish()
    }
}

/// An open realtime session.
pub struct RealtimeSession;

impl RealtimeSession {
    /// Open the WebSocket. Returns the PCM sender and the event stream (every event, including
    /// `audio.received` and the terminal one). HTTP rejections of the upgrade map to the usual
    /// [`Error`] variants with the response body (400 bad option, 401 key, 403 scope).
    pub async fn connect(
        client: &VoiceClient,
        options: RealtimeOptions,
    ) -> Result<(RealtimeSender, mpsc::Receiver<RealtimeEvent>)> {
        ensure_crypto_provider();
        let url = options.url(client)?;
        let mut request = url.as_str().into_client_request().map_err(ws_error)?;
        let headers = request.headers_mut();
        for (name, value) in client.auth_headers()? {
            headers.insert(name, value);
        }
        if let Some(id) = options
            .client_session_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let value = HeaderValue::from_str(id.trim()).map_err(|_| {
                Error::Config("client_session_id is not a valid header value".into())
            })?;
            headers.insert(HEADER_CLIENT_SESSION_ID, value);
        }
        let connect = tokio_tungstenite::connect_async(request);
        let (socket, _response) = tokio::time::timeout(Duration::from_secs(20), connect)
            .await
            .map_err(|_| Error::Timeout("realtime connect".into()))?
            .map_err(ws_error)?;
        let (sink, stream) = socket.split();
        let (events_tx, events_rx) = mpsc::channel(EVENT_BUFFER);
        let (terminal_tx, terminal_rx) = oneshot::channel();
        let reader = tokio::spawn(read_loop(stream, events_tx, terminal_tx));
        Ok((
            RealtimeSender {
                sink,
                reader,
                terminal: Some(terminal_rx),
                ended: None,
                bytes_sent: 0,
            },
            events_rx,
        ))
    }
}

async fn read_loop(
    mut stream: SplitStream<Socket>,
    events: mpsc::Sender<RealtimeEvent>,
    terminal: oneshot::Sender<Result<RealtimeTerminal>>,
) {
    let mut terminal = Some(terminal);
    let mut close_reason = String::from("socket ended");
    while let Some(message) = stream.next().await {
        let text = match message {
            Ok(Message::Text(text)) => text,
            Ok(Message::Close(frame)) => {
                close_reason = describe_close(frame.as_ref());
                break;
            }
            Ok(_) => continue,
            Err(err) => {
                close_reason = err.to_string();
                break;
            }
        };
        let event = match RealtimeEvent::parse(text.as_str()) {
            Ok(event) => event,
            Err(err) => {
                tracing::warn!(error = %err, "unparseable realtime event");
                continue;
            }
        };
        let finished = match &event {
            RealtimeEvent::SessionCompleted { session_id, result } => {
                Some(RealtimeTerminal::Completed {
                    session_id: session_id.clone(),
                    result: result.clone(),
                })
            }
            RealtimeEvent::SessionFailed {
                session_id,
                error,
                result,
            } => Some(RealtimeTerminal::Failed {
                session_id: session_id.clone(),
                error: error.clone(),
                result: result.clone(),
            }),
            RealtimeEvent::SessionDiscarded { session_id } => Some(RealtimeTerminal::Discarded {
                session_id: session_id.clone(),
            }),
            _ => None,
        };
        // A dropped receiver must not stop us from seeing the terminal event.
        let _ = events.send(event).await;
        if let Some(done) = finished {
            if let Some(tx) = terminal.take() {
                let _ = tx.send(Ok(done));
            }
        }
    }
    if let Some(tx) = terminal.take() {
        let _ = tx.send(Err(Error::RealtimeClosed(close_reason)));
    }
}

fn describe_close(frame: Option<&CloseFrame>) -> String {
    match frame {
        Some(f) => format!("close {} {}", u16::from(f.code), f.reason),
        None => "close without frame".into(),
    }
}

fn ws_error(err: tungstenite::Error) -> Error {
    match err {
        tungstenite::Error::Http(response) => {
            let status = response.status().as_u16();
            let body = response
                .body()
                .as_ref()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .unwrap_or_default();
            Error::from_status(status, body)
        }
        tungstenite::Error::Url(e) => Error::Config(format!("realtime url: {e}")),
        other => Error::Network(other.to_string()),
    }
}

impl RealtimeSender {
    /// Send mono s16le samples as one binary frame (send 100 ms = 1600 samples at a time, silence included).
    pub async fn send_pcm(&mut self, samples: &[i16]) -> Result<()> {
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for s in samples {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        let len = bytes.len() as u64;
        // A half-open TCP connection can keep a write pending while capture continues.
        let write = self.sink.send(Message::Binary(bytes.into()));
        match tokio::time::timeout(Duration::from_secs(5), write)
            .await
            .map_err(|_| Error::Timeout("realtime audio write".into()))?
        {
            Ok(()) => {
                self.bytes_sent += len;
                Ok(())
            }
            Err(err) => Err(self.send_failure(err).await),
        }
    }

    /// A send failed: prefer the server's own reason when the session already ended.
    async fn send_failure(&mut self, err: tungstenite::Error) -> Error {
        if self.ended.is_none() {
            if let Some(rx) = self.terminal.take() {
                // The reader reports the terminal event or the close reason right after the socket ends.
                match tokio::time::timeout(Duration::from_secs(2), rx).await {
                    Ok(Ok(outcome)) => self.ended = Some(outcome),
                    _ => return ws_error(err),
                }
            }
        }
        match &self.ended {
            Some(Ok(RealtimeTerminal::Failed { error, .. })) => Error::SessionFailed {
                code: error.code.clone(),
                message: error.message.clone(),
                retryable: error.retryable,
            },
            Some(Ok(RealtimeTerminal::Completed { .. })) => {
                Error::RealtimeClosed("session already completed".into())
            }
            Some(Ok(RealtimeTerminal::Discarded { .. })) => {
                Error::RealtimeClosed("session already discarded".into())
            }
            Some(Err(Error::RealtimeClosed(reason))) => Error::RealtimeClosed(reason.clone()),
            _ => ws_error(err),
        }
    }

    /// Audio bytes sent so far.
    pub fn bytes_sent(&self) -> u64 {
        self.bytes_sent
    }

    /// Seconds of audio sent so far at `sample_rate`.
    pub fn seconds_sent(&self, sample_rate: u32) -> f64 {
        self.bytes_sent as f64 / 2.0 / f64::from(sample_rate.max(1))
    }

    /// Send `{"type":"close"}` and wait for `session.completed` / `session.failed`.
    /// The server closes the socket afterwards; the event stream ends.
    /// A session that already ended returns its terminal outcome without sending anything.
    pub async fn finish(mut self, timeout: Duration) -> Result<RealtimeTerminal> {
        let deadline = tokio::time::Instant::now() + timeout;
        let result = if let Some(ended) = self.ended.take() {
            ended
        } else {
            let terminal = self
                .terminal
                .take()
                .ok_or_else(|| Error::RealtimeClosed("reader stopped".into()))?;
            let closing = async {
                let sent = self
                    .sink
                    .send(Message::Text(r#"{"type":"close"}"#.into()))
                    .await;
                match terminal.await {
                    Ok(Ok(done)) => Ok(done),
                    outcome => match sent {
                        Err(err) => Err(ws_error(err)),
                        Ok(()) => outcome.unwrap_or_else(|_| {
                            Err(Error::RealtimeClosed("reader stopped".into()))
                        }),
                    },
                }
            };
            tokio::time::timeout_at(deadline, closing)
                .await
                .map_err(|_| {
                    Error::Timeout(format!(
                        "realtime finish exceeded {} s",
                        timeout.as_secs_f32()
                    ))
                })?
        };
        let _ = tokio::time::timeout_at(deadline, self.sink.close()).await;
        result
    }

    /// Send `{"type":"discard"}` and wait for `session.discarded` (or another terminal event).
    /// A session that already ended returns its terminal outcome without sending anything.
    pub async fn discard(mut self, timeout: Duration) -> Result<RealtimeTerminal> {
        let deadline = tokio::time::Instant::now() + timeout;
        let result = if let Some(ended) = self.ended.take() {
            ended
        } else {
            let terminal = self
                .terminal
                .take()
                .ok_or_else(|| Error::RealtimeClosed("reader stopped".into()))?;
            let discarding = async {
                let sent = self
                    .sink
                    .send(Message::Text(r#"{"type":"discard"}"#.into()))
                    .await;
                match terminal.await {
                    Ok(Ok(done)) => Ok(done),
                    outcome => match sent {
                        Err(err) => Err(ws_error(err)),
                        Ok(()) => outcome.unwrap_or_else(|_| {
                            Err(Error::RealtimeClosed("reader stopped".into()))
                        }),
                    },
                }
            };
            tokio::time::timeout_at(deadline, discarding)
                .await
                .map_err(|_| {
                    Error::Timeout(format!(
                        "realtime discard exceeded {} s",
                        timeout.as_secs_f32()
                    ))
                })?
        };
        let _ = tokio::time::timeout_at(deadline, self.sink.close()).await;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::ClientConfig;

    fn client() -> VoiceClient {
        VoiceClient::new(ClientConfig::new(
            "https://voice-lab.peacockery.studio",
            "pv_lab_test",
        ))
        .unwrap()
    }

    fn keys(o: &RealtimeOptions) -> Vec<String> {
        o.query_pairs()
            .unwrap()
            .into_iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect()
    }

    #[tokio::test]
    async fn stalled_peer_bounds_audio_write_and_entire_finish() {
        use tokio::net::TcpListener;
        use tokio_tungstenite::tungstenite::protocol::Role;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socket = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (_stalled_peer, _) = listener.accept().await.unwrap();
        let ws =
            WebSocketStream::from_raw_socket(MaybeTlsStream::Plain(socket), Role::Client, None)
                .await;
        let (sink, stream) = ws.split();
        let (events, _rx) = mpsc::channel(1);
        let (tx, terminal) = oneshot::channel();
        let reader = tokio::spawn(read_loop(stream, events, tx));
        let handle = reader.abort_handle();
        let mut sender = RealtimeSender {
            sink,
            terminal: Some(terminal),
            reader,
            ended: None,
            bytes_sent: 0,
        };
        let audio = vec![0; 8 * 1024 * 1024];
        let write = tokio::time::timeout(Duration::from_secs(10), sender.send_pcm(&audio))
            .await
            .unwrap();
        assert!(matches!(write, Err(Error::Timeout(_))));
        let finish = tokio::time::timeout(
            Duration::from_secs(1),
            sender.finish(Duration::from_millis(25)),
        )
        .await
        .unwrap();
        assert!(matches!(finish, Err(Error::Timeout(_))));
        tokio::task::yield_now().await;
        assert!(handle.is_finished());
    }

    #[test]
    fn voxtral3_query() {
        let mut o = RealtimeOptions::new("mistral-voxtral-mini-transcribe-realtime-3");
        o.target_streaming_delay_ms = Some(480);
        o.keyterms = vec!["Acme-Corp".into(), " ".into(), "Kubernetes".into()];
        o.context_bias = vec!["Kubernetes".into()];

        assert_eq!(
            keys(&o),
            [
                "model=mistral-voxtral-mini-transcribe-realtime-3",
                "encoding=linear16",
                "sample_rate=16000",
                "language=en",
                "target_streaming_delay_ms=480",
                "context_bias=Kubernetes",
                "context_bias=Acme-Corp",
            ]
        );
        let url = o.url(&client()).unwrap();
        assert!(url
            .as_str()
            .starts_with("wss://voice-lab.peacockery.studio/v1/realtime?model=mistral-voxtral"));
        assert!(url
            .as_str()
            .contains("context_bias=Kubernetes&context_bias=Acme-Corp"));

        o.diarize = true;
        assert!(keys(&o).contains(&"diarize=true".to_string()));
        o.target_streaming_delay_ms = Some(1500);
        assert!(matches!(o.query_pairs(), Err(Error::Config(_))));
        o.target_streaming_delay_ms = Some(2400);
        assert!(o.query_pairs().is_ok());
    }

    #[test]
    fn other_families_drop_voxtral_options() {
        for model in ["deepgram-nova-3", "elevenlabs-scribe_v3"] {
            let mut o = RealtimeOptions::new(model);
            o.target_streaming_delay_ms = Some(480);
            o.context_bias = vec!["X".into()];
            o.keyterms = vec!["Kubernetes".into(), "Kubernetes".into()];

            o.language = Some("auto".into());
            assert_eq!(
                keys(&o),
                [
                    format!("model={model}"),
                    "encoding=linear16".into(),
                    "sample_rate=16000".into(),
                    "keyterm=Kubernetes".into()
                ]
            );
        }
        let mut o = RealtimeOptions::new("cohere-transcribe");
        o.keyterms = vec!["Kubernetes".into()];
        o.context_bias = vec!["X".into()];
        assert_eq!(keys(&o).len(), 4);
        let mut o = RealtimeOptions::new("mistral-voxtral-mini-transcribe-realtime-2602");
        o.context_bias = vec!["X".into()];
        o.target_streaming_delay_ms = Some(480);
        assert_eq!(keys(&o).len(), 4);
        o.diarize = true;
        assert_eq!(keys(&o).len(), 5);
    }

    #[test]
    fn diarize_supported_across_live_models() {
        let mut v3 = RealtimeOptions::new("elevenlabs-scribe_v3");
        v3.diarize = true;
        assert!(keys(&v3).contains(&"diarize=true".to_string()));
        let mut cohere = RealtimeOptions::new("cohere-transcribe");
        cohere.diarize = true;
        assert!(keys(&cohere).contains(&"diarize=true".to_string()));
        let mut nano = RealtimeOptions::new("cohere-transcribe-nano");
        nano.diarize = true;
        assert!(keys(&nano).contains(&"diarize=true".to_string()));
        let mut nova = RealtimeOptions::new("deepgram-nova-3");
        nova.diarize = true;
        assert!(keys(&nova).contains(&"diarize=true".to_string()));
        assert!(matches!(
            RealtimeOptions::new(" ").query_pairs(),
            Err(Error::Config(_))
        ));
    }

    fn fixture(name: &str) -> Vec<Value> {
        let path = format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn parses_every_fixture_event() {
        for name in [
            "vox-plain.json",
            "vox-turn.json",
            "vox-diar.json",
            "nova.json",
        ] {
            let events: Vec<_> = fixture(name)
                .into_iter()
                .map(|v| RealtimeEvent::from_value(v).unwrap())
                .collect();
            assert!(
                matches!(&events[0], RealtimeEvent::SessionStarted { session_id, .. } if session_id.starts_with("rt_")),
                "{name}"
            );
            assert!(
                matches!(events.last().unwrap(), RealtimeEvent::SessionCompleted { result, .. } if !result.text.is_empty()),
                "{name}"
            );
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, RealtimeEvent::Other { .. })),
                "{name}"
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(
                        e,
                        RealtimeEvent::SessionCompleted { .. }
                            | RealtimeEvent::SessionFailed { .. }
                    ))
                    .count(),
                1
            );
        }
        let diar: Vec<_> = fixture("vox-diar.json")
            .into_iter()
            .map(|v| RealtimeEvent::from_value(v).unwrap())
            .collect();
        let RealtimeEvent::Committed(c) = &diar[1] else {
            panic!("{:?}", diar[1])
        };
        assert_eq!(c.segments[0].speaker.as_deref(), Some("speaker_1"));
        assert_eq!(c.segments[0].start_seconds, None);
        let nova: Vec<_> = fixture("nova.json")
            .into_iter()
            .map(|v| RealtimeEvent::from_value(v).unwrap())
            .collect();
        let RealtimeEvent::Committed(c) = &nova[1] else {
            panic!()
        };
        assert_eq!(
            (c.segments[0].start_seconds, c.segments[0].end_seconds),
            (Some(0.0), Some(0.53))
        );
        let turn: Vec<_> = fixture("vox-turn.json")
            .into_iter()
            .map(|v| RealtimeEvent::from_value(v).unwrap())
            .collect();
        assert!(turn
            .iter()
            .any(|e| matches!(e, RealtimeEvent::TurnEnd { .. })));
        assert!(turn
            .iter()
            .any(|e| matches!(e, RealtimeEvent::TurnEagerEnd { .. })));
    }

    #[test]
    fn parses_control_and_failure_events() {
        let e = RealtimeEvent::parse(r#"{"type":"audio.received","audio_bytes":6400,"chunk_bytes":3200,"message_count":2,"session_id":"rt_x"}"#).unwrap();
        assert_eq!(
            e,
            RealtimeEvent::AudioReceived {
                audio_bytes: 6400,
                chunk_bytes: 3200,
                message_count: 2
            }
        );
        assert_eq!(
            RealtimeEvent::parse(r#"{"type":"pong"}"#).unwrap(),
            RealtimeEvent::Pong
        );
        let e = RealtimeEvent::parse(
            r#"{"type":"session.failed","session_id":"rt_y","status":"failed","error":{"code":"provider_error","message":"boom","retryable":true},"result":{"text":"partial"}}"#,
        )
        .unwrap();
        let RealtimeEvent::SessionFailed {
            session_id,
            error,
            result,
        } = e
        else {
            panic!()
        };
        assert_eq!(
            (session_id.as_str(), error.message.as_str(), error.retryable),
            ("rt_y", "boom", true)
        );
        assert_eq!(result.unwrap().text, "partial");
        let e =
            RealtimeEvent::parse(r#"{"type":"session.failed","session_id":"rt_z","result":null}"#)
                .unwrap();
        assert!(matches!(
            e,
            RealtimeEvent::SessionFailed { result: None, .. }
        ));
        let e = RealtimeEvent::parse(r#"{"type":"brand.new","x":1}"#).unwrap();
        assert!(
            matches!(e, RealtimeEvent::Other { kind, raw } if kind == "brand.new" && raw["x"] == 1)
        );
        let e = RealtimeEvent::parse(r#"{"type":"transcript.committed","text":"a","words":[{"startSeconds":1,"endSeconds":2,"text":"a","speaker":0}]}"#).unwrap();
        let RealtimeEvent::Committed(c) = e else {
            panic!()
        };
        assert_eq!(c.words[0].speaker.as_deref(), Some("speaker_0"));
        assert!(RealtimeEvent::parse("not json").is_err());
    }

    #[test]
    fn upgrade_http_errors_keep_status_and_body() {
        let response = tungstenite::http::Response::builder()
            .status(400)
            .body(Some(
                br#"{"error":"advanced Mistral options require Voxtral 3 realtime"}"#.to_vec(),
            ))
            .unwrap();
        let err = ws_error(tungstenite::Error::Http(Box::new(response)));
        assert!(
            matches!(err, Error::BadRequest { status: 400, ref body } if body.contains("Voxtral 3")),
            "{err:?}"
        );
        let response = tungstenite::http::Response::builder()
            .status(401)
            .body(None)
            .unwrap();
        assert!(matches!(
            ws_error(tungstenite::Error::Http(Box::new(response))),
            Error::Unauthorized
        ));
    }

    #[tokio::test]
    async fn discard_sends_discard_frame_and_returns_discarded_terminal() {
        use tokio::net::TcpListener;
        use tokio_tungstenite::tungstenite::protocol::Role;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = WebSocketStream::from_raw_socket(stream, Role::Server, None).await;
            let msg = ws.next().await.unwrap().unwrap();
            let text = match msg {
                Message::Text(t) => t.to_string(),
                other => panic!("expected text discard frame, got {other:?}"),
            };
            assert_eq!(text, r#"{"type":"discard"}"#);
            ws.send(Message::Text(
                r#"{"type":"session.discarded","session_id":"rt_disc_42"}"#.into(),
            ))
            .await
            .unwrap();
            let _ = ws.close(None).await;
        });

        let socket = TcpStream::connect(addr).await.unwrap();
        let ws =
            WebSocketStream::from_raw_socket(MaybeTlsStream::Plain(socket), Role::Client, None)
                .await;
        let (sink, stream) = ws.split();
        let (events_tx, mut events_rx) = mpsc::channel(16);
        let (terminal_tx, terminal_rx) = oneshot::channel();
        let reader = tokio::spawn(read_loop(stream, events_tx, terminal_tx));
        let sender = RealtimeSender {
            sink,
            reader,
            terminal: Some(terminal_rx),
            ended: None,
            bytes_sent: 0,
        };

        let terminal = sender.discard(Duration::from_secs(2)).await.unwrap();
        assert_eq!(
            terminal,
            RealtimeTerminal::Discarded {
                session_id: "rt_disc_42".into()
            }
        );
        assert_eq!(terminal.session_id(), "rt_disc_42");
        assert!(terminal.result().is_none());

        let event = events_rx.recv().await.unwrap();
        assert_eq!(
            event,
            RealtimeEvent::SessionDiscarded {
                session_id: "rt_disc_42".into()
            }
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn delete_realtime_session_calls_delete_endpoint() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let responses = [
                (
                    "DELETE /v1/realtime/sessions/rt_prev_1 HTTP/1.1",
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{\"deleted\":true}",
                ),
                (
                    "DELETE /v1/realtime/sessions/rt_prev_2 HTTP/1.1",
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 17\r\nConnection: close\r\n\r\n{\"deleted\":false}",
                ),
                (
                    "DELETE /v1/realtime/sessions/rt_prev_3 HTTP/1.1",
                    "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                ),
            ];
            for (expected_line, response) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(req.starts_with(expected_line), "unexpected request: {req}");
                assert!(
                    req.to_ascii_lowercase()
                        .contains("authorization: bearer pv_lab_test"),
                    "missing auth header: {req}"
                );
                stream.write_all(response.as_bytes()).await.unwrap();
                let _ = stream.shutdown().await;
            }
        });

        let client =
            VoiceClient::new(ClientConfig::new(format!("http://{addr}"), "pv_lab_test")).unwrap();

        assert!(client.delete_realtime_session("rt_prev_1").await.unwrap());
        assert!(!client.delete_realtime_session("rt_prev_2").await.unwrap());
        assert!(client.delete_realtime_session("rt_prev_3").await.unwrap());
        assert!(matches!(
            client.delete_realtime_session("  ").await,
            Err(Error::Config(_))
        ));

        server.await.unwrap();
    }
}
