mod backup;
pub mod commands;
mod config;
mod exec;
mod ignore;
mod job;
pub mod params;
mod plan;
mod relpath;
mod remote;
mod safety;
mod scan;
mod secret;
mod service;
mod state;

#[cfg(windows)]
pub(crate) use relpath::is_valid_windows_name;
pub use service::SyncService;

#[cfg(test)]
mod tests_it;
