//! Interop with a fixed .NET CurrentUser synthetic preimage only.
use std::ptr::{null, null_mut};
use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
fn matches_fixture(blob: &mut [u8]) -> bool {
    let input = CRYPT_INTEGER_BLOB {
        cbData: blob.len() as u32,
        pbData: blob.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if CryptUnprotectData(
            &input,
            null_mut(),
            null(),
            null(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        ) == 0
        {
            return false;
        }
        if out.pbData.is_null() {
            return false;
        }
        let data = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let same = data == br#"{"id":"fixture","before":"original"}"#;
        for b in data {
            std::ptr::write_volatile(b, 0)
        }
        LocalFree(out.pbData.cast());
        same
    }
}
#[test]
fn same_user_fixture() -> std::io::Result<()> {
    let source = r#"$ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $v=[Text.Encoding]::UTF8.GetBytes('{"id":"fixture","before":"original"}')
    $b=[Security.Cryptography.ProtectedData]::Protect($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::OpenStandardOutput().Write($b,0,$b.Length)"#;
    let ps = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let r = std::process::Command::new(ps)
        .args(["-NonInteractive", "-NoProfile", "-Command", source])
        .output()?;
    assert!(r.status.success());
    let mut blob = r.stdout;
    assert!(matches_fixture(&mut blob));
    *blob.last_mut().unwrap() ^= 1;
    assert!(!matches_fixture(&mut blob));
    assert!(!matches_fixture(&mut blob[..8]));
    Ok(())
}
