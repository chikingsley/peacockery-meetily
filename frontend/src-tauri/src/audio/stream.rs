use anyhow::Result;
use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::{Device, Stream, SupportedStreamConfig};
use log::{error, info, warn};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::capture::AudioCapture;
use super::devices::{
    default_input_device, default_output_device, get_device_and_config, AudioDevice,
};
use super::recording_state::{DeviceType, RecordingState, StreamErrorEvent};

/// One audio input stream: Windows native WASAPI microphone (with Communications/Other stream
/// category), or a cpal stream (Linux mic / render endpoint fallback).
enum StreamHandle {
    Cpal(Stream),
    #[cfg(windows)]
    WasapiMic(app_loopback::WasapiMicCapture),
}

pub struct AudioStream {
    device: Arc<AudioDevice>,
    stream: StreamHandle,
    /// Shared handle to this stream's capture processor (for immutable generation lookup and
    /// eager pause/teardown resampler tail flushing).
    capture: AudioCapture,
    /// Per-stream isolation policy flag shared solely with this microphone stream's `AudioCapture`.
    /// Strictly immutable on Windows (where isolation toggles reopen the stream); updated in place
    /// on non-Windows only for the currently installed active stream.
    mic_isolated: Option<Arc<AtomicBool>>,
}

// SAFETY: cpal's WASAPI/ALSA streams and WasapiMicCapture are only paused and dropped through
// this wrapper; the stream is never shared between threads concurrently.
unsafe impl Send for AudioStream {}

impl AudioStream {
    /// Open and start a capture stream for `device`.
    pub async fn create(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        isolated: bool,
    ) -> Result<Self> {
        Self::create_with_error(device, state, device_type, isolated, None).await
    }

    /// Open and start a capture stream with an explicit per-stream `isolated` flag and an optional
    /// recovery channel for stream errors.
    pub async fn create_with_error(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        isolated: bool,
        error_tx: Option<tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>>,
    ) -> Result<Self> {
        // Allocate the immutable stream generation BEFORE starting any OS capture callback so
        // every sample chunk and every error callback shares the exact same generation identity.
        let generation = state.next_stream_generation(&device_type);
        info!(
            "Creating {:?} stream (gen={}) for device: {} (isolated={})",
            device_type, generation, device.name, isolated
        );

        let mic_isolated =
            (device_type == DeviceType::Microphone).then(|| Arc::new(AtomicBool::new(isolated)));

        #[cfg(windows)]
        if device_type == DeviceType::Microphone {
            let communications_mode = isolated;
            let device_for_open = device.clone();
            let state_for_open = state.clone();
            let error_tx_for_open = error_tx.clone();
            let mic_isolated_for_open = mic_isolated
                .as_ref()
                .map(Arc::clone)
                .unwrap_or_else(|| Arc::new(AtomicBool::new(isolated)));
            let (started, flush_handle) = tokio::task::spawn_blocking(move || {
                let (sample_tx, sample_rx) = std::sync::mpsc::sync_channel::<AudioCapture>(1);
                let mut capture_slot: Option<AudioCapture> = None;
                let error_device_name = device_for_open.name.clone();
                let error_state = state_for_open.clone();
                let error_sender = error_tx_for_open.clone();
                let active_epoch_flag = state_for_open.active_capture_epoch_flag();
                let mic = app_loopback::WasapiMicCapture::start(
                    Some(device_for_open.name.clone()),
                    communications_mode,
                    Some(active_epoch_flag),
                    move |samples| {
                        if capture_slot.is_none() {
                            capture_slot = sample_rx.recv().ok();
                        }
                        if let Some(capture) = capture_slot.as_mut() {
                            capture.process_mono_mic_packet(samples);
                        }
                    },
                    move |message| {
                        error!(
                            "WASAPI microphone '{}' (gen={}) ended: {}",
                            error_device_name, generation, message
                        );
                        if let Some(tx) = &error_sender {
                            let _ = tx.send(StreamErrorEvent::for_stream(generation, message));
                        } else {
                            error_state
                                .report_error(super::recording_state::AudioError::StreamFailed);
                        }
                    },
                )?;
                let mut capture = AudioCapture::new_with_isolation_and_generation(
                    device_for_open,
                    state_for_open,
                    mic.info.sample_rate,
                    1,
                    DeviceType::Microphone,
                    mic_isolated_for_open,
                    generation,
                );
                if let Some(tx) = error_tx_for_open {
                    capture.set_error_sender(tx);
                }
                let flush_handle = capture.clone();
                let _ = sample_tx.send(capture);
                Ok::<_, app_loopback::AppLoopbackError>((mic, flush_handle))
            })
            .await
            .map_err(|e| anyhow::anyhow!("WASAPI microphone open task failed: {}", e))?
            .map_err(|e| anyhow::anyhow!("Failed to open WASAPI microphone: {}", e))?;

            info!(
                "WASAPI microphone stream started for '{}' (gen={}, {} Hz, {} ch, communications_mode={})",
                started.info.device_name,
                generation,
                started.info.sample_rate,
                started.info.channels,
                started.info.communications_mode
            );
            return Ok(Self {
                device,
                stream: StreamHandle::WasapiMic(started),
                capture: flush_handle,
                mic_isolated,
            });
        }

        let (cpal_device, config) = get_device_and_config(&device).await?;
        info!(
            "Audio config - Sample rate: {}, Channels: {}, Format: {:?}",
            config.sample_rate().0,
            config.channels(),
            config.sample_format()
        );

        let capture_isolated = mic_isolated
            .as_ref()
            .map(Arc::clone)
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
        let mut capture = AudioCapture::new_with_isolation_and_generation(
            device.clone(),
            state,
            config.sample_rate().0,
            config.channels(),
            device_type,
            capture_isolated,
            generation,
        );
        if let Some(tx) = error_tx {
            capture.set_error_sender(tx);
        }
        let flush_handle = capture.clone();
        let stream = Self::build_stream(&cpal_device, &config, capture)?;
        stream.play()?;
        info!(
            "Stream started for device: {} (gen={})",
            device.name, generation
        );
        Ok(Self {
            device,
            stream: StreamHandle::Cpal(stream),
            capture: flush_handle,
            mic_isolated,
        })
    }

    pub fn generation(&self) -> u64 {
        self.capture.generation()
    }

    pub fn flush_capture(&self) {
        self.capture.flush();
    }

    /// Update this stream's live per-stream isolation policy (non-Windows live toggles only;
    /// Windows always reopens the WASAPI stream so each stream's flag stays immutable).
    #[cfg_attr(windows, allow(dead_code))]
    pub fn set_mic_isolated(&self, isolated: bool) {
        if let Some(flag) = &self.mic_isolated {
            flag.store(isolated, Ordering::Relaxed);
        }
    }

    /// Build stream based on sample format
    fn build_stream(
        device: &Device,
        config: &SupportedStreamConfig,
        mut capture: AudioCapture,
    ) -> Result<Stream> {
        let config_copy = config.clone();

        let stream = match config.sample_format() {
            cpal::SampleFormat::F32 => {
                let capture_clone = capture.clone();
                device.build_input_stream(
                    &config_copy.into(),
                    move |data: &[f32], info: &cpal::InputCallbackInfo| {
                        capture.process_device_packet(data, info);
                    },
                    move |err| {
                        capture_clone.handle_stream_error(err);
                    },
                    None,
                )?
            }
            cpal::SampleFormat::I16 => {
                let capture_clone = capture.clone();
                device.build_input_stream(
                    &config_copy.into(),
                    move |data: &[i16], info: &cpal::InputCallbackInfo| {
                        let f32_data: Vec<f32> = data
                            .iter()
                            .map(|&sample| sample as f32 / i16::MAX as f32)
                            .collect();
                        capture.process_device_packet(&f32_data, info);
                    },
                    move |err| {
                        capture_clone.handle_stream_error(err);
                    },
                    None,
                )?
            }
            cpal::SampleFormat::I32 => {
                let capture_clone = capture.clone();
                device.build_input_stream(
                    &config_copy.into(),
                    move |data: &[i32], info: &cpal::InputCallbackInfo| {
                        let f32_data: Vec<f32> = data
                            .iter()
                            .map(|&sample| sample as f32 / i32::MAX as f32)
                            .collect();
                        capture.process_device_packet(&f32_data, info);
                    },
                    move |err| {
                        capture_clone.handle_stream_error(err);
                    },
                    None,
                )?
            }
            cpal::SampleFormat::I8 => {
                let capture_clone = capture.clone();
                device.build_input_stream(
                    &config_copy.into(),
                    move |data: &[i8], info: &cpal::InputCallbackInfo| {
                        let f32_data: Vec<f32> = data
                            .iter()
                            .map(|&sample| sample as f32 / i8::MAX as f32)
                            .collect();
                        capture.process_device_packet(&f32_data, info);
                    },
                    move |err| {
                        capture_clone.handle_stream_error(err);
                    },
                    None,
                )?
            }
            _ => {
                return Err(anyhow::anyhow!(
                    "Unsupported sample format: {:?}",
                    config.sample_format()
                ));
            }
        };

        Ok(stream)
    }

    /// Stop the stream
    pub fn stop(self) -> Result<()> {
        info!("Stopping audio stream for device: {}", self.device.name);

        match self.stream {
            StreamHandle::Cpal(stream) => {
                // CRITICAL: Pause the stream first to stop callbacks immediately
                // This ensures closures stop executing before we drop the stream,
                // allowing Arc references captured in callbacks to be released
                if let Err(e) = stream.pause() {
                    warn!("Failed to pause stream before drop: {}", e);
                }
                info!("Stream paused, now dropping to release callbacks");
                drop(stream);
            }
            #[cfg(windows)]
            StreamHandle::WasapiMic(capture) => {
                capture.stop();
            }
        }

        // Flush any already-admitted pre-stop active-epoch resampler tail now that OS callbacks
        // are completely stopped, then drop the capture handle.
        self.capture.flush();
        drop(self.capture);

        // Explicitly drop self.device Arc reference
        drop(self.device);
        info!("Audio stream stopped and device reference dropped");
        Ok(())
    }
}

/// Name of the pseudo system device: system-wide process loopback excluding this app.
pub const ALL_SYSTEM_DEVICE: &str = "app:system";
pub const ALL_SYSTEM_LABEL: &str = "All computer audio (recommended)";
const ALL_SYSTEM_UNSUPPORTED: &str =
    "System-wide process audio capture needs Windows 10 build 20348 or newer";

/// Name of the pseudo system device: process-tree loopback of Google Chrome.
pub const CHROME_APP_DEVICE: &str = "app:chrome";
pub const CHROME_APP_LABEL: &str = "Google Chrome app audio (Google Voice)";
const CHROME_EXE: &str = "chrome.exe";
pub const CHROME_NOT_RUNNING: &str = "Google Chrome is not running - open Google Voice first";
const CHROME_UNSUPPORTED: &str = "Google Chrome app audio needs Windows 10 build 20348 or newer";

/// Where system audio comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemSource {
    /// System-wide process loopback excluding Meetily's own process tree.
    AllSystemAudio,
    /// A render endpoint opened as WASAPI loopback (Linux: a monitor source).
    Endpoint(Arc<AudioDevice>),
    /// Process-tree loopback of the Chrome browser (Google Voice PWA).
    ChromeApp,
}

impl SystemSource {
    /// `app:system` -> `AllSystemAudio`, `app:chrome` -> `ChromeApp`, else `Endpoint`.
    pub fn for_device(device: Arc<AudioDevice>) -> Self {
        if device.name == ALL_SYSTEM_DEVICE {
            SystemSource::AllSystemAudio
        } else if device.name == CHROME_APP_DEVICE {
            SystemSource::ChromeApp
        } else {
            SystemSource::Endpoint(device)
        }
    }

    /// Canonical device identifier exposed to the frontend (`app:system`, `app:chrome`, or the
    /// endpoint device name).
    pub fn device_name(&self) -> String {
        match self {
            SystemSource::AllSystemAudio => ALL_SYSTEM_DEVICE.to_string(),
            SystemSource::ChromeApp => CHROME_APP_DEVICE.to_string(),
            SystemSource::Endpoint(device) => device.name.clone(),
        }
    }

    /// Fails early when the source cannot be opened (Chrome not running / unsupported OS).
    pub fn check(&self) -> Result<()> {
        match self {
            SystemSource::AllSystemAudio => {
                if app_loopback::is_supported() {
                    Ok(())
                } else {
                    Err(anyhow::anyhow!(ALL_SYSTEM_UNSUPPORTED))
                }
            }
            SystemSource::Endpoint(_) => Ok(()),
            SystemSource::ChromeApp => chrome_root_pid().map(|_| ()),
        }
    }
}

fn chrome_root_pid() -> Result<u32> {
    if !app_loopback::is_supported() {
        return Err(anyhow::anyhow!(CHROME_UNSUPPORTED));
    }
    app_loopback::find_process_tree_root(CHROME_EXE)
        .ok_or_else(|| anyhow::anyhow!(CHROME_NOT_RUNNING))
}

/// A running system-audio capture.
pub enum SystemStream {
    AllSystem {
        capture: app_loopback::AppLoopbackCapture,
        flush_handle: AudioCapture,
    },
    Endpoint(AudioStream),
    ChromeApp {
        capture: app_loopback::AppLoopbackCapture,
        flush_handle: AudioCapture,
    },
}

impl SystemStream {
    pub async fn open(
        source: &SystemSource,
        state: Arc<RecordingState>,
        on_system_error: Option<tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>>,
    ) -> Result<Self> {
        match source {
            SystemSource::AllSystemAudio => {
                let pid = std::process::id();
                info!("Capturing all computer audio across all active playback outputs");
                let device = Arc::new(AudioDevice::new(
                    ALL_SYSTEM_DEVICE.to_string(),
                    super::devices::DeviceType::Output,
                ));
                let topology_flag = state.aec_dsp_reset_flag();
                let active_epoch_flag = state.active_capture_epoch_flag();
                let mut capture = AudioCapture::new(
                    device,
                    state,
                    app_loopback::SAMPLE_RATE,
                    1,
                    DeviceType::System,
                );
                if let Some(tx) = on_system_error {
                    capture.set_error_sender(tx);
                }
                let flush_handle = capture.clone();
                let on_error = capture.clone();
                let started = tokio::task::spawn_blocking(move || {
                    app_loopback::AppLoopbackCapture::start_system_excluding(
                        pid,
                        Some(topology_flag),
                        Some(active_epoch_flag),
                        move |samples| capture.process_audio_data(samples),
                        move |message| on_error.report_source_ended(&message),
                    )
                })
                .await
                .map_err(|e| anyhow::anyhow!("All-system audio task failed: {}", e))?;
                match started {
                    Ok(capture) => Ok(SystemStream::AllSystem {
                        capture,
                        flush_handle,
                    }),
                    Err(app_loopback::AppLoopbackError::Unsupported) => {
                        Err(anyhow::anyhow!(ALL_SYSTEM_UNSUPPORTED))
                    }
                    Err(e) => Err(anyhow::anyhow!(
                        "Could not capture all computer audio: {}",
                        e
                    )),
                }
            }
            SystemSource::Endpoint(device) => AudioStream::create_with_error(
                device.clone(),
                state,
                DeviceType::System,
                false,
                on_system_error,
            )
            .await
            .map(SystemStream::Endpoint),
            SystemSource::ChromeApp => {
                let pid = chrome_root_pid()?;
                info!("Capturing Google Chrome process tree (root pid {})", pid);
                let device = Arc::new(AudioDevice::new(
                    CHROME_APP_DEVICE.to_string(),
                    super::devices::DeviceType::Output,
                ));
                let active_epoch_flag = state.active_capture_epoch_flag();
                let mut capture = AudioCapture::new(
                    device,
                    state,
                    app_loopback::SAMPLE_RATE,
                    1,
                    DeviceType::System,
                );
                if let Some(tx) = on_system_error {
                    capture.set_error_sender(tx);
                }
                let flush_handle = capture.clone();
                let on_error = capture.clone();
                // Activation blocks up to 10 s: keep it off the async runtime.
                let started = tokio::task::spawn_blocking(move || {
                    app_loopback::AppLoopbackCapture::start(
                        pid,
                        Some(active_epoch_flag),
                        move |samples| capture.process_audio_data(samples),
                        move |message| on_error.report_source_ended(&message),
                    )
                })
                .await
                .map_err(|e| anyhow::anyhow!("Chrome capture task failed: {}", e))?;
                match started {
                    Ok(capture) => Ok(SystemStream::ChromeApp {
                        capture,
                        flush_handle,
                    }),
                    Err(app_loopback::AppLoopbackError::Unsupported) => {
                        Err(anyhow::anyhow!(CHROME_UNSUPPORTED))
                    }
                    Err(app_loopback::AppLoopbackError::ProcessNotFound(_)) => {
                        Err(anyhow::anyhow!(CHROME_NOT_RUNNING))
                    }
                    Err(e) => Err(anyhow::anyhow!(
                        "Could not capture Google Chrome audio: {}",
                        e
                    )),
                }
            }
        }
    }

    pub fn generation(&self) -> u64 {
        match self {
            SystemStream::AllSystem { flush_handle, .. }
            | SystemStream::ChromeApp { flush_handle, .. } => flush_handle.generation(),
            SystemStream::Endpoint(stream) => stream.generation(),
        }
    }

    pub fn flush_capture(&self) {
        match self {
            SystemStream::AllSystem { flush_handle, .. }
            | SystemStream::ChromeApp { flush_handle, .. } => flush_handle.flush(),
            SystemStream::Endpoint(stream) => stream.flush_capture(),
        }
    }

    pub fn stop(self) -> Result<()> {
        match self {
            SystemStream::AllSystem {
                capture,
                flush_handle,
            } => {
                capture.stop();
                flush_handle.flush();
                info!("All-system audio capture stopped");
                Ok(())
            }
            SystemStream::Endpoint(stream) => stream.stop(),
            SystemStream::ChromeApp {
                capture,
                flush_handle,
            } => {
                capture.stop();
                flush_handle.flush();
                info!("Chrome audio capture stopped");
                Ok(())
            }
        }
    }
}

/// The capture streams of one session.
pub struct AudioStreamManager {
    microphone_stream: Option<AudioStream>,
    system_stream: Option<SystemStream>,
    state: Arc<RecordingState>,
}

// SAFETY: AudioStream is Send (see above) and AppLoopbackCapture is Send.
unsafe impl Send for AudioStreamManager {}

impl AudioStreamManager {
    pub fn new(state: Arc<RecordingState>) -> Self {
        Self {
            microphone_stream: None,
            system_stream: None,
            state,
        }
    }

    async fn open_system_with_timeout(
        source: &SystemSource,
        state: Arc<RecordingState>,
        on_system_error: Option<tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>>,
    ) -> Result<SystemStream> {
        match tokio::time::timeout(
            Duration::from_secs(15),
            SystemStream::open(source, state, on_system_error),
        )
        .await
        {
            Ok(res) => res,
            Err(_) => Err(anyhow::anyhow!(
                "System audio capture did not start within 15 s"
            )),
        }
    }

    /// Start the mic (falling back to default or continuing system-only on failure) and the
    /// system source. A failing Chrome capture fails the start (chosen explicitly); a failing
    /// `AllSystemAudio` falls back to the default output endpoint before continuing mic-only.
    /// Returns `(actual_active_mic, actual_active_system_source)`.
    pub async fn start_streams<F>(
        &mut self,
        microphone_device: Option<Arc<AudioDevice>>,
        resolve_mic_isolated: F,
        system_source: Option<SystemSource>,
        on_mic_error: Option<tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>>,
        on_system_error: Option<tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>>,
    ) -> Result<(Option<Arc<AudioDevice>>, Option<SystemSource>)>
    where
        F: Fn(&str) -> bool,
    {
        let mut active_mic = None;
        let mut active_system = None;
        let requested_mic = microphone_device.or_else(|| default_input_device().ok().map(Arc::new));
        if let Some(mic_device) = requested_mic {
            let mic_isolated = resolve_mic_isolated(&mic_device.name);
            info!(
                "Creating microphone stream: {} (isolated={})",
                mic_device.name, mic_isolated
            );
            match AudioStream::create_with_error(
                mic_device.clone(),
                self.state.clone(),
                DeviceType::Microphone,
                mic_isolated,
                on_mic_error.clone(),
            )
            .await
            {
                Ok(stream) => {
                    self.microphone_stream = Some(stream);
                    active_mic = Some(mic_device);
                }
                Err(e) => {
                    warn!(
                        "Failed to open microphone '{}' ({}); trying default input",
                        mic_device.name, e
                    );
                    if let Ok(fallback) = default_input_device() {
                        if fallback.name != mic_device.name {
                            let fallback = Arc::new(fallback);
                            let fallback_isolated = resolve_mic_isolated(&fallback.name);
                            match AudioStream::create_with_error(
                                fallback.clone(),
                                self.state.clone(),
                                DeviceType::Microphone,
                                fallback_isolated,
                                on_mic_error,
                            )
                            .await
                            {
                                Ok(stream) => {
                                    self.microphone_stream = Some(stream);
                                    active_mic = Some(fallback);
                                }
                                Err(err) => {
                                    warn!("Default fallback microphone failed: {}", err);
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(source) = system_source {
            match Self::open_system_with_timeout(
                &source,
                self.state.clone(),
                on_system_error.clone(),
            )
            .await
            {
                Ok(stream) => {
                    self.system_stream = Some(stream);
                    active_system = Some(source);
                }
                Err(e) if matches!(source, SystemSource::ChromeApp) => return Err(e),
                Err(e) if matches!(source, SystemSource::AllSystemAudio) => {
                    warn!(
                        "All-system loopback failed ({}); trying default output endpoint",
                        e
                    );
                    if let Ok(device) = default_output_device() {
                        let fallback = SystemSource::Endpoint(Arc::new(device));
                        match Self::open_system_with_timeout(
                            &fallback,
                            self.state.clone(),
                            on_system_error,
                        )
                        .await
                        {
                            Ok(stream) => {
                                self.system_stream = Some(stream);
                                active_system = Some(fallback);
                            }
                            Err(err) => warn!("Fallback output endpoint failed: {}", err),
                        }
                    }
                }
                Err(e) => warn!("Failed to create system audio stream: {}", e),
            }
        }
        if self.microphone_stream.is_none() && self.system_stream.is_none() {
            return Err(anyhow::anyhow!("No audio streams could be created"));
        }
        Ok((active_mic, active_system))
    }

    pub fn has_microphone(&self) -> bool {
        self.microphone_stream.is_some()
    }

    pub fn has_system(&self) -> bool {
        self.system_stream.is_some()
    }

    pub fn active_mic_generation(&self) -> Option<u64> {
        self.microphone_stream.as_ref().map(AudioStream::generation)
    }

    pub fn active_system_generation(&self) -> Option<u64> {
        self.system_stream.as_ref().map(SystemStream::generation)
    }

    /// Eagerly flush any buffered pre-pause active-epoch resampler tails on both streams right
    /// after `RecordingState::pause_recording()` freezes admission, so zero cross-source drift
    /// accumulates across pause/resume even if no callbacks arrive during pause.
    pub fn flush_active_tails_for_pause(&self) {
        if let Some(mic) = &self.microphone_stream {
            mic.flush_capture();
        }
        if let Some(sys) = &self.system_stream {
            sys.flush_capture();
        }
    }

    /// Stop all audio streams
    pub fn stop_streams(&mut self) -> Result<()> {
        let mut errors = Vec::new();
        if let Some(mic_stream) = self.microphone_stream.take() {
            if let Err(e) = mic_stream.stop() {
                error!("Failed to stop microphone stream: {}", e);
                errors.push(e);
            }
        }
        if let Some(sys_stream) = self.system_stream.take() {
            if let Err(e) = sys_stream.stop() {
                error!("Failed to stop system stream: {}", e);
                errors.push(e);
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(anyhow::anyhow!("Failed to stop some streams: {:?}", errors))
        }
    }

    /// Take the microphone stream OUT of the manager, keeping system audio
    /// running. The caller stops/drops it OUTSIDE any lock — a cpal teardown
    /// of a dead BT device can stall and must not block a held mutex.
    pub fn take_mic_stream(&mut self) -> Option<AudioStream> {
        self.microphone_stream.take()
    }

    /// Set a new microphone stream (used after hot-swap creation).
    pub fn set_mic_stream(&mut self, stream: AudioStream) {
        self.microphone_stream = Some(stream);
    }

    /// Update only the currently installed active microphone stream's isolation policy
    /// (non-Windows live toggles; detached/superseded streams are never affected).
    #[cfg_attr(windows, allow(dead_code))]
    pub fn set_active_mic_isolated(&self, isolated: bool) {
        if let Some(stream) = &self.microphone_stream {
            stream.set_mic_isolated(isolated);
        }
    }

    /// Take the system stream out for recovery outside the manager lock.
    pub fn take_system_stream(&mut self) -> Option<SystemStream> {
        self.system_stream.take()
    }

    /// Install a replacement system stream after recovery.
    pub fn set_system_stream(&mut self, stream: SystemStream) {
        self.system_stream = Some(stream);
    }
}

impl Drop for AudioStreamManager {
    fn drop(&mut self) {
        if let Err(e) = self.stop_streams() {
            error!("Error stopping streams during drop: {}", e);
        }
    }
}
