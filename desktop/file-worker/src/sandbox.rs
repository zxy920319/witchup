use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs::File,
    io::{self, PipeReader, PipeWriter},
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, Isolation::*, *},
    System::{
        JobObjects::*, Threading::*,
        WindowsProgramming::PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT,
    },
};

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}
#[track_caller]
fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        let e = io::Error::last_os_error();
        Err(io::Error::new(
            e.kind(),
            format!("{}: {e}", std::panic::Location::caller()),
        ))
    } else {
        Ok(())
    }
}
fn denied(s: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, s.to_owned())
}
struct Sid(PSID, Vec<u16>);
impl Drop for Sid {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.0);
            DeleteAppContainerProfile(self.1.as_ptr());
        }
    }
}
struct Local(*mut std::ffi::c_void);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}
impl Sid {
    fn new(name: &OsStr) -> io::Result<Self> {
        let mut sid = null_mut();
        let name = wide(name);
        let hr = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if hr < 0 {
            return Err(io::Error::from_raw_os_error(hr));
        }
        Ok(Self(sid, name))
    }
    // Only for the newly created disposable image. No user file or source ACL changes.
    fn executable(&self, path: &Path) -> io::Result<()> {
        unsafe {
            let mut ptr = null_mut();
            check(ConvertSidToStringSidW(self.0, &mut ptr))?;
            let _sid = Local(ptr.cast());
            let mut len = 0;
            while *ptr.add(len) != 0 {
                len += 1
            }
            let id = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
            let sddl = wide(format!("D:P(A;;FA;;;OW)(A;;FA;;;SY)(A;;FRFX;;;{id})"));
            let mut desc = null_mut();
            check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut desc,
                null_mut(),
            ))?;
            let _desc = Local(desc);
            check(SetFileSecurityW(
                wide(path).as_ptr(),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                desc,
            ))
        }
    }
}

struct Attributes(Vec<usize>);
impl Attributes {
    fn new(count: u32) -> io::Result<Self> {
        let mut len = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), count, 0, &mut len);
            if len == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut data = vec![0usize; len.div_ceil(size_of::<usize>())];
            check(InitializeProcThreadAttributeList(
                data.as_mut_ptr().cast(),
                count,
                0,
                &mut len,
            ))?;
            Ok(Self(data))
        }
    }
    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
    // The borrowed value must outlive CreateProcessW and the attribute list.
    unsafe fn add<T>(&mut self, key: u32, v: &T) -> io::Result<()> {
        unsafe {
            check(UpdateProcThreadAttribute(
                self.ptr(),
                0,
                key as usize,
                std::ptr::from_ref(v).cast(),
                size_of_val(v),
                null_mut(),
                null(),
            ))
        }
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) }
    }
}
fn job() -> io::Result<OwnedHandle> {
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        info.BasicLimitInformation.ActiveProcessLimit = 1;
        check(SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            size_of_val(&info) as u32,
        ))?;
        Ok(job)
    }
}
fn verify(handle: HANDLE, job: HANDLE, sid: &Sid) -> io::Result<u64> {
    unsafe {
        let mut yes = 0;
        check(IsProcessInJob(handle, job, &mut yes))?;
        if yes == 0 {
            return Err(denied("missing job"));
        }
        let mut t = null_mut();
        check(OpenProcessToken(
            handle,
            TOKEN_QUERY | TOKEN_DUPLICATE,
            &mut t,
        ))?;
        let _token = OwnedHandle::from_raw_handle(t);
        let mut len = 0;
        let mut flag = 0u32;
        check(GetTokenInformation(
            t,
            TokenIsAppContainer,
            (&mut flag as *mut u32).cast(),
            4,
            &mut len,
        ))?;
        if flag != 1 {
            return Err(denied("unexpected isolation"));
        }
        // Check effective access: class 46 is rejected by GetTokenInformation on some builds.
        let mut impersonation = null_mut();
        check(DuplicateToken(t, SecurityImpersonation, &mut impersonation))?;
        let _imp = OwnedHandle::from_raw_handle(impersonation);
        let mut desc = null_mut();
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide("O:SYG:SYD:(A;;FR;;;WD)(A;;FR;;;AC)").as_ptr(),
            1,
            &mut desc,
            null_mut(),
        ))?;
        let _desc = Local(desc);
        let mut privs = PRIVILEGE_SET::default();
        let mut n = size_of_val(&privs) as u32;
        let mut granted = 0;
        let mut allowed = 0;
        check(AccessCheck(
            desc,
            impersonation,
            1,
            &GENERIC_MAPPING::default(),
            &mut privs,
            &mut n,
            &mut granted,
            &mut allowed,
        ))?;
        if allowed != 0 {
            return Err(denied("unexpected all-packages access"));
        }
        let mut buf = [0usize; 64];
        check(GetTokenInformation(
            t,
            TokenCapabilities,
            buf.as_mut_ptr().cast(),
            size_of_val(&buf) as u32,
            &mut len,
        ))?;
        if (*(buf.as_ptr().cast::<TOKEN_GROUPS>())).GroupCount != 0 {
            return Err(denied("unexpected capabilities"));
        }
        check(GetTokenInformation(
            t,
            TokenAppContainerSid,
            buf.as_mut_ptr().cast(),
            size_of_val(&buf) as u32,
            &mut len,
        ))?;
        let actual = (*(buf.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>())).TokenAppContainer;
        if actual.is_null() || EqualSid(actual, sid.0) == 0 {
            return Err(denied("unexpected worker sid"));
        }
        let [mut start, mut end, mut kernel, mut user] = [FILETIME::default(); 4];
        check(GetProcessTimes(
            handle,
            &mut start,
            &mut end,
            &mut kernel,
            &mut user,
        ))?;
        Ok((start.dwHighDateTime as u64) << 32 | start.dwLowDateTime as u64)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Launch {
    pub pid: u32,
    pub created: u64,
}
pub struct Worker {
    pub launch: Launch,
    pub input: PipeWriter,
    pub output: PipeReader,
    process: OwnedHandle,
    job: OwnedHandle,
    _sid: Sid,
    _image: File,
    _dir: tempfile::TempDir,
}
impl Worker {
    /// The caller provides a trusted build digest, never one from an IPC request.
    /// The callback must durably record process identity and recheck the grant.
    pub fn spawn(
        exe: &Path,
        expected: [u8; 32],
        record: impl FnOnce(Launch) -> io::Result<()>,
    ) -> io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::Builder::new()
            .prefix("witchup-")
            .rand_bytes(24)
            .tempdir()?;
        let sid = Sid::new(dir.path().file_name().unwrap())?;
        let path = dir.path().join("worker.exe");
        let mut dest = File::create_new(&path)?;
        io::copy(&mut File::open(exe)?, &mut dest)?;
        drop(dest);
        sid.executable(&path)?;
        let mut image = File::options().read(true).share_mode(1).open(&path)?;
        let mut hash = Sha256::new();
        io::copy(&mut image, &mut hash)?;
        if hash.finalize()[..] != expected {
            return Err(denied("untrusted worker image"));
        }
        let job = job()?;
        let (child_in, input) = io::pipe()?;
        let (output, child_out) = io::pipe()?;
        let handles = [child_in.as_raw_handle(), child_out.as_raw_handle()];
        let jobs = [job.as_raw_handle()];
        let caps = SECURITY_CAPABILITIES {
            AppContainerSid: sid.0,
            ..Default::default()
        };
        let policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
        let mut attrs = Attributes::new(4)?;
        let exe_w = wide(&path);
        let cwd = wide(dir.path());
        let mut env = Vec::new();
        for key in [
            "APPDATA",
            "LOCALAPPDATA",
            "SystemRoot",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "windir",
        ] {
            if let Some(value) = std::env::var_os(key) {
                env.extend(format!("{key}=").encode_utf16());
                env.extend(wide(value));
            }
        }
        env.extend(wide("WITCHUP_ISOLATED=1"));
        env.push(0);
        let mut si = STARTUPINFOEXW::default();
        si.StartupInfo.cb = size_of_val(&si) as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = handles[0];
        si.StartupInfo.hStdOutput = handles[1];
        si.StartupInfo.hStdError = handles[1];
        let mut pi = PROCESS_INFORMATION::default();
        unsafe {
            for h in handles {
                check(SetHandleInformation(
                    h,
                    HANDLE_FLAG_INHERIT,
                    HANDLE_FLAG_INHERIT,
                ))?;
            }
            attrs.add(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps)?;
            attrs.add(
                PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                &policy,
            )?;
            attrs.add(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
            attrs.add(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
            si.lpAttributeList = attrs.ptr();
            check(CreateProcessW(
                exe_w.as_ptr(),
                null_mut(),
                null(),
                null(),
                1,
                CREATE_SUSPENDED
                    | CREATE_NO_WINDOW
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &si.StartupInfo,
                &mut pi,
            ))?;
            let process = OwnedHandle::from_raw_handle(pi.hProcess);
            let thread = OwnedHandle::from_raw_handle(pi.hThread);
            let launch = Launch {
                pid: pi.dwProcessId,
                created: verify(pi.hProcess, jobs[0], &sid)?,
            };
            drop(attrs);
            let child = Self {
                launch,
                input,
                output,
                process,
                job,
                _image: image,
                _dir: dir,
                _sid: sid,
            };
            record(launch)?;
            if ResumeThread(thread.as_raw_handle()) != 1 {
                return Err(denied("worker not suspended"));
            }
            Ok(child)
        }
    }
    /// Simultaneous working set sample for the host and the one owned child.
    /// No system process enumeration, PID lookup or command-line collection.
    pub fn working_sets(&self) -> io::Result<(usize, usize)> {
        use windows_sys::Win32::System::ProcessStatus::*;
        fn sample(h: HANDLE) -> io::Result<usize> {
            let mut stats = PROCESS_MEMORY_COUNTERS::default();
            unsafe {
                check(K32GetProcessMemoryInfo(
                    h,
                    &mut stats,
                    size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                ))?
            }
            Ok(stats.WorkingSetSize)
        }
        Ok((
            sample(unsafe { GetCurrentProcess() })?,
            sample(self.process.as_raw_handle())?,
        ))
    }
    pub fn wait(&self, ms: u32) -> io::Result<u32> {
        unsafe {
            match WaitForSingleObject(self.process.as_raw_handle(), ms) {
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    check(GetExitCodeProcess(self.process.as_raw_handle(), &mut code))?;
                    Ok(code)
                }
                WAIT_TIMEOUT => Err(io::ErrorKind::TimedOut.into()),
                _ => Err(io::Error::last_os_error()),
            }
        }
    }
    /// Pass a reduced-access handle to this exact process, never by PID.
    pub fn share_read(&self, file: &File, content: bool) -> io::Result<u64> {
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, SYNCHRONIZE,
        };
        let mut handle = null_mut();
        unsafe {
            check(DuplicateHandle(
                GetCurrentProcess(),
                file.as_raw_handle(),
                self.process.as_raw_handle(),
                &mut handle,
                if content {
                    FILE_GENERIC_READ
                } else {
                    FILE_READ_ATTRIBUTES | SYNCHRONIZE
                },
                0,
                0,
            ))?;
        }
        Ok(handle as u64)
    }
    pub fn stop(&self) -> io::Result<()> {
        if self.wait(0).is_ok() {
            return Ok(());
        }
        unsafe {
            check(TerminateJobObject(self.job.as_raw_handle(), 1))?;
        }
        self.wait(5000).map(|_| ())
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}
