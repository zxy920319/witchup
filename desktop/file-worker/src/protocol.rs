use crate::Worker;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::windows::io::{AsRawHandle, FromRawHandle},
    time::{Duration, Instant},
};
use windows_sys::Win32::{Storage::FileSystem::*, System::Pipes::PeekNamedPipe};

// A path, shell command, or caller-selected destination is never a valid request.
const MAGIC: &[u8; 4] = b"WF01";
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Request {
    pub job: u64,
    pub sequence: u64,
    pub hash: bool,
}
#[derive(Debug)]
pub struct Response {
    pub logical: u64,
    pub allocated: Option<u64>,
    pub digest: Option<[u8; 32]>,
}
fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
fn num(frame: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(frame[i..i + 8].try_into().unwrap())
}
impl Request {
    fn frame(self) -> [u8; 32] {
        let mut b = [0; 32];
        b[..4].copy_from_slice(MAGIC);
        b[4] = u8::from(self.hash);
        b[8..16].copy_from_slice(&self.job.to_le_bytes());
        b[16..24].copy_from_slice(&self.sequence.to_le_bytes());
        b
    }
}
impl Worker {
    /// Discard the worker on any IO or protocol error.
    pub fn inspect(
        &mut self,
        req: Request,
        file: &File,
        live: impl Fn() -> bool,
    ) -> io::Result<Response> {
        self.inspect_batch(&[(req, file)], live)?
            .pop()
            .ok_or_else(invalid)
    }
    /// One bounded batch in flight. All handles are reduced individually.
    /// The caller must drop this job on error, including a partial reply.
    pub fn inspect_batch(
        &mut self,
        items: &[(Request, &File)],
        live: impl Fn() -> bool,
    ) -> io::Result<Vec<Response>> {
        if items.is_empty()
            || items.len() > 32
            || items
                .windows(2)
                .any(|p| p[0].0.job != p[1].0.job || p[0].0.sequence >= p[1].0.sequence)
        {
            return Err(invalid());
        }
        let mut wire = Vec::with_capacity(32 * items.len());
        for &(req, file) in items {
            if !live() {
                self.stop()?;
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            let mut msg = req.frame();
            msg[24..].copy_from_slice(&self.share_read(file, req.hash)?.to_le_bytes());
            wire.extend_from_slice(&msg);
        }
        if !live() {
            self.stop()?;
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        self.input.write_all(&wire)?;
        let mut replies = Vec::with_capacity(items.len());
        for &(req, file) in items {
            replies.push(self.receive(req, file, &live)?);
        }
        Ok(replies)
    }
    fn receive(&self, req: Request, file: &File, live: &impl Fn() -> bool) -> io::Result<Response> {
        let msg = req.frame();
        let start = Instant::now();
        let mut reply = [0; 72];
        loop {
            if !live() {
                self.stop()?;
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            if start.elapsed() > Duration::from_secs(60) {
                self.stop()?;
                return Err(io::ErrorKind::TimedOut.into());
            }
            let mut count = 0;
            if unsafe {
                PeekNamedPipe(
                    self.output.as_raw_handle(),
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut count,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            if count as usize >= reply.len() {
                break;
            }
            if self.wait(0).is_ok() {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            std::thread::sleep(Duration::from_micros(100));
        }
        (&self.output).read_exact(&mut reply)?;
        if reply[..24] != msg[..24] || !live() {
            return Err(invalid());
        }
        let allocated = num(&reply, 32);
        let logical = num(&reply, 24);
        if logical != file.metadata()?.len() {
            return Err(invalid());
        }
        Ok(Response {
            logical,
            allocated: (allocated != u64::MAX).then_some(allocated),
            digest: req.hash.then(|| reply[40..].try_into().unwrap()),
        })
    }
    pub fn finish(mut self) -> io::Result<()> {
        self.input.write_all(&[0; 32])?;
        if self.wait(5000)? != 0 {
            return Err(invalid());
        }
        Ok(())
    }
}

pub fn serve() -> io::Result<()> {
    let mut reader = io::stdin().lock();
    let mut writer = io::stdout().lock();
    let mut last = None;
    loop {
        let mut buf = [0; 32];
        reader.read_exact(&mut buf)?;
        if buf == [0; 32] {
            return Ok(());
        }
        let req = Request {
            job: num(&buf, 8),
            sequence: num(&buf, 16),
            hash: buf[4] == 1,
        };
        let handle = num(&buf, 24);
        if req.frame()[..24] != buf[..24]
            || req.job == 0
            || handle == 0
            || handle >= isize::MAX as u64
            || last.is_some_and(|(job, seq)| req.job != job || req.sequence <= seq)
        {
            return Err(invalid());
        }
        last = Some((req.job, req.sequence));
        // The trusted host duplicates one disk file per frame into this child.
        let mut file = unsafe { File::from_raw_handle(handle as *mut _) };
        let m = file.metadata()?;
        if !m.is_file() {
            return Err(invalid());
        }
        let mut info = FILE_STANDARD_INFO::default();
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileStandardInfo,
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of_val(&info) as u32,
            )
        };
        let allocated = if ok != 0 && info.AllocationSize >= 0 {
            info.AllocationSize as u64
        } else {
            u64::MAX
        };
        let mut reply = [0; 72];
        reply[..24].copy_from_slice(&buf[..24]);
        reply[24..32].copy_from_slice(&m.len().to_le_bytes());
        reply[32..40].copy_from_slice(&allocated.to_le_bytes());
        if req.hash {
            let mut hash = Sha256::new();
            if io::copy(&mut file, &mut hash)? != m.len() {
                return Err(invalid());
            }
            reply[40..].copy_from_slice(&hash.finalize());
        }
        drop(file);
        writer.write_all(&reply)?;
        writer.flush()?;
    }
}
