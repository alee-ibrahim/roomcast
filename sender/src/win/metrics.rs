//! Our own load, reported to the admin: process CPU % and the GPU "Video Encode" engine % used by this process
//! (the same counters Task Manager shows), sampled every heartbeat.

use std::time::Instant;
use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::Performance::*;
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
use windows::core::w;

pub struct Metrics {
    last_cpu: Option<(Instant, u64)>,
    query: Option<(PDH_HQUERY, PDH_HCOUNTER)>,
    pid_tag: String,
    cpus: f64,
}

fn ft(f: FILETIME) -> u64 {
    (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime)
}

impl Metrics {
    pub fn new() -> Self {
        let query = unsafe {
            let mut q = PDH_HQUERY::default();
            let mut c = PDH_HCOUNTER::default();
            if PdhOpenQueryW(windows::core::PCWSTR::null(), 0, &mut q) == 0
                && PdhAddEnglishCounterW(q, w!("\\GPU Engine(*engtype_VideoEncode)\\Utilization Percentage"), 0, &mut c)
                    == 0
            {
                let _ = PdhCollectQueryData(q);
                Some((q, c))
            } else {
                None
            }
        };
        Self {
            last_cpu: None,
            query,
            pid_tag: format!("pid_{}_", std::process::id()),
            cpus: std::thread::available_parallelism().map(|n| n.get() as f64).unwrap_or(1.0),
        }
    }

    /// Process CPU in % of the whole machine since the last call.
    pub fn cpu_pct(&mut self) -> Option<f64> {
        let (mut c, mut e, mut k, mut u) =
            (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe { GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u) }.ok()?;
        let busy = ft(k) + ft(u); // 100 ns units
        let now = Instant::now();
        let pct = self.last_cpu.map(|(t, b)| {
            let wall = now.duration_since(t).as_secs_f64() * 1e7 * self.cpus;
            if wall > 0.0 { (busy.saturating_sub(b)) as f64 / wall * 100.0 } else { 0.0 }
        });
        self.last_cpu = Some((now, busy));
        pct.map(|p| (p * 10.0).round() / 10.0)
    }

    /// Video Encode engine utilisation attributed to this process, in %.
    pub fn gpu_encode_pct(&mut self) -> Option<f64> {
        let (q, c) = self.query?;
        unsafe {
            if PdhCollectQueryData(q) != 0 {
                return None;
            }
            let (mut size, mut count) = (0u32, 0u32);
            let r = PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE, &mut size, &mut count, None);
            if r != PDH_MORE_DATA || size == 0 {
                return Some(0.0);
            }
            let n = size as usize / std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>() + 1;
            let mut items = vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); n];
            if PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE, &mut size, &mut count, Some(items.as_mut_ptr())) != 0 {
                return None;
            }
            let mut total = 0.0;
            for item in items.iter().take(count as usize) {
                let name = item.szName.to_string().unwrap_or_default();
                if name.contains(&self.pid_tag) && item.FmtValue.CStatus == 0 {
                    total += item.FmtValue.Anonymous.doubleValue;
                }
            }
            Some((total * 10.0).round() / 10.0)
        }
    }
}

impl Drop for Metrics {
    fn drop(&mut self) {
        if let Some((q, _)) = self.query {
            unsafe {
                let _ = PdhCloseQuery(q);
            }
        }
    }
}
