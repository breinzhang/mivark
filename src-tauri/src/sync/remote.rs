use std::time::Duration;

use opendal::Operator;
use opendal_http_transport_reqwest::ReqwestTransport;
use reqwest::Client;
use rustls::crypto::CryptoProvider;

use crate::error::{FileError, FileErrorCode};

// Wired into the application in M1 (T1.7); M0 only verifies it.
#[allow(dead_code)]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
#[allow(dead_code)]
const READ_TIMEOUT: Duration = Duration::from_secs(60);
#[allow(dead_code)]
const OPERATION_TIMEOUT: Duration = Duration::from_secs(600);
#[allow(dead_code)]
const RETRY_TIMES: usize = 3;
#[allow(dead_code)]
const RETRY_MIN_DELAY: Duration = Duration::from_millis(500);
#[allow(dead_code)]
const RETRY_MAX_DELAY: Duration = Duration::from_secs(30);
#[allow(dead_code)]
const RETRY_FACTOR: f32 = 2.0;

fn install_ring_provider() -> Result<(), FileError> {
    #[allow(
        deprecated,
        reason = "Match the ring provider used by update_download.rs."
    )]
    let ring = rustls::crypto::ring::default_provider();
    if CryptoProvider::get_default().is_none()
        && ring.install_default().is_err()
        && CryptoProvider::get_default().is_none()
    {
        return Err(FileError::new(
            FileErrorCode::Unknown,
            "Unable to initialize sync TLS.",
            false,
        ));
    }
    Ok(())
}

fn http_client() -> Result<Client, FileError> {
    install_ring_provider()?;
    Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .build()
        .map_err(|_| {
            FileError::new(
                FileErrorCode::Unknown,
                "Unable to build sync HTTP client.",
                false,
            )
        })
}

#[allow(dead_code, reason = "Called by build_operator in M1 (T1.7).")]
pub fn init_opendal() -> Result<(), FileError> {
    static INIT: std::sync::OnceLock<Result<(), FileError>> = std::sync::OnceLock::new();
    INIT.get_or_init(|| {
        let client = http_client()?;
        opendal::HttpTransporter::install_default(ReqwestTransport::new(client));
        opendal::install_default();
        Ok(())
    })
    .clone()
}

#[allow(dead_code, reason = "Called by build_operator in M1 (T1.7).")]
pub fn wrap_operator(op: Operator, concurrency: usize) -> Operator {
    op.layer(
        opendal::layers::RetryLayer::new()
            .with_max_times(RETRY_TIMES)
            .with_min_delay(RETRY_MIN_DELAY)
            .with_max_delay(RETRY_MAX_DELAY)
            .with_factor(RETRY_FACTOR),
    )
    .layer(
        opendal::layers::TimeoutLayer::new()
            .with_timeout(OPERATION_TIMEOUT)
            .with_io_timeout(READ_TIMEOUT),
    )
    .layer(opendal::layers::ConcurrentLimitLayer::new(concurrency))
}

#[cfg(test)]
mod tests {
    use opendal::services::Memory;

    use super::*;

    #[tokio::test]
    #[ignore = "needs network access"]
    async fn tls_smoke() {
        init_opendal().unwrap();
        let client = http_client().unwrap();
        let response = client.get("https://example.com").send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        let op = wrap_operator(Operator::new(Memory::default()).unwrap(), 4);
        op.write("smoke", "ok").await.unwrap();
        assert_eq!(op.read("smoke").await.unwrap().to_vec(), b"ok");
    }
}
