//! Mach host counters for resource admission and node metrics.

use super::{CpuTimes, Memory};

/// Mach's free_count already includes speculative pages (mach/vm_statistics.h).
/// Add inactive and purgeable pages as an estimate of reclaimable memory.
/// These categories can overlap, so cap the estimate at physical RAM.
/// Wired pages and the compressor are excluded.
fn memory_from_vm(
    total_bytes: u64,
    page_bytes: u64,
    free: u32,
    inactive: u32,
    purgeable: u32,
) -> Memory {
    let available_pages = u64::from(free) + u64::from(inactive) + u64::from(purgeable);
    Memory {
        available_kib: (available_pages * page_bytes).min(total_bytes) / 1024,
        total_kib: total_bytes / 1024,
    }
}

/// Mach CPU_STATE_* order differs from the aggregate Linux CPU line.
fn cpu_from_ticks([user, system, idle, nice]: [u32; 4]) -> CpuTimes {
    CpuTimes {
        fields: [user, nice, system, idle, 0, 0, 0, 0].map(u64::from),
    }
}

#[cfg(target_os = "macos")]
pub struct MacProbe;

// Keep one host port for the life of the process. Calling mach_host_self
// on every sample would accumulate send rights.
#[cfg(target_os = "macos")]
fn host_port() -> libc::mach_port_t {
    use std::sync::LazyLock;
    // SAFETY: mach_host_self takes no arguments and returns this task's host port.
    #[allow(deprecated)] // libc recommends mach2 for this binding.
    static PORT: LazyLock<libc::mach_port_t> = LazyLock::new(|| unsafe { libc::mach_host_self() });
    *PORT
}

#[cfg(target_os = "macos")]
impl super::Probe for MacProbe {
    fn host_cores(&mut self) -> Option<u32> {
        crate::node_metrics::host_cores()
    }

    fn memory(&mut self) -> anyhow::Result<Memory> {
        use anyhow::{ensure, Context};
        use std::mem::{offset_of, size_of};

        let mut total = 0_u64;
        let mut len = size_of::<u64>();
        // SAFETY: hw.memsize returns a u64. The name is NUL-terminated,
        // the output length matches total and there is no input buffer.
        let rc = unsafe {
            libc::sysctlbyname(
                c"hw.memsize".as_ptr(),
                (&raw mut total).cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 {
            return Err(std::io::Error::last_os_error()).context("sysctl hw.memsize");
        }
        ensure!(
            len == size_of::<u64>() && total >= 1024,
            "invalid hw.memsize"
        );

        // SAFETY: the VM stats structure contains only integer counters.
        let mut vm: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
        let mut count = libc::HOST_VM_INFO64_COUNT;
        // SAFETY: the output type and count in integer_t units match the flavor.
        let kr = unsafe {
            libc::host_statistics64(
                host_port(),
                libc::HOST_VM_INFO64,
                (&raw mut vm).cast(),
                &mut count,
            )
        };
        ensure!(kr == libc::KERN_SUCCESS, "HOST_VM_INFO64 failed ({kr})");
        // Older kernels can return a shorter revision. Only require the
        // prefix through purgeable_count, immediately before speculative_count.
        ensure!(
            count as usize * size_of::<libc::integer_t>()
                >= offset_of!(libc::vm_statistics64, speculative_count),
            "short HOST_VM_INFO64"
        );
        // SAFETY: libSystem initializes this read-only value at startup.
        let page_bytes = unsafe { libc::vm_page_size } as u64;
        ensure!(page_bytes > 0, "invalid vm_page_size");
        Ok(memory_from_vm(
            total,
            page_bytes,
            vm.free_count,
            vm.inactive_count,
            vm.purgeable_count,
        ))
    }

    fn cpu(&mut self) -> anyhow::Result<CpuTimes> {
        let mut cpu = libc::host_cpu_load_info { cpu_ticks: [0; 4] };
        let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
        // SAFETY: the output type and count in integer_t units match the flavor.
        let kr = unsafe {
            libc::host_statistics(
                host_port(),
                libc::HOST_CPU_LOAD_INFO,
                (&raw mut cpu).cast(),
                &mut count,
            )
        };
        anyhow::ensure!(kr == libc::KERN_SUCCESS, "HOST_CPU_LOAD_INFO failed ({kr})");
        anyhow::ensure!(
            count == libc::HOST_CPU_LOAD_INFO_COUNT,
            "short HOST_CPU_LOAD_INFO"
        );
        Ok(cpu_from_ticks(cpu.cpu_ticks))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::admission::cpu_busy_percent;

    #[test]
    fn available_pages_use_host_page_size_and_stay_within_ram() {
        for page_bytes in [4096, 16384] {
            let m = memory_from_vm(1024 * 1024, page_bytes, 10, 4, 2);
            assert_eq!(m.total_kib, 1024);
            assert_eq!(m.available_kib, 16 * page_bytes / 1024);
        }
        let m = memory_from_vm(4096, 4096, 0, 1, 1);
        assert_eq!(m.available_kib, m.total_kib);
    }

    #[test]
    fn mach_ticks_put_nice_second_and_idle_fourth() {
        let a = cpu_from_ticks([10, 20, 30, 40]);
        assert_eq!(a.fields, [10, 40, 20, 30, 0, 0, 0, 0]);
        let b = cpu_from_ticks([12, 21, 36, 41]);
        assert_eq!(cpu_busy_percent(&a, &b), Some(40.0));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn live_macos_probe() {
        use crate::admission::{HostProbe, Probe};
        let m = HostProbe.memory().unwrap();
        assert!(m.total_kib > 0 && m.available_kib <= m.total_kib);
        let start = HostProbe.cpu().unwrap();
        std::thread::sleep(std::time::Duration::from_secs(2));
        let host = crate::node_metrics::read_host(std::path::Path::new("/"));
        let end = host.cpu.unwrap();
        assert!(end.fields.iter().sum::<u64>() > start.fields.iter().sum::<u64>());
        assert_eq!(host.memory.unwrap().total_kib, m.total_kib);
        assert!(host.load.is_some());
        println!(
            "available {}/{} KiB ({:.2}%), CPU busy over 2 s {:.2}%",
            m.available_kib,
            m.total_kib,
            100.0 * m.available_kib as f64 / m.total_kib as f64,
            cpu_busy_percent(&start, &end).unwrap()
        );
    }
}
