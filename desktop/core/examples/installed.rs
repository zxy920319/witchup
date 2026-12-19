//! Manual, offline file identity check. No launcher is executed. Provide
//! paths and observed versions in pairs, in the order of ALL. Use '-' if absent.
use std::path::Path;
use witchup_core::{
    Result,
    tools::{ALL, Registry},
};
fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let mut registry = Registry::default();
    for tool in ALL {
        let file = args.next().ok_or("missing path")?;
        let version = args.next().ok_or("missing version")?;
        if file != "-" {
            let result = registry.register(
                tool,
                Path::new(&file),
                version.to_str().ok_or("invalid version")?,
                true,
            );
            let Ok(hash) = result else {
                println!("{tool:?} path unverified, login=unknown dispatch=disabled");
                continue;
            };
            print!("sha256=");
            for b in hash {
                print!("{b:02x}")
            }
            print!(" ");
        }
        println!(
            "{tool:?} {:?} login=unknown dispatch=disabled",
            registry.check(tool)
        );
    }
    if args.next().is_some() {
        return Err("unexpected arguments".into());
    }
    Ok(())
}
