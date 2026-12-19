//! Opt-in Windows aggregate counters. No process enumeration, account, endpoint
//! or CLI access. A reading gives no permission to manage an object.
use serde::Serialize;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::{
    Foundation::FILETIME,
    System::{
        ProcessStatus::{K32GetPerformanceInfo, PERFORMANCE_INFORMATION},
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::GetSystemTimes,
    },
};

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Reading {
    pub device: &'static str,
    pub source: &'static str,
    pub at_ms: u64,
    pub ttl_ms: u64,
    pub cpu_percent: Option<f64>,
    pub available_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub process_count: Option<u32>,
}
#[derive(Clone, Copy)]
struct Cpu {
    idle: u64,
    total: u64,
}
fn ticks(t: FILETIME) -> u64 {
    (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
}
impl Cpu {
    fn sample() -> Option<Self> {
        let [mut idle, mut kernel, mut user] = [FILETIME::default(); 3];
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
            return None;
        }
        Some(Self {
            idle: ticks(idle),
            total: ticks(kernel).checked_add(ticks(user))?,
        })
    }
    fn since(self, old: Self) -> Option<f64> {
        let total = self.total.checked_sub(old.total)?;
        let idle = self.idle.checked_sub(old.idle)?;
        if total == 0 || idle > total {
            return None;
        }
        Some((total - idle) as f64 * 100.0 / total as f64)
    }
}
#[derive(Default)]
pub struct Local {
    generation: u64,
    enabled: bool,
    previous: Option<Cpu>,
    cached: Option<(Instant, Reading)>,
}
impl Local {
    pub fn start(&mut self) -> u64 {
        self.stop();
        self.enabled = true;
        self.generation
    }
    pub fn stop(&mut self) {
        self.enabled = false;
        self.generation = self.generation.wrapping_add(1);
        self.previous = None;
        self.cached = None;
    }
    pub fn end(&mut self, generation: u64) {
        if generation == self.generation {
            self.stop()
        }
    }
    pub fn read(&mut self, generation: u64) -> Option<Reading> {
        if !self.enabled || generation != self.generation {
            return None;
        }
        let now = Instant::now();
        if let Some((then, reading)) = self.cached {
            let elapsed = now.duration_since(then);
            if elapsed < Duration::from_secs(1) {
                return Some(reading);
            }
            if elapsed > Duration::from_secs(6) {
                self.previous = None
            }
        }
        let current = Cpu::sample();
        let cpu_percent = current.zip(self.previous).and_then(|(a, b)| a.since(b));
        self.previous = current;
        let mut mem = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        let ok = unsafe { GlobalMemoryStatusEx(&mut mem) } != 0
            && mem.ullTotalPhys > 0
            && mem.ullAvailPhys <= mem.ullTotalPhys;
        let mut info = PERFORMANCE_INFORMATION::default();
        let got = unsafe {
            K32GetPerformanceInfo(
                &mut info,
                std::mem::size_of::<PERFORMANCE_INFORMATION>() as u32,
            )
        } != 0;
        let reading = Reading {
            device: "local",
            source: "Win32",
            at_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_millis()
                .try_into()
                .ok()?,
            ttl_ms: 6000,
            cpu_percent,
            available_bytes: ok.then_some(mem.ullAvailPhys),
            total_bytes: ok.then_some(mem.ullTotalPhys),
            process_count: got.then_some(info.ProcessCount),
        };
        self.cached = Some((now, reading));
        Some(reading)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_cpu_is_unknown() {
        let a = Cpu {
            idle: 10,
            total: 20,
        };
        assert_eq!(a.since(a), None);
        assert_eq!(
            Cpu {
                idle: 20,
                total: 21
            }
            .since(a),
            None
        );
        assert_eq!(
            Cpu {
                idle: 11,
                total: 24
            }
            .since(a),
            Some(75.0)
        );
    }
    #[test]
    fn local_counts_and_revoke() {
        let mut s = Local::default();
        assert!(s.read(0).is_none());
        let id = s.start();
        let first = s.read(id).unwrap();
        assert!(first.cpu_percent.is_none());
        assert_eq!(s.read(id).unwrap().at_ms, first.at_ms);
        std::thread::sleep(Duration::from_millis(1100));
        let next = s.read(id).unwrap();
        assert!((0.0..=100.0).contains(&next.cpu_percent.unwrap()));
        assert!(next.process_count.unwrap() > 0);
        assert!(next.total_bytes.unwrap() >= next.available_bytes.unwrap());
        println!(
            "Windows local CPU {:.1}% processes {} physical bytes {}",
            next.cpu_percent.unwrap(),
            next.process_count.unwrap(),
            next.total_bytes.unwrap()
        );
        s.end(id);
        assert!(s.read(id).is_none());
        let new = s.start();
        s.end(id);
        assert!(s.read(id).is_none() && s.read(new).unwrap().cpu_percent.is_none());
    }
}
