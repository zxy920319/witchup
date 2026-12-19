//! Window-independent inventory, policy and persistence.
#![cfg(windows)]
pub mod coordinator;
mod listing;
pub mod migration;
pub mod monitor;
pub mod review;
mod scan;
mod store;
pub mod tools;
#[cfg(test)]
mod transfer;
pub use scan::{Grant, Image, scan, scan_measured};
pub use store::{Item, Summary, history, page, recover};
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
