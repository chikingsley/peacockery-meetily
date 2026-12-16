//! Watches the recording microphone and reports disconnects, Windows default changes, or
//! returning microphones so recovery can attach automatically without interrupting the meeting.
use log::{debug, error, info, warn};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::devices::{default_input_device, list_input_devices, AudioDevice};

/// How often the input device list is polled during active recording.
const POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Microphone lifecycle event emitted by [`AudioDeviceMonitor`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MicEvent {
    /// Current mic disappeared from the input device list.
    Disconnected {
        device_name: String,
        monitored_generation: Option<u64>,
    },
    /// Windows default input device changed while following the default mic.
    DefaultChanged {
        from: String,
        to: String,
        monitored_generation: Option<u64>,
    },
    /// Recording had no mic and an input device is now available.
    Available { device_name: String },
}

/// Monitor state for the microphone.
#[derive(Debug, Clone)]
struct MonitoredMic {
    name: String,
    generation: Option<u64>,
    consecutive_missing: u32,
    is_bluetooth: bool,
}

impl MonitoredMic {
    fn new(name: String, generation: Option<u64>) -> Self {
        // Heuristic: Bluetooth and wireless headsets drop out briefly, so they get more grace.
        let is_bluetooth = super::mic_processing::is_headset_mic(&name);
        Self {
            name,
            generation,
            consecutive_missing: 0,
            is_bluetooth,
        }
    }

    /// Missing polls before a disconnect is reported (4 s for Bluetooth, 2 s for wired).
    fn disconnect_threshold(&self) -> u32 {
        if self.is_bluetooth {
            2
        } else {
            1
        }
    }

    /// Record one poll; true when a disconnect should be reported.
    fn observe(&mut self, present: bool) -> bool {
        if present {
            if self.consecutive_missing > 0 {
                info!(
                    "Microphone '{}' is back after {} missing checks",
                    self.name, self.consecutive_missing
                );
                self.consecutive_missing = 0;
            }
            return false;
        }
        self.consecutive_missing += 1;
        debug!(
            "Microphone '{}' missing for {} checks (threshold: {})",
            self.name,
            self.consecutive_missing,
            self.disconnect_threshold()
        );
        self.consecutive_missing % self.disconnect_threshold() == 0
    }
}

/// Concrete update pushed into the monitor loop:
/// `(new_mic_name, monitored_generation, follow_default)`.
type MicUpdate = (Option<String>, Option<u64>, bool);

#[derive(Default)]
struct MailboxState {
    seq: u64,
    pending: Option<MicUpdate>,
}

impl MailboxState {
    fn push(&mut self, update: MicUpdate) {
        self.seq = self.seq.wrapping_add(1);
        self.pending = Some(update);
    }

    fn take_and_seq(&mut self) -> (Option<MicUpdate>, u64) {
        (self.pending.take(), self.seq)
    }
}

type MicUpdateMailbox = Arc<std::sync::Mutex<MailboxState>>;

fn apply_mailbox_update(
    (next_mic, next_gen, next_follow): MicUpdate,
    mic: &mut Option<MonitoredMic>,
    follow_default: &mut bool,
    last_target: &mut Option<String>,
) {
    *follow_default = next_follow;
    *mic = next_mic.map(|name| MonitoredMic::new(name, next_gen));
    *last_target = None;
    info!(
        "[DEVICE_MONITOR] Updated tracked mic: {:?} (gen={:?}, follow_default={})",
        mic.as_ref().map(|m| &m.name),
        mic.as_ref().and_then(|m| m.generation),
        *follow_default
    );
}

/// Polls input devices and tracks disconnects, Windows default switches, and returning mics.
pub struct AudioDeviceMonitor {
    monitor_handle: Option<JoinHandle<()>>,
    event_sender: mpsc::UnboundedSender<MicEvent>,
    mic_update_mailbox: MicUpdateMailbox,
}

impl AudioDeviceMonitor {
    pub fn new() -> (Self, mpsc::UnboundedReceiver<MicEvent>) {
        let (event_sender, event_receiver) = mpsc::unbounded_channel();
        (
            Self {
                monitor_handle: None,
                event_sender,
                mic_update_mailbox: Arc::default(),
            },
            event_receiver,
        )
    }

    /// Notify the monitor after a live mic swap, recovery, or loss of all mics.
    ///
    /// Takes the manager's concrete resolved `follow_default` boolean so consecutive mailbox
    /// updates before a poll can never clobber a pending `follow_default` transition.
    pub fn notify_mic_swapped(
        &self,
        new_mic_name: Option<String>,
        monitored_generation: Option<u64>,
        follow_default: bool,
    ) {
        let mut mailbox = self
            .mic_update_mailbox
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        mailbox.push((new_mic_name, monitored_generation, follow_default));
    }

    pub fn start_monitoring(
        &mut self,
        microphone: Option<Arc<AudioDevice>>,
        monitored_generation: Option<u64>,
        follow_default: bool,
    ) {
        if self.monitor_handle.is_some() {
            warn!("Device monitor already running");
            return;
        }
        let mic = microphone.map(|m| MonitoredMic::new(m.name.clone(), monitored_generation));
        match &mic {
            Some(m) => info!(
                "Monitoring microphone: '{}' (gen={:?}, Bluetooth: {}, follow_default: {})",
                m.name, m.generation, m.is_bluetooth, follow_default
            ),
            None => info!(
                "Monitoring for an available microphone (follow_default: {})",
                follow_default
            ),
        }
        let event_sender = self.event_sender.clone();
        let mailbox = self.mic_update_mailbox.clone();
        self.monitor_handle = Some(tokio::spawn(async move {
            Self::monitor_loop(
                mic,
                follow_default,
                event_sender,
                mailbox,
                POLL_INTERVAL,
                list_input_devices,
                default_input_device,
            )
            .await;
        }));
    }

    pub async fn stop_monitoring(&mut self) {
        if let Some(handle) = self.monitor_handle.take() {
            handle.abort();
            let _ = handle.await;
            info!("Device monitor stopped");
        }
    }

    async fn monitor_loop<F: Future<Output = anyhow::Result<Vec<AudioDevice>>>>(
        mut mic: Option<MonitoredMic>,
        mut follow_default: bool,
        event_sender: mpsc::UnboundedSender<MicEvent>,
        mailbox: MicUpdateMailbox,
        interval: Duration,
        list_devices: impl Fn() -> F,
        default_device: impl Fn() -> anyhow::Result<AudioDevice>,
    ) {
        // Prevents repeated event emission while a swap or reconnection is already underway
        // or if the target device failed to open.
        let mut last_target: Option<String> = None;

        loop {
            tokio::time::sleep(interval).await;

            // Consume any pending mic update BEFORE starting device enumeration and snapshot the
            // mailbox sequence number so a discovery list captured prior to a concurrent mic swap
            // can never be evaluated against the newer mic or generation.
            let seq_before = {
                let mut guard = mailbox
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let (pending, seq) = guard.take_and_seq();
                if let Some(update) = pending {
                    apply_mailbox_update(update, &mut mic, &mut follow_default, &mut last_target);
                }
                seq
            };

            let current_devices = match list_devices().await {
                Ok(devices) => devices,
                Err(e) => {
                    error!("Failed to list audio devices: {}", e);
                    continue;
                }
            };

            // If the microphone changed while discovery was in flight, consume the newer update
            // immediately and discard the stale `current_devices` snapshot completely.
            let discovery_stale = {
                let mut guard = mailbox
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.seq != seq_before {
                    if let Some(update) = guard.pending.take() {
                        apply_mailbox_update(
                            update,
                            &mut mic,
                            &mut follow_default,
                            &mut last_target,
                        );
                    }
                    true
                } else {
                    false
                }
            };
            if discovery_stale {
                debug!(
                    "[DEVICE_MONITOR] Discarding stale discovery snapshot after concurrent mic update"
                );
                continue;
            }

            let Some(active) = mic.as_mut() else {
                let candidate = default_device()
                    .ok()
                    .or_else(|| current_devices.first().cloned());
                if let Some(device) = candidate {
                    if last_target.as_deref() != Some(&device.name) {
                        last_target = Some(device.name.clone());
                        info!(
                            "[DEVICE_MONITOR] Input device available while mic inactive: '{}'",
                            device.name
                        );
                        let _ = event_sender.send(MicEvent::Available {
                            device_name: device.name,
                        });
                    }
                } else {
                    last_target = None;
                }
                continue;
            };

            let present = current_devices.iter().any(|d| d.name == active.name);
            if active.observe(present) {
                warn!(
                    "Microphone '{}' (gen={:?}) disconnected",
                    active.name, active.generation
                );
                let _ = event_sender.send(MicEvent::Disconnected {
                    device_name: active.name.clone(),
                    monitored_generation: active.generation,
                });
                continue;
            }

            if present && follow_default {
                if let Ok(def) = default_device() {
                    if def.name != active.name
                        && current_devices.iter().any(|d| d.name == def.name)
                        && last_target.as_deref() != Some(&def.name)
                    {
                        last_target = Some(def.name.clone());
                        info!(
                            "[DEVICE_MONITOR] Windows default mic changed: '{}' -> '{}' (gen={:?})",
                            active.name, def.name, active.generation
                        );
                        let _ = event_sender.send(MicEvent::DefaultChanged {
                            from: active.name.clone(),
                            to: def.name,
                            monitored_generation: active.generation,
                        });
                    }
                }
            }
        }
    }
}

impl Drop for AudioDeviceMonitor {
    fn drop(&mut self) {
        if let Some(handle) = &self.monitor_handle {
            handle.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::devices::DeviceType;
    use super::*;

    #[test]
    fn bluetooth_mics_get_more_grace() {
        let airpods = MonitoredMic::new("John's AirPods Pro".to_string(), Some(1));
        assert!(airpods.is_bluetooth);
        assert_eq!(airpods.disconnect_threshold(), 2);

        let jabra = MonitoredMic::new("Headset (Jabra Evolve 65 SE)".to_string(), Some(2));
        assert!(jabra.is_bluetooth);
        assert_eq!(jabra.disconnect_threshold(), 2);

        let builtin = MonitoredMic::new("Built-in Microphone".to_string(), Some(3));
        assert!(!builtin.is_bluetooth);
        assert_eq!(builtin.disconnect_threshold(), 1);
    }

    #[test]
    fn a_missing_mic_is_reported_at_its_threshold_and_again_while_missing() {
        let mut mic = MonitoredMic::new("Headset (Jabra)".to_string(), Some(1));
        assert!(!mic.observe(true));
        assert!(!mic.observe(false));
        assert!(mic.observe(false), "reported after two missing polls");
        assert!(!mic.observe(false));
        assert!(mic.observe(false), "reported again while still missing");
        assert!(!mic.observe(true));
        assert_eq!(mic.consecutive_missing, 0);
        assert!(!mic.observe(false), "a returned mic starts counting again");

        let mut wired = MonitoredMic::new("USB Microphone".to_string(), Some(2));
        assert!(wired.observe(false), "wired mic reports on first miss");
    }

    #[tokio::test]
    async fn emits_default_changed_only_when_following_default() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let dev_a = AudioDevice::new("Mic A".into(), DeviceType::Input);
        let dev_b = AudioDevice::new("Mic B".into(), DeviceType::Input);

        // follow_default = false ignores default changes
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mailbox: MicUpdateMailbox = Arc::default();
        let list_a = vec![dev_a.clone(), dev_b.clone()];
        let handle = tokio::spawn({
            let list_a = list_a.clone();
            let dev_b = dev_b.clone();
            AudioDeviceMonitor::monitor_loop(
                Some(MonitoredMic::new("Mic A".into(), Some(1))),
                false,
                tx,
                mailbox,
                Duration::from_millis(5),
                move || {
                    let l = list_a.clone();
                    async move { Ok(l) }
                },
                move || Ok(dev_b.clone()),
            )
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        handle.abort();
        assert!(rx.try_recv().is_err());

        // follow_default = true emits DefaultChanged once for the new default tagged with gen
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mailbox: MicUpdateMailbox = Arc::default();
        let switched = Arc::new(AtomicBool::new(false));
        let handle = tokio::spawn({
            let switched = switched.clone();
            AudioDeviceMonitor::monitor_loop(
                Some(MonitoredMic::new("Mic A".into(), Some(1))),
                true,
                tx,
                mailbox,
                Duration::from_millis(5),
                move || {
                    let l = list_a.clone();
                    async move { Ok(l) }
                },
                move || {
                    switched.store(true, Ordering::SeqCst);
                    Ok(dev_b.clone())
                },
            )
        });
        let event = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            event,
            MicEvent::DefaultChanged {
                from: "Mic A".into(),
                to: "Mic B".into(),
                monitored_generation: Some(1),
            }
        );
        handle.abort();
    }

    #[tokio::test]
    async fn emits_available_when_mic_returns_after_none() {
        let dev_b = AudioDevice::new("Headset (Jabra)".into(), DeviceType::Input);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mailbox: MicUpdateMailbox = Arc::default();
        let handle = tokio::spawn({
            let dev_b = dev_b.clone();
            AudioDeviceMonitor::monitor_loop(
                None,
                true,
                tx,
                mailbox,
                Duration::from_millis(5),
                move || {
                    let l = vec![dev_b.clone()];
                    async move { Ok(l) }
                },
                || Err(anyhow::anyhow!("no default")),
            )
        });
        let event = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            event,
            MicEvent::Available {
                device_name: "Headset (Jabra)".into()
            }
        );
        handle.abort();
    }

    #[tokio::test]
    async fn stop_finishes_while_device_discovery_is_stalled() {
        let (mut monitor, _events) = AudioDeviceMonitor::new();
        let (started, mut scanning) = mpsc::unbounded_channel();
        monitor.monitor_handle = Some(tokio::spawn(AudioDeviceMonitor::monitor_loop(
            Some(MonitoredMic::new("USB".into(), Some(1))),
            false,
            monitor.event_sender.clone(),
            monitor.mic_update_mailbox.clone(),
            Duration::ZERO,
            move || {
                started.send(()).unwrap();
                std::future::pending()
            },
            || Err(anyhow::anyhow!("none")),
        )));
        scanning.recv().await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), monitor.stop_monitoring())
            .await
            .expect("recorder shutdown waited for device enumeration");
    }

    #[tokio::test]
    async fn stopping_an_unstarted_monitor_is_safe() {
        let (mut monitor, _receiver) = AudioDeviceMonitor::new();
        assert!(monitor.monitor_handle.is_none());
        monitor.stop_monitoring().await;
    }

    #[tokio::test]
    async fn mailbox_update_updates_monitored_generation_and_follow_default() {
        let dev_a = AudioDevice::new("Headset".into(), DeviceType::Input);
        let dev_b = AudioDevice::new("Webcam".into(), DeviceType::Input);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mailbox: MicUpdateMailbox = Arc::default();
        let mailbox_writer = mailbox.clone();

        // Start monitoring Headset at gen 1 with follow_default = false, then update via mailbox
        // to Headset at gen 2 with follow_default = true -> DefaultChanged must carry gen 2!
        let list = vec![dev_a.clone(), dev_b.clone()];
        let handle = tokio::spawn({
            let dev_b = dev_b.clone();
            AudioDeviceMonitor::monitor_loop(
                Some(MonitoredMic::new("Headset".into(), Some(1))),
                false,
                tx,
                mailbox,
                Duration::from_millis(5),
                move || {
                    let l = list.clone();
                    async move { Ok(l) }
                },
                move || Ok(dev_b.clone()),
            )
        });
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert!(rx.try_recv().is_err());

        mailbox_writer
            .lock()
            .unwrap()
            .push((Some("Headset".into()), Some(2), true));
        let event = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            event,
            MicEvent::DefaultChanged {
                from: "Headset".into(),
                to: "Webcam".into(),
                monitored_generation: Some(2),
            }
        );
        handle.abort();
    }

    #[tokio::test]
    async fn stale_discovery_snapshot_never_emits_disconnect_for_newly_selected_mic() {
        // Finding 2 (HIGH) regression test:
        // Suspend `list_devices()` with a pre-swap snapshot lacking `"USB"`. While discovery is in
        // flight, call `notify_mic_swapped(Some("USB"), Some(2), false)` and then release the old
        // snapshot. The monitor MUST discard the stale snapshot (0 `Disconnected` events emitted)
        // and stay healthy once the next poll observes `"USB"`.
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (monitor, mut rx) = AudioDeviceMonitor::new();
        let old_list = vec![AudioDevice::new("Built-in Mic".into(), DeviceType::Input)];
        let new_list = vec![
            AudioDevice::new("Built-in Mic".into(), DeviceType::Input),
            AudioDevice::new("USB".into(), DeviceType::Input),
        ];

        let poll_count = Arc::new(AtomicUsize::new(0));
        let (poll1_started_tx, poll1_started_rx) = tokio::sync::oneshot::channel::<()>();
        let (poll1_release_tx, poll1_release_rx) = tokio::sync::oneshot::channel::<()>();
        let (poll2_done_tx, poll2_done_rx) = tokio::sync::oneshot::channel::<()>();
        let (poll3_started_tx, poll3_started_rx) = tokio::sync::oneshot::channel::<()>();

        let poll1_started = Arc::new(std::sync::Mutex::new(Some(poll1_started_tx)));
        let poll1_release = Arc::new(tokio::sync::Mutex::new(Some(poll1_release_rx)));
        let poll2_done = Arc::new(std::sync::Mutex::new(Some(poll2_done_tx)));
        let poll3_started = Arc::new(std::sync::Mutex::new(Some(poll3_started_tx)));

        let handle = tokio::spawn({
            let poll_count = Arc::clone(&poll_count);
            let old_list = old_list.clone();
            let new_list = new_list.clone();
            let event_sender = monitor.event_sender.clone();
            let mailbox = monitor.mic_update_mailbox.clone();
            AudioDeviceMonitor::monitor_loop(
                Some(MonitoredMic::new("Built-in Mic".into(), Some(1))),
                true,
                event_sender,
                mailbox,
                Duration::from_millis(5),
                move || {
                    let n = poll_count.fetch_add(1, Ordering::SeqCst) + 1;
                    let old_list = old_list.clone();
                    let new_list = new_list.clone();
                    let poll1_started = Arc::clone(&poll1_started);
                    let poll1_release = Arc::clone(&poll1_release);
                    let poll2_done = Arc::clone(&poll2_done);
                    let poll3_started = Arc::clone(&poll3_started);
                    async move {
                        if n == 1 {
                            if let Some(tx) = poll1_started.lock().unwrap().take() {
                                let _ = tx.send(());
                            }
                            if let Some(rx) = poll1_release.lock().await.take() {
                                let _ = rx.await;
                            }
                            Ok(old_list)
                        } else if n == 2 {
                            if let Some(tx) = poll2_done.lock().unwrap().take() {
                                let _ = tx.send(());
                            }
                            Ok(new_list)
                        } else {
                            if let Some(tx) = poll3_started.lock().unwrap().take() {
                                let _ = tx.send(());
                            }
                            Ok(new_list)
                        }
                    }
                },
                || Ok(AudioDevice::new("Built-in Mic".into(), DeviceType::Input)),
            )
        });

        // Poll 1 is now suspended inside `list_devices()` with a stale snapshot lacking `"USB"`.
        poll1_started_rx.await.unwrap();
        monitor.notify_mic_swapped(Some("USB".into()), Some(2), false);
        poll1_release_tx.send(()).unwrap();

        // Wait through poll 2 (sees `"USB"`) and start of poll 3 so any false event would arrive.
        poll2_done_rx.await.unwrap();
        poll3_started_rx.await.unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;

        let mut emitted = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            emitted.push(ev);
        }
        handle.abort();

        eprintln!(
            "[Monitor stale discovery] polls_run={} emitted_events={}",
            poll_count.load(Ordering::SeqCst),
            emitted.len()
        );
        assert!(
            emitted.is_empty(),
            "stale pre-swap discovery snapshot MUST emit 0 Disconnected events, got {:?}",
            emitted
        );
    }

    #[tokio::test]
    async fn consecutive_mailbox_updates_preserve_follow_default_before_next_poll() {
        // Finding 5 (MEDIUM) regression test:
        // Start pinned (`follow_default = false`). Before the next poll fires, send two back-to-back
        // mailbox updates (simulating switch-to-default followed immediately by an isolation reopen
        // passing the manager's resolved `follow_default_mic = true`). `DefaultChanged` MUST still
        // fire with the latest generation (`Some(3)`).
        let (monitor, mut rx) = AudioDeviceMonitor::new();
        let dev_headset = AudioDevice::new("Headset".into(), DeviceType::Input);
        let dev_webcam = AudioDevice::new("Webcam".into(), DeviceType::Input);
        let list = vec![dev_headset.clone(), dev_webcam.clone()];

        let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
        let gate = Arc::new(tokio::sync::Mutex::new(Some(gate_rx)));

        // Enqueue both consecutive updates BEFORE the monitor loop even starts polling.
        monitor.notify_mic_swapped(Some("Headset".into()), Some(2), true);
        monitor.notify_mic_swapped(Some("Headset".into()), Some(3), true);

        let handle = tokio::spawn({
            let event_sender = monitor.event_sender.clone();
            let mailbox = monitor.mic_update_mailbox.clone();
            let dev_webcam = dev_webcam.clone();
            AudioDeviceMonitor::monitor_loop(
                Some(MonitoredMic::new("Headset".into(), Some(1))),
                false,
                event_sender,
                mailbox,
                Duration::from_millis(5),
                move || {
                    let list = list.clone();
                    let gate = Arc::clone(&gate);
                    async move {
                        if let Some(rx) = gate.lock().await.take() {
                            let _ = rx.await;
                        }
                        Ok(list)
                    }
                },
                move || Ok(dev_webcam.clone()),
            )
        });
        gate_tx.send(()).unwrap();

        let event = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("DefaultChanged must be emitted after consecutive mailbox updates")
            .unwrap();
        handle.abort();

        eprintln!("[Consecutive mailbox updates] emitted={event:?}");
        assert_eq!(
            event,
            MicEvent::DefaultChanged {
                from: "Headset".into(),
                to: "Webcam".into(),
                monitored_generation: Some(3),
            }
        );
    }
}
