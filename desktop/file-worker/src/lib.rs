//! The host starts only its pinned companion. No ambient-token fallback.
#![cfg(windows)]
mod sandbox;
pub use sandbox::{Launch, Worker};
mod protocol;
pub use protocol::{Request, Response, serve};
