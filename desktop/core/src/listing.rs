//! Adapted from rf-win listing.rs and wide.rs. See THIRD_PARTY.md.
use std::{
    ffi::OsString,
    io,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::Path,
};
use windows_sys::Win32::{Foundation::*, Storage::FileSystem::*};
struct Search(HANDLE);
impl Drop for Search {
    fn drop(&mut self) {
        unsafe {
            FindClose(self.0);
        }
    }
}
pub struct Entries {
    handle: Option<Search>,
    data: WIN32_FIND_DATAW,
    first: bool,
}
impl Entries {
    pub fn open(dir: &Path) -> io::Result<Self> {
        let pattern: Vec<_> = dir.join("*").as_os_str().encode_wide().chain([0]).collect();
        let mut data = WIN32_FIND_DATAW::default();
        let mut handle = None;
        for (level, flags) in [
            (FindExInfoBasic, FIND_FIRST_EX_LARGE_FETCH),
            (FindExInfoStandard, 0),
        ] {
            let h = unsafe {
                FindFirstFileExW(
                    pattern.as_ptr(),
                    level,
                    std::ptr::from_mut(&mut data).cast(),
                    FindExSearchNameMatch,
                    std::ptr::null(),
                    flags,
                )
            };
            if h != INVALID_HANDLE_VALUE {
                handle = Some(Search(h));
                break;
            }
            let e = io::Error::last_os_error();
            match e.raw_os_error() {
                Some(18 | 87 | 50 | 1) if flags != 0 => continue,
                Some(2 | 18) => break,
                _ => return Err(e),
            }
        }
        Ok(Self {
            handle,
            data,
            first: true,
        })
    }
}
impl Iterator for Entries {
    type Item = io::Result<(OsString, u32)>;
    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let h = self.handle.as_ref()?.0;
            if !self.first && unsafe { FindNextFileW(h, &mut self.data) } == 0 {
                let e = io::Error::last_os_error();
                self.handle.take();
                return if e.raw_os_error() == Some(18) {
                    None
                } else {
                    Some(Err(e))
                };
            }
            self.first = false;
            let name = &self.data.cFileName;
            let value = OsString::from_wide(
                &name[..name.iter().position(|v| *v == 0).unwrap_or(name.len())],
            );
            if value != "." && value != ".." {
                return Some(Ok((value, self.data.dwFileAttributes)));
            }
        }
    }
}
