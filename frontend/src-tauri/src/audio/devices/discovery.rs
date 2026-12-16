use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::Result;
use cpal::traits::{DeviceTrait, HostTrait};
use futures_util::future::{BoxFuture, Shared};
use futures_util::FutureExt;
use tokio::sync::Semaphore;
use tokio::time::{timeout_at, Instant};

use super::configuration::{AudioDevice, DeviceType};
use super::platform;

type Scan = Shared<BoxFuture<'static, Result<Vec<AudioDevice>, String>>>;

static DISCOVERY_CLOCK: AtomicU64 = AtomicU64::new(1);

/// Returns the current global monotonic discovery freshness sequence number.
pub fn current_discovery_seq() -> u64 {
    DISCOVERY_CLOCK.load(Ordering::SeqCst)
}

/// Advances and returns the global monotonic discovery freshness sequence number.
///
/// Called whenever a microphone selection/start/swap completes or a new OS device scan begins, so
/// callers requiring a fresh post-swap snapshot (`scan_since(min_started_seq)`) never join a
/// shared in-flight scan that started before the selection.
pub fn advance_discovery_seq() -> u64 {
    DISCOVERY_CLOCK.fetch_add(1, Ordering::SeqCst) + 1
}

fn advance_discovery_seq_at_least(min_seq: u64) -> u64 {
    loop {
        let cur = DISCOVERY_CLOCK.load(Ordering::SeqCst);
        let next = cur.max(min_seq).saturating_add(1);
        if DISCOVERY_CLOCK
            .compare_exchange(cur, next, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            return next;
        }
    }
}

#[derive(Clone)]
struct ActiveScan {
    started_seq: u64,
    scan: Scan,
}

pub(crate) struct DeviceDiscovery {
    active: Mutex<Option<ActiveScan>>,
    workers: Arc<Semaphore>,
    deadline: Duration,
}

impl DeviceDiscovery {
    pub(crate) fn new(deadline: Duration) -> Self {
        Self {
            active: Mutex::new(None),
            // A timed-out driver call can keep its native thread. Permit one recovery scan.
            workers: Arc::new(Semaphore::new(2)),
            deadline,
        }
    }

    fn spawn_into_slot(
        slot: &mut Option<ActiveScan>,
        workers: &Arc<Semaphore>,
        deadline: Duration,
        min_started_seq: u64,
        enumerate: impl FnOnce() -> Result<Vec<AudioDevice>> + Send + 'static,
    ) -> Result<(u64, Scan)> {
        let permit = workers.clone().try_acquire_owned().map_err(|_| {
            anyhow::anyhow!("Audio driver is still processing two timed-out device scans")
        })?;
        // Stamp `started_seq` right BEFORE spawning the blocking enumeration so every scan
        // started after a device selection carries `started_seq >= min_started_seq`.
        let started_seq = if min_started_seq == 0 {
            advance_discovery_seq()
        } else {
            advance_discovery_seq_at_least(min_started_seq)
        };
        let expires = Instant::now() + deadline;
        let worker = tokio::task::spawn_blocking(move || {
            let result = enumerate();
            drop(permit);
            result
        });
        let scan: Scan = async move {
            timeout_at(expires, worker)
                .await
                .map_err(|_| "Audio device enumeration timed out".to_owned())?
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())
        }
        .boxed()
        .shared();
        *slot = Some(ActiveScan {
            started_seq,
            scan: scan.clone(),
        });
        Ok((started_seq, scan))
    }

    /// Concurrent callers share an in-flight scan even if its original caller cancels.
    pub(crate) async fn scan(
        &self,
        enumerate: impl FnOnce() -> Result<Vec<AudioDevice>> + Send + 'static,
    ) -> Result<Vec<AudioDevice>> {
        let scan = {
            let mut slot = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(active) = slot.as_ref().filter(|active| active.scan.peek().is_none()) {
                active.scan.clone()
            } else {
                let (_, scan) =
                    Self::spawn_into_slot(&mut slot, &self.workers, self.deadline, 0, enumerate)?;
                scan
            }
        };
        scan.await.map_err(anyhow::Error::msg)
    }

    /// Returns `(scan_started_seq, devices)` guaranteed to come from a scan that started AT OR
    /// AFTER `min_started_seq`.
    ///
    /// Only reuses an in-flight `ActiveScan` when `active.started_seq >= min_started_seq` AND it
    /// has not finished yet. If an older in-flight scan started before `min_started_seq`, waits
    /// for that scan to finish (or time out) WITHOUT returning its stale result and then launches
    /// (or joins) a fresh scan stamped with `started_seq >= min_started_seq`.
    pub(crate) async fn scan_since<F>(
        &self,
        min_started_seq: u64,
        enumerate: F,
    ) -> Result<(u64, Vec<AudioDevice>)>
    where
        F: Fn() -> Result<Vec<AudioDevice>> + Send + Sync + 'static,
    {
        let enumerate = Arc::new(enumerate);
        loop {
            enum NextStep {
                AwaitFresh(u64, Scan),
                WaitStale(Scan),
            }
            let step = {
                let mut slot = self.active.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(active) = slot.as_ref().filter(|active| active.scan.peek().is_none()) {
                    if active.started_seq >= min_started_seq {
                        NextStep::AwaitFresh(active.started_seq, active.scan.clone())
                    } else {
                        NextStep::WaitStale(active.scan.clone())
                    }
                } else {
                    let enumerate_once = Arc::clone(&enumerate);
                    let (started_seq, scan) = Self::spawn_into_slot(
                        &mut slot,
                        &self.workers,
                        self.deadline,
                        min_started_seq,
                        move || enumerate_once(),
                    )?;
                    NextStep::AwaitFresh(started_seq, scan)
                }
            };
            match step {
                NextStep::AwaitFresh(started_seq, scan) => {
                    return scan
                        .await
                        .map(|devices| (started_seq, devices))
                        .map_err(anyhow::Error::msg);
                }
                NextStep::WaitStale(stale_scan) => {
                    let _ = stale_scan.await;
                }
            }
        }
    }
}

static DISCOVERY: LazyLock<DeviceDiscovery> =
    LazyLock::new(|| DeviceDiscovery::new(Duration::from_secs(10)));
static INPUT_DISCOVERY: LazyLock<DeviceDiscovery> =
    LazyLock::new(|| DeviceDiscovery::new(Duration::from_secs(10)));

pub async fn list_audio_devices() -> Result<Vec<AudioDevice>> {
    DISCOVERY.scan(enumerate_audio_devices).await
}

pub async fn list_input_devices() -> Result<Vec<AudioDevice>> {
    INPUT_DISCOVERY.scan(enumerate_input_devices).await
}

/// Lists input devices from a scan guaranteed to have started at or after `min_started_seq`.
pub async fn list_input_devices_since(min_started_seq: u64) -> Result<(u64, Vec<AudioDevice>)> {
    INPUT_DISCOVERY
        .scan_since(min_started_seq, enumerate_input_devices)
        .await
}

fn enumerate_input_devices() -> Result<Vec<AudioDevice>> {
    let mut devices = Vec::new();
    #[cfg(target_os = "windows")]
    let host = cpal::host_from_id(cpal::HostId::Wasapi).unwrap_or_else(|_| cpal::default_host());
    #[cfg(not(target_os = "windows"))]
    let host = cpal::default_host();

    if let Ok(inputs) = host.input_devices() {
        for device in inputs {
            if let Ok(name) = device.name() {
                devices.push(AudioDevice::new(name, DeviceType::Input));
            }
        }
    }
    Ok(devices)
}

fn enumerate_audio_devices() -> Result<Vec<AudioDevice>> {
    let host = cpal::default_host();

    // Platform-specific device enumeration
    #[cfg_attr(target_os = "windows", allow(unused_mut))]
    let mut devices = {
        #[cfg(target_os = "windows")]
        {
            platform::configure_windows_audio(&host)?
        }

        #[cfg(target_os = "linux")]
        {
            platform::configure_linux_audio(&host)?
        }
    };

    // Add any additional devices from the default host on non-Windows platforms.
    #[cfg(not(target_os = "windows"))]
    if let Ok(other_devices) = host.devices() {
        for device in other_devices {
            if let Ok(name) = device.name() {
                if !devices.iter().any(|d| d.name == name) {
                    devices.push(AudioDevice::new(name, DeviceType::Output));
                }
            }
        }
    }

    Ok(devices)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_timed_out_driver_scan_allows_recovery_and_limits_blocked_threads() {
        let discovery = DeviceDiscovery::new(Duration::from_millis(50));
        let (release_first, wait_first) = std::sync::mpsc::channel();
        let first = discovery
            .scan(move || {
                let _ = wait_first.recv_timeout(Duration::from_secs(3));
                Ok(vec![])
            })
            .await;
        assert!(first.unwrap_err().to_string().contains("timed out"));
        let recovered = discovery
            .scan(|| Ok(vec![AudioDevice::new("USB".into(), DeviceType::Input)]))
            .await
            .unwrap();
        assert_eq!(recovered[0].name, "USB");

        let (release_second, wait_second) = std::sync::mpsc::channel();
        let second = discovery
            .scan(move || {
                let _ = wait_second.recv_timeout(Duration::from_secs(3));
                Ok(vec![])
            })
            .await;
        assert!(second.unwrap_err().to_string().contains("timed out"));
        let capped = discovery
            .scan(|| panic!("started a third native scan"))
            .await;
        assert!(capped.unwrap_err().to_string().contains("two timed-out"));
        release_first.send(()).unwrap();
        release_second.send(()).unwrap();
    }

    #[tokio::test]
    async fn cancelled_caller_does_not_duplicate_a_stalled_driver_scan() {
        let discovery = Arc::new(DeviceDiscovery::new(Duration::from_secs(2)));
        let (started, scanning) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let first = tokio::spawn({
            let discovery = discovery.clone();
            async move {
                discovery
                    .scan(move || {
                        started.send(()).unwrap();
                        wait.recv_timeout(Duration::from_secs(3))
                            .expect("async runtime stalled");
                        Ok(Vec::new())
                    })
                    .await
            }
        });
        scanning.await.unwrap();
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());

        let second = discovery.scan(|| panic!("started a duplicate native scan"));
        tokio::pin!(second);
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut second)
            .await
            .is_err());
        release.send(()).unwrap();
        assert!(second.await.unwrap().is_empty());
        let fresh = discovery
            .scan(|| Ok(vec![AudioDevice::new("USB".into(), DeviceType::Input)]))
            .await
            .unwrap();
        assert_eq!(fresh[0].name, "USB");
    }

    #[tokio::test]
    async fn scan_since_never_returns_a_pre_swap_in_flight_scan() {
        let discovery = Arc::new(DeviceDiscovery::new(Duration::from_secs(5)));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        // Start a blocked pre-swap scan returning only `["Room Mic"]`.
        let pre_swap_caller = tokio::spawn({
            let discovery = Arc::clone(&discovery);
            async move {
                discovery
                    .scan(move || {
                        let _ = started_tx.send(());
                        let _ = release_rx.recv_timeout(Duration::from_secs(3));
                        Ok(vec![AudioDevice::new("Room Mic".into(), DeviceType::Input)])
                    })
                    .await
            }
        });
        started_rx.await.unwrap();

        // Advance global discovery clock AFTER the blocked scan started (simulating USB install).
        let min_seq = advance_discovery_seq();

        let post_swap_caller = tokio::spawn({
            let discovery = Arc::clone(&discovery);
            async move {
                discovery
                    .scan_since(min_seq, || {
                        Ok(vec![
                            AudioDevice::new("Room Mic".into(), DeviceType::Input),
                            AudioDevice::new("USB".into(), DeviceType::Input),
                        ])
                    })
                    .await
            }
        });

        // Release the blocked pre-swap scan.
        tokio::time::sleep(Duration::from_millis(15)).await;
        release_tx.send(()).unwrap();

        let stale = pre_swap_caller.await.unwrap().unwrap();
        let (fresh_seq, fresh) = post_swap_caller.await.unwrap().unwrap();
        assert_eq!(stale.len(), 1);
        assert_eq!(stale[0].name, "Room Mic");
        assert!(
            fresh_seq >= min_seq,
            "fresh scan seq {fresh_seq} must be >= min_seq {min_seq}"
        );
        assert!(
            fresh.iter().any(|d| d.name == "USB"),
            "scan_since MUST launch a fresh post-swap scan seeing USB, got {fresh:?}"
        );
    }
}
