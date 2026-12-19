fn main() {
    if std::env::var_os("WITCHUP_ISOLATED").is_none() || witchup_file_worker::serve().is_err() {
        std::process::exit(2)
    }
}
