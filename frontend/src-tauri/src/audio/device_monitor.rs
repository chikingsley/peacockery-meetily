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

/// Optional update pushed into the monitor loop:
/// `(new_mic_name, monitored_generation, optional_follow_default)`.
type MicUpdate = (Option<String>, Option<u64>, Option<bool>);
type MicUpdateMailbox = Arc<std::sync::Mutex<Option<MicUpdate>>>;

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
    pub fn notify_mic_swapped(
        &self,
        new_mic_name: Option<String>,
        monitored_generation: Option<u64>,
        follow_default: Option<bool>,
    ) {
        if let Ok(mut mailbox) = self.mic_update_mailbox.lock() {
            *mailbox = Some((new_mic_name, monitored_generation, follow_default));
        }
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

            let current_devices = match list_devices().await {
                Ok(devices) => devices,
                Err(e) => {
                    error!("Failed to list audio devices: {}", e);
                    continue;
                }
            };

            if let Some((next_mic, next_gen, next_follow)) =
                mailbox.lock().ok().and_then(|mut m| m.take())
            {
                if let Some(follow) = next_follow {
                    follow_default = follow;
                }
                mic = next_mic.map(|name| MonitoredMic::new(name, next_gen));
                last_target = None;
                info!(
                    "[DEVICE_MONITOR] Updated tracked mic: {:?} (gen={:?}, follow_default={})",
                    mic.as_ref().map(|m| &m.name),
                    mic.as_ref().and_then(|m| m.generation),
                    follow_default
                );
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

        *mailbox_writer.lock().unwrap() = Some((Some("Headset".into()), Some(2), Some(true)));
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
}
