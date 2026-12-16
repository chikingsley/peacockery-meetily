//! Non-Windows build: process loopback does not exist.

use std::sync::atomic::{AtomicBool, AtomicU32};
use std::sync::Arc;

use crate::{AppLoopbackError, MicStreamInfo, ProcessEntry};

pub(crate) fn windows_build() -> Option<u32> {
    None
}

pub(crate) fn process_snapshot() -> Option<Vec<ProcessEntry>> {
    None
}

/// Uninhabited: a capture can never be started here.
pub(crate) enum Capture {}

impl Capture {
    pub(crate) fn start(
        _pid: u32,
        _active_capture_epoch: Option<Arc<AtomicU32>>,
        _on_samples: impl FnMut(&[f32]) + Send + 'static,
        _on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<Capture, AppLoopbackError> {
        Err(AppLoopbackError::Unsupported)
    }

    pub(crate) fn start_system_excluding(
        _pid: u32,
        _on_topology_change: Option<Arc<AtomicBool>>,
        _active_capture_epoch: Option<Arc<AtomicU32>>,
        _on_samples: impl FnMut(&[f32]) + Send + 'static,
        _on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<Capture, AppLoopbackError> {
        Err(AppLoopbackError::Unsupported)
    }

    pub(crate) fn start_microphone(
        _device_name: Option<String>,
        _communications_mode: bool,
        _active_capture_epoch: Option<Arc<AtomicU32>>,
        _on_samples: impl FnMut(&[f32]) + Send + 'static,
        _on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<(Capture, MicStreamInfo), AppLoopbackError> {
        Err(AppLoopbackError::Unsupported)
    }
}
