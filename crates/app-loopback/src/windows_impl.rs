//! Windows loopback capture:
//! - Per-process tree (`Capture::start`) via `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`.
//! - All active playback outputs (`Capture::start_system_excluding`) via multi-endpoint
//!   WASAPI `AUDCLNT_STREAMFLAGS_LOOPBACK` mixed on a 20 ms clock with hot-plug recovery.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use wasapi::{
    AudioCaptureClient, AudioClient, AudioClientProperties, Device, DeviceEnumerator, Direction,
    SampleType, StreamCategory, StreamMode, WaveFormat,
};
use windows::core::PCWSTR;
use windows::Wdk::System::SystemServices::RtlGetVersion;
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, HANDLE, WAIT_EVENT, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::SystemInformation::OSVERSIONINFOW;
use windows::Win32::System::Threading::{
    CreateEventW, OpenProcess, SetEvent, WaitForMultipleObjects, WaitForSingleObject,
    PROCESS_SYNCHRONIZE,
};

use crate::{
    decode_to_mono_f32, decode_to_mono_f32_limited, downmix_stereo_f32le,
    drain_single_stream_guarded, load_capture_epoch, resample_linear,
    run_guarded_mixer_tick_with_need, signal_topology_change,
    transition_silence_samples_for_elapsed, AppLoopbackError, EpochClock, EpochQueueGuard,
    MicStreamInfo, PcmFormat, ProcessEntry, SAMPLE_RATE,
};

/// Stereo f32 frame size of the requested stream format.
const BLOCK_ALIGN: usize = 8;
/// Shared-mode buffer duration requested from the engine (100 ns units): 100 ms.
const BUFFER_DURATION_HNS: i64 = 1_000_000;
/// Wake-up interval when no packet arrives, so stop and process exit are always noticed.
const IDLE_WAIT_MS: u32 = 100;
/// Upper bound on activation + initialisation before `start` gives up.
const ACTIVATION_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) fn windows_build() -> Option<u32> {
    let mut info = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    // SAFETY: `info` is a valid, correctly sized OSVERSIONINFOW.
    let status = unsafe { RtlGetVersion(&mut info) };
    status.is_ok().then_some(info.dwBuildNumber)
}

pub(crate) fn process_snapshot() -> Option<Vec<ProcessEntry>> {
    // SAFETY: plain Toolhelp32 calls on a snapshot handle owned by `OwnedHandle`.
    unsafe {
        let snapshot = OwnedHandle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut processes = Vec::new();
        Process32FirstW(snapshot.0, &mut entry).ok()?;
        loop {
            let len = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            processes.push(ProcessEntry {
                pid: entry.th32ProcessID,
                parent_pid: entry.th32ParentProcessID,
                exe_name: String::from_utf16_lossy(&entry.szExeFile[..len]),
            });
            if Process32NextW(snapshot.0, &mut entry).is_err() {
                break;
            }
        }
        Some(processes)
    }
}

/// A kernel handle closed on drop.
struct OwnedHandle(HANDLE);

// SAFETY: the wrapped handles are kernel objects (event, process, snapshot); waiting on and
// signalling them is thread-safe.
unsafe impl Send for OwnedHandle {}
unsafe impl Sync for OwnedHandle {}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: the handle is owned and closed exactly once.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

pub(crate) struct Capture {
    stop_event: Arc<OwnedHandle>,
    thread: Option<JoinHandle<()>>,
}

impl Capture {
    pub(crate) fn start(
        pid: u32,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<Capture, AppLoopbackError> {
        Self::start_process(pid, epoch_clock, on_samples, on_error)
    }

    pub(crate) fn start_system_excluding(
        _pid: u32,
        on_topology_change: Option<Arc<AtomicBool>>,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<Capture, AppLoopbackError> {
        Self::start_all_endpoints(on_topology_change, epoch_clock, on_samples, on_error)
    }

    pub(crate) fn start_microphone(
        device_name: Option<String>,
        communications_mode: bool,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<(Capture, MicStreamInfo), AppLoopbackError> {
        // SAFETY: CreateEventW returns an owned handle or an error.
        let stop_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map(|handle| Arc::new(OwnedHandle(handle)))
            .map_err(|e| AppLoopbackError::Thread(format!("CreateEventW: {e}")))?;

        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<MicStreamInfo, AppLoopbackError>>(1);
        let thread_stop = Arc::clone(&stop_event);
        let thread = thread::Builder::new()
            .name("wasapi-mic".to_string())
            .spawn(move || {
                microphone_thread(
                    device_name,
                    communications_mode,
                    epoch_clock,
                    thread_stop,
                    ready_tx,
                    on_samples,
                    on_error,
                )
            })
            .map_err(|e| AppLoopbackError::Thread(e.to_string()))?;

        let capture = Capture {
            stop_event,
            thread: Some(thread),
        };
        match ready_rx.recv_timeout(ACTIVATION_TIMEOUT) {
            Ok(Ok(info)) => Ok((capture, info)),
            Ok(Err(e)) => Err(e),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut capture = capture;
                capture.signal_stop();
                drop(capture.thread.take());
                Err(AppLoopbackError::Activation(format!(
                    "microphone did not start within {} s",
                    ACTIVATION_TIMEOUT.as_secs()
                )))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(AppLoopbackError::Thread(
                "microphone capture thread exited during setup".into(),
            )),
        }
    }

    fn start_process(
        pid: u32,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<Capture, AppLoopbackError> {
        if !crate::is_supported() {
            return Err(AppLoopbackError::Unsupported);
        }
        // SAFETY: OpenProcess returns an owned handle or an error.
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }
            .map(OwnedHandle)
            .map_err(|_| AppLoopbackError::ProcessNotFound(pid))?;
        // SAFETY: CreateEventW returns an owned handle or an error.
        let stop_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map(|handle| Arc::new(OwnedHandle(handle)))
            .map_err(|e| AppLoopbackError::Thread(format!("CreateEventW: {e}")))?;

        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), AppLoopbackError>>(1);
        let thread_stop = Arc::clone(&stop_event);
        let thread = thread::Builder::new()
            .name(format!("app-loopback-{pid}"))
            .spawn(move || {
                capture_thread(
                    pid,
                    process,
                    epoch_clock,
                    thread_stop,
                    ready_tx,
                    on_samples,
                    on_error,
                )
            })
            .map_err(|e| AppLoopbackError::Thread(e.to_string()))?;

        Self::wait_ready(stop_event, thread, ready_rx)
    }

    fn start_all_endpoints(
        on_topology_change: Option<Arc<AtomicBool>>,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<Capture, AppLoopbackError> {
        // SAFETY: CreateEventW returns an owned handle or an error.
        let stop_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map(|handle| Arc::new(OwnedHandle(handle)))
            .map_err(|e| AppLoopbackError::Thread(format!("CreateEventW: {e}")))?;

        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), AppLoopbackError>>(1);
        let thread_stop = Arc::clone(&stop_event);
        let thread = thread::Builder::new()
            .name("sys-loopback-all".to_string())
            .spawn(move || {
                all_endpoints_thread(
                    thread_stop,
                    ready_tx,
                    on_topology_change,
                    epoch_clock,
                    on_samples,
                    on_error,
                )
            })
            .map_err(|e| AppLoopbackError::Thread(e.to_string()))?;

        Self::wait_ready(stop_event, thread, ready_rx)
    }

    fn wait_ready(
        stop_event: Arc<OwnedHandle>,
        thread: JoinHandle<()>,
        ready_rx: mpsc::Receiver<Result<(), AppLoopbackError>>,
    ) -> Result<Capture, AppLoopbackError> {
        let capture = Capture {
            stop_event,
            thread: Some(thread),
        };
        match ready_rx.recv_timeout(ACTIVATION_TIMEOUT) {
            Ok(Ok(())) => Ok(capture),
            Ok(Err(e)) => Err(e),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // The thread is stuck inside activation; signal stop and detach it so a hung
                // audio service cannot block the caller. It exits once activation returns.
                let mut capture = capture;
                capture.signal_stop();
                drop(capture.thread.take());
                Err(AppLoopbackError::Activation(format!(
                    "no result within {} s",
                    ACTIVATION_TIMEOUT.as_secs()
                )))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(AppLoopbackError::Thread(
                "capture thread exited during setup".into(),
            )),
        }
    }

    fn signal_stop(&self) {
        // SAFETY: the event handle is alive for as long as `self`.
        let _ = unsafe { SetEvent(self.stop_event.0) };
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.signal_stop();
        if let Some(thread) = self.thread.take() {
            // Dropping from inside a callback on the capture thread must not self-join.
            if thread.thread().id() != thread::current().id() {
                let _ = thread.join();
            }
        }
    }
}

/// Runs COM init, stream setup, the capture loop and teardown for per-process capture.
fn capture_thread(
    pid: u32,
    process: OwnedHandle,
    epoch_clock: Option<Arc<EpochClock>>,
    stop_event: Arc<OwnedHandle>,
    ready_tx: mpsc::SyncSender<Result<(), AppLoopbackError>>,
    mut on_samples: impl FnMut(&[f32]),
    mut on_error: impl FnMut(String),
) {
    if let Err(e) = wasapi::initialize_mta().ok() {
        let _ = ready_tx.send(Err(AppLoopbackError::Activation(format!(
            "CoInitializeEx(MTA): {e}"
        ))));
        return;
    }
    match open_stream(pid) {
        Err(e) => {
            let _ = ready_tx.send(Err(e));
        }
        Ok(stream) => {
            if ready_tx.send(Ok(())).is_ok() {
                if let Err(message) = run_loop(
                    pid,
                    &stream,
                    &process,
                    &stop_event,
                    epoch_clock.as_deref(),
                    &mut on_samples,
                ) {
                    on_error(message);
                }
            }
            let _ = stream.client.stop_stream();
            drop(stream);
        }
    }
    wasapi::deinitialize();
}

struct Stream {
    client: AudioClient,
    capture: AudioCaptureClient,
    event: wasapi::Handle,
    started_at: Instant,
}

fn open_stream(pid: u32) -> Result<Stream, AppLoopbackError> {
    let activation = |e: wasapi::WasapiError| AppLoopbackError::Activation(e.to_string());
    let mut client = AudioClient::new_application_loopback_client(pid, true).map_err(activation)?;
    let format = WaveFormat::new(32, 32, SampleType::Float, SAMPLE_RATE as usize, 2, None);
    let mode = StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: BUFFER_DURATION_HNS,
    };
    client
        .initialize_client(&format, Direction::Capture, mode, None)
        .map_err(activation)?;
    let event = client.set_get_eventhandle().map_err(activation)?;
    let capture = client.get_audiocaptureclient().map_err(activation)?;
    let started_at = Instant::now();
    client.start_stream().map_err(activation)?;
    Ok(Stream {
        client,
        capture,
        event,
        started_at,
    })
}

/// Event-driven capture until stop (Ok) or a runtime failure (Err with the message).
fn run_loop(
    pid: u32,
    stream: &Stream,
    process: &OwnedHandle,
    stop_event: &OwnedHandle,
    epoch_clock: Option<&EpochClock>,
    on_samples: &mut impl FnMut(&[f32]),
) -> Result<(), String> {
    const STOP: WAIT_EVENT = WAIT_OBJECT_0;
    const TARGET_EXIT: WAIT_EVENT = WAIT_EVENT(WAIT_OBJECT_0.0 + 1);
    const PACKET_READY: WAIT_EVENT = WAIT_EVENT(WAIT_OBJECT_0.0 + 2);

    let handles = [stop_event.0, process.0, stream.event.as_handle()];
    let mut bytes: Vec<u8> = Vec::new();
    let mut mono: Vec<f32> = Vec::new();
    let active_capture_epoch = epoch_clock.map(EpochClock::epoch_flag_ref);
    let mut epoch_guard = EpochQueueGuard::new_for_stream(active_capture_epoch);
    loop {
        // SAFETY: all handles in `handles` stay open for the duration of the wait.
        let woke = unsafe { WaitForMultipleObjects(&handles, false, IDLE_WAIT_MS) };
        match woke {
            STOP => return Ok(()),
            TARGET_EXIT => {
                drain(
                    stream,
                    &mut epoch_guard,
                    epoch_clock,
                    &mut bytes,
                    &mut mono,
                    on_samples,
                )?;
                return Err(format!("process {pid} exited"));
            }
            w if w == PACKET_READY || w == WAIT_TIMEOUT => drain(
                stream,
                &mut epoch_guard,
                epoch_clock,
                &mut bytes,
                &mut mono,
                on_samples,
            )?,
            other => {
                // SAFETY: reads the calling thread's last-error value.
                let error = unsafe { GetLastError() };
                return Err(format!(
                    "WaitForMultipleObjects returned {:#x}: {error:?}",
                    other.0
                ));
            }
        }
    }
}

/// Captures every active Windows playback endpoint simultaneously via WASAPI endpoint
/// loopback and mixes them into one 48 kHz mono stream with hot-plug recovery.
fn all_endpoints_thread(
    stop_event: Arc<OwnedHandle>,
    ready_tx: mpsc::SyncSender<Result<(), AppLoopbackError>>,
    on_topology_change: Option<Arc<AtomicBool>>,
    epoch_clock: Option<Arc<EpochClock>>,
    mut on_samples: impl FnMut(&[f32]),
    mut on_error: impl FnMut(String),
) {
    if let Err(e) = wasapi::initialize_mta().ok() {
        let _ = ready_tx.send(Err(AppLoopbackError::Activation(format!(
            "CoInitializeEx(MTA): {e}"
        ))));
        return;
    }
    let enumerator = match DeviceEnumerator::new() {
        Ok(en) => en,
        Err(e) => {
            let _ = ready_tx.send(Err(AppLoopbackError::Activation(format!(
                "DeviceEnumerator::new: {e}"
            ))));
            wasapi::deinitialize();
            return;
        }
    };

    let stream_started_at = Instant::now();
    let mut active: HashMap<String, EndpointStream> = HashMap::new();
    let _ = sync_endpoints(&enumerator, &mut active);
    log::info!(
        "[AllSystem] Multi-endpoint WASAPI loopback started ({} playback endpoint(s))",
        active.len()
    );

    if ready_tx.send(Ok(())).is_ok() {
        if let Err(message) = run_all_endpoints_loop(
            &enumerator,
            &mut active,
            stream_started_at,
            &stop_event,
            on_topology_change.as_ref(),
            epoch_clock.as_deref(),
            &mut on_samples,
        ) {
            on_error(message);
        }
    }

    for (_, ep) in active.drain() {
        let _ = ep.client.stop_stream();
    }
    wasapi::deinitialize();
}

struct EndpointStream {
    name: String,
    client: AudioClient,
    capture: AudioCaptureClient,
    sample_rate: u32,
    channels: usize,
    format: PcmFormat,
    block_align: usize,
    queue: VecDeque<f32>,
}

fn pcm_format_of(wave: &WaveFormat) -> Result<PcmFormat, String> {
    let sub = wave.get_subformat().map_err(|e| e.to_string())?;
    let bits = wave.get_bitspersample();
    match (sub, bits) {
        (SampleType::Float, 32) => Ok(PcmFormat::F32),
        (SampleType::Int, 16) => Ok(PcmFormat::I16),
        (SampleType::Int, 24) => Ok(PcmFormat::I24),
        (SampleType::Int, 32) => Ok(PcmFormat::I32),
        _ => Err(format!("Unsupported WASAPI format: {sub:?} {bits}-bit")),
    }
}

fn open_endpoint_loopback(device: &Device) -> Result<EndpointStream, String> {
    let name = device
        .get_friendlyname()
        .unwrap_or_else(|_| "Playback device".into());
    let desired = WaveFormat::new(32, 32, SampleType::Float, SAMPLE_RATE as usize, 2, None);
    let mut client = device.get_iaudioclient().map_err(|e| e.to_string())?;
    let (sample_rate, channels, format, block_align) = match client.initialize_client(
        &desired,
        Direction::Capture,
        StreamMode::PollingShared {
            autoconvert: true,
            buffer_duration_hns: BUFFER_DURATION_HNS,
        },
        None,
    ) {
        Ok(()) => (SAMPLE_RATE, 2usize, PcmFormat::F32, 8usize),
        Err(_) => {
            client = device.get_iaudioclient().map_err(|e| e.to_string())?;
            let mix = client.get_mixformat().map_err(|e| e.to_string())?;
            let format = pcm_format_of(&mix)?;
            let sample_rate = mix.get_samplespersec();
            let channels = usize::from(mix.get_nchannels());
            let block_align = mix.get_blockalign() as usize;
            client
                .initialize_client(
                    &mix,
                    Direction::Capture,
                    StreamMode::PollingShared {
                        autoconvert: false,
                        buffer_duration_hns: BUFFER_DURATION_HNS,
                    },
                    None,
                )
                .map_err(|e| e.to_string())?;
            (sample_rate, channels, format, block_align)
        }
    };
    let capture = client.get_audiocaptureclient().map_err(|e| e.to_string())?;
    client.start_stream().map_err(|e| e.to_string())?;
    log::info!(
        "[AllSystem] Tapping render endpoint: '{}' ({} Hz, {} ch, {:?})",
        name,
        sample_rate,
        channels,
        format
    );
    Ok(EndpointStream {
        name,
        client,
        capture,
        sample_rate,
        channels,
        format,
        block_align,
        queue: VecDeque::new(),
    })
}

/// Synchronizes active render loopback endpoints with current Windows render devices.
/// Returns `true` if any render endpoint was added or removed.
fn sync_endpoints(
    enumerator: &DeviceEnumerator,
    active: &mut HashMap<String, EndpointStream>,
) -> bool {
    let Ok(collection) = enumerator.get_device_collection(Direction::Render) else {
        return false;
    };
    let Ok(count) = collection.get_nbr_devices() else {
        return false;
    };
    let mut changed = false;
    let mut present_ids = HashSet::with_capacity(count as usize);
    for idx in 0..count {
        let Ok(device) = collection.get_device_at_index(idx) else {
            continue;
        };
        let Ok(id) = device.get_id() else {
            continue;
        };
        present_ids.insert(id.clone());
        if active.contains_key(&id) {
            continue;
        }
        let name = device
            .get_friendlyname()
            .unwrap_or_else(|_| "Playback device".into());
        match open_endpoint_loopback(&device) {
            Ok(ep) => {
                active.insert(id, ep);
                changed = true;
            }
            Err(err) => {
                log::warn!("[AllSystem] Skipping render endpoint '{}': {}", name, err);
            }
        }
    }
    let gone: Vec<String> = active
        .keys()
        .filter(|id| !present_ids.contains(*id))
        .cloned()
        .collect();
    for id in gone {
        if let Some(ep) = active.remove(&id) {
            log::info!("[AllSystem] Render endpoint removed: '{}'", ep.name);
            let _ = ep.client.stop_stream();
            changed = true;
        }
    }
    changed
}

fn drain_endpoint(
    ep: &mut EndpointStream,
    bytes: &mut Vec<u8>,
    mono: &mut Vec<f32>,
    resampled: &mut Vec<f32>,
    admit_samples: bool,
) -> Result<(), String> {
    if ep.block_align == 0 {
        return Ok(());
    }
    loop {
        let frames = ep
            .capture
            .get_next_packet_size()
            .map_err(|e| format!("GetNextPacketSize: {e}"))?
            .unwrap_or(0) as usize;
        if frames == 0 {
            return Ok(());
        }
        let needed = frames * ep.block_align;
        if bytes.len() < needed {
            bytes.resize(needed, 0);
        }
        let (read, info) = ep
            .capture
            .read_from_device(&mut bytes[..needed])
            .map_err(|e| format!("read_from_device: {e}"))?;
        if read == 0 {
            return Ok(());
        }
        if !admit_samples || info.flags.silent {
            continue;
        }
        let byte_len = read as usize * ep.block_align;
        decode_to_mono_f32(&bytes[..byte_len], ep.channels, ep.format, mono);
        resample_linear(mono, ep.sample_rate, SAMPLE_RATE, resampled);
        ep.queue.extend(resampled.iter().copied());
    }
}

fn run_all_endpoints_loop(
    enumerator: &DeviceEnumerator,
    active: &mut HashMap<String, EndpointStream>,
    stream_started_at: Instant,
    stop_event: &OwnedHandle,
    on_topology_change: Option<&Arc<AtomicBool>>,
    epoch_clock: Option<&EpochClock>,
    on_samples: &mut impl FnMut(&[f32]),
) -> Result<(), String> {
    const TICK_MS: u32 = 20;
    const SCAN_INTERVAL: Duration = Duration::from_secs(2);
    const RECONNECT_DELAY: Duration = Duration::from_millis(300);

    let mut epoch_timeline_id: u32 = 0;
    let mut epoch_start = stream_started_at;
    let mut emitted: u64 = 0;
    let mut next_scan = stream_started_at + SCAN_INTERVAL;
    let mut bytes = Vec::new();
    let mut mono = Vec::new();
    let mut resampled = Vec::new();
    let mut mixed = Vec::new();
    let active_capture_epoch = epoch_clock.map(EpochClock::epoch_flag_ref);
    let mut epoch_guard = EpochQueueGuard::new_for_stream(active_capture_epoch);

    loop {
        // SAFETY: `stop_event` stays valid for the lifetime of this thread.
        let woke = unsafe { WaitForSingleObject(stop_event.0, TICK_MS) };
        match woke {
            WAIT_OBJECT_0 => return Ok(()),
            WAIT_TIMEOUT => {}
            other => {
                // SAFETY: reads the calling thread's last-error value.
                let error = unsafe { GetLastError() };
                return Err(format!(
                    "WaitForSingleObject returned {:#x}: {error:?}",
                    other.0
                ));
            }
        }

        let now = Instant::now();
        if now >= next_scan {
            if sync_endpoints(enumerator, active) {
                signal_topology_change(on_topology_change);
            }
            next_scan = now + SCAN_INTERVAL;
        }

        let mut failed_ids = Vec::new();
        let mut emitted_now = 0u64;
        let _ = run_guarded_mixer_tick_with_need(
            active,
            &mut epoch_guard,
            active_capture_epoch,
            |epoch_before| {
                if epoch_before == 0 {
                    epoch_timeline_id = 0;
                    emitted = 0;
                    return 0;
                }
                if epoch_before != epoch_timeline_id {
                    epoch_timeline_id = epoch_before;
                    emitted = 0;
                    let shared_origin = match epoch_clock {
                        Some(clock) => clock.origin_for_epoch(epoch_before).unwrap_or(now),
                        None => stream_started_at,
                    };
                    epoch_start = shared_origin.max(stream_started_at);
                }
                let elapsed = now.saturating_duration_since(epoch_start);
                let target = (elapsed.as_secs_f64() * f64::from(SAMPLE_RATE)).round() as u64;
                target.saturating_sub(emitted).min(4_800) as usize
            },
            &mut mixed,
            |endpoints, f| {
                let mut queues: Vec<&mut VecDeque<f32>> =
                    endpoints.values_mut().map(|ep| &mut ep.queue).collect();
                f(&mut queues);
            },
            |endpoints, admit_samples| -> Result<(), ()> {
                for (id, ep) in endpoints.iter_mut() {
                    if let Err(err) =
                        drain_endpoint(ep, &mut bytes, &mut mono, &mut resampled, admit_samples)
                    {
                        log::warn!(
                            "[AllSystem] Render endpoint '{}' disconnected or reconfigured ({}); scheduling reconnect",
                            ep.name,
                            err
                        );
                        failed_ids.push(id.clone());
                    }
                }
                if !failed_ids.is_empty() {
                    for id in failed_ids.drain(..) {
                        if let Some(ep) = endpoints.remove(&id) {
                            let _ = ep.client.stop_stream();
                        }
                    }
                    signal_topology_change(on_topology_change);
                    next_scan = next_scan.min(now + RECONNECT_DELAY);
                }
                Ok(())
            },
            |samples| {
                on_samples(samples);
                emitted_now = samples.len() as u64;
            },
        );
        emitted += emitted_now;
    }
}

/// Reads every pending packet and hands each one to `on_samples` as mono when admitted by
/// `epoch_guard` (draining and discarding pre-resume/paused hardware FIFO packets otherwise).
fn drain(
    stream: &Stream,
    epoch_guard: &mut EpochQueueGuard,
    epoch_clock: Option<&EpochClock>,
    bytes: &mut Vec<u8>,
    mono: &mut Vec<f32>,
    on_samples: &mut impl FnMut(&[f32]),
) -> Result<(), String> {
    let active_capture_epoch = epoch_clock.map(EpochClock::epoch_flag_ref);
    drain_single_stream_guarded(
        epoch_guard,
        active_capture_epoch,
        |epoch| {
            let Some(origin) = epoch_clock.and_then(|c| c.origin_for_epoch(epoch)) else {
                return 0;
            };
            let effective = origin.max(stream.started_at);
            transition_silence_samples_for_elapsed(
                Instant::now().saturating_duration_since(effective),
                SAMPLE_RATE,
            )
        },
        |samples| on_samples(samples),
        |admit_epoch, emit| {
            let frames = stream
                .capture
                .get_next_packet_size()
                .map_err(|e| format!("GetNextPacketSize: {e}"))?
                .unwrap_or(0) as usize;
            if frames == 0 {
                return Ok(false);
            }
            if bytes.len() < frames * BLOCK_ALIGN {
                bytes.resize(frames * BLOCK_ALIGN, 0);
            }
            let (read, _) = stream
                .capture
                .read_from_device(bytes)
                .map_err(|e| format!("capture read: {e}"))?;
            if read == 0 {
                return Ok(false);
            }
            let Some(expected_epoch) = admit_epoch else {
                return Ok(true);
            };
            if load_capture_epoch(active_capture_epoch) != expected_epoch {
                return Ok(true);
            }
            mono.clear();
            downmix_stereo_f32le(&bytes[..read as usize * BLOCK_ALIGN], mono);
            emit(mono);
            Ok(true)
        },
    )
}

struct MicStream {
    client: AudioClient,
    capture: AudioCaptureClient,
    event: wasapi::Handle,
    info: MicStreamInfo,
    format: PcmFormat,
    block_align: usize,
    started_at: Instant,
}

fn find_capture_device(
    enumerator: &DeviceEnumerator,
    requested_name: Option<&str>,
) -> Result<(Device, String), AppLoopbackError> {
    let activation = |e: wasapi::WasapiError| AppLoopbackError::Activation(e.to_string());
    if let Some(raw) = requested_name {
        let base = raw.trim().trim_end_matches(" (input)").trim();
        let collection = enumerator
            .get_device_collection(Direction::Capture)
            .map_err(activation)?;
        let count = collection.get_nbr_devices().map_err(activation)?;
        for idx in 0..count {
            let Ok(device) = collection.get_device_at_index(idx) else {
                continue;
            };
            let Ok(name) = device.get_friendlyname() else {
                continue;
            };
            if name == base {
                return Ok((device, name));
            }
        }
        return Err(AppLoopbackError::Activation(format!(
            "Microphone '{}' not found",
            base
        )));
    }
    let device = enumerator
        .get_default_device(Direction::Capture)
        .map_err(activation)?;
    let name = device
        .get_friendlyname()
        .unwrap_or_else(|_| "Default Microphone".into());
    Ok((device, name))
}

fn open_microphone_stream(
    device_name: Option<&str>,
    communications_mode: bool,
) -> Result<MicStream, AppLoopbackError> {
    let activation = |e: wasapi::WasapiError| AppLoopbackError::Activation(e.to_string());
    let enumerator = DeviceEnumerator::new().map_err(activation)?;
    let (device, friendly_name) = find_capture_device(&enumerator, device_name)?;
    let mut client = device.get_iaudioclient().map_err(activation)?;

    let category = if communications_mode {
        StreamCategory::Communications
    } else {
        StreamCategory::Other
    };
    let props = AudioClientProperties::new().set_category(category);
    let effective_comms = match client.set_properties(props) {
        Ok(()) => {
            log::info!(
                "[WasapiMic] Set stream category {:?} on '{}'",
                category,
                friendly_name
            );
            communications_mode
        }
        Err(e) => {
            log::warn!(
                "[WasapiMic] SetClientProperties({:?}) failed on '{}' ({}); continuing with default stream category",
                category,
                friendly_name,
                e
            );
            false
        }
    };

    let mix = client.get_mixformat().map_err(activation)?;
    let format = pcm_format_of(&mix).map_err(AppLoopbackError::Activation)?;
    let sample_rate = mix.get_samplespersec();
    let channels = mix.get_nchannels();
    let block_align = mix.get_blockalign() as usize;

    let mode = StreamMode::EventsShared {
        autoconvert: false,
        buffer_duration_hns: BUFFER_DURATION_HNS,
    };
    client
        .initialize_client(&mix, Direction::Capture, mode, None)
        .map_err(activation)?;
    let event = client.set_get_eventhandle().map_err(activation)?;
    let capture = client.get_audiocaptureclient().map_err(activation)?;
    let started_at = Instant::now();
    client.start_stream().map_err(activation)?;

    Ok(MicStream {
        client,
        capture,
        event,
        info: MicStreamInfo {
            device_name: friendly_name,
            sample_rate,
            channels,
            communications_mode: effective_comms,
        },
        format,
        block_align,
        started_at,
    })
}

fn microphone_thread(
    device_name: Option<String>,
    communications_mode: bool,
    epoch_clock: Option<Arc<EpochClock>>,
    stop_event: Arc<OwnedHandle>,
    ready_tx: mpsc::SyncSender<Result<MicStreamInfo, AppLoopbackError>>,
    mut on_samples: impl FnMut(&[f32]),
    mut on_error: impl FnMut(String),
) {
    if let Err(e) = wasapi::initialize_mta().ok() {
        let _ = ready_tx.send(Err(AppLoopbackError::Activation(format!(
            "CoInitializeEx(MTA): {e}"
        ))));
        return;
    }
    match open_microphone_stream(device_name.as_deref(), communications_mode) {
        Err(e) => {
            let _ = ready_tx.send(Err(e));
        }
        Ok(stream) => {
            let info = stream.info.clone();
            if ready_tx.send(Ok(info)).is_ok() {
                if let Err(message) = run_microphone_loop(
                    &stream,
                    &stop_event,
                    epoch_clock.as_deref(),
                    &mut on_samples,
                ) {
                    on_error(message);
                }
            }
            let _ = stream.client.stop_stream();
            drop(stream);
        }
    }
    wasapi::deinitialize();
}

fn run_microphone_loop(
    stream: &MicStream,
    stop_event: &OwnedHandle,
    epoch_clock: Option<&EpochClock>,
    on_samples: &mut impl FnMut(&[f32]),
) -> Result<(), String> {
    const STOP: WAIT_EVENT = WAIT_OBJECT_0;
    const PACKET_READY: WAIT_EVENT = WAIT_EVENT(WAIT_OBJECT_0.0 + 1);

    let handles = [stop_event.0, stream.event.as_handle()];
    let mut bytes: Vec<u8> = Vec::new();
    let mut mono: Vec<f32> = Vec::new();
    let active_capture_epoch = epoch_clock.map(EpochClock::epoch_flag_ref);
    let mut epoch_guard = EpochQueueGuard::new_for_stream(active_capture_epoch);
    loop {
        // SAFETY: both handles stay open for the duration of the wait.
        let woke = unsafe { WaitForMultipleObjects(&handles, false, IDLE_WAIT_MS) };
        match woke {
            STOP => return Ok(()),
            w if w == PACKET_READY || w == WAIT_TIMEOUT => drain_mic(
                stream,
                &mut epoch_guard,
                epoch_clock,
                &mut bytes,
                &mut mono,
                on_samples,
            )?,
            other => {
                // SAFETY: reads the calling thread's last-error value.
                let error = unsafe { GetLastError() };
                return Err(format!(
                    "WaitForMultipleObjects returned {:#x}: {error:?}",
                    other.0
                ));
            }
        }
    }
}

fn drain_mic(
    stream: &MicStream,
    epoch_guard: &mut EpochQueueGuard,
    epoch_clock: Option<&EpochClock>,
    bytes: &mut Vec<u8>,
    mono: &mut Vec<f32>,
    on_samples: &mut impl FnMut(&[f32]),
) -> Result<(), String> {
    if stream.block_align == 0 {
        return Ok(());
    }
    let active_capture_epoch = epoch_clock.map(EpochClock::epoch_flag_ref);
    drain_single_stream_guarded(
        epoch_guard,
        active_capture_epoch,
        |epoch| {
            let Some(origin) = epoch_clock.and_then(|c| c.origin_for_epoch(epoch)) else {
                return 0;
            };
            let effective = origin.max(stream.started_at);
            transition_silence_samples_for_elapsed(
                Instant::now().saturating_duration_since(effective),
                stream.info.sample_rate,
            )
        },
        |samples| on_samples(samples),
        |admit_epoch, emit| {
            let frames = stream
                .capture
                .get_next_packet_size()
                .map_err(|e| format!("GetNextPacketSize: {e}"))?
                .unwrap_or(0) as usize;
            if frames == 0 {
                return Ok(false);
            }
            let needed = frames * stream.block_align;
            if bytes.len() < needed {
                bytes.resize(needed, 0);
            }
            let (read, info) = stream
                .capture
                .read_from_device(&mut bytes[..needed])
                .map_err(|e| format!("microphone read: {e}"))?;
            if read == 0 {
                return Ok(false);
            }
            let Some(expected_epoch) = admit_epoch else {
                return Ok(true);
            };
            if load_capture_epoch(active_capture_epoch) != expected_epoch {
                return Ok(true);
            }
            if info.flags.silent {
                // Keep the mic master clock advancing with explicit digital silence.
                mono.clear();
                mono.resize(read as usize, 0.0);
            } else {
                let byte_len = read as usize * stream.block_align;
                // Limit multi-channel arrays to first 2 channels to avoid anti-phase reference cancel.
                decode_to_mono_f32_limited(
                    &bytes[..byte_len],
                    usize::from(stream.info.channels),
                    Some(2),
                    stream.format,
                    mono,
                );
            }
            emit(mono);
            Ok(true)
        },
    )
}
