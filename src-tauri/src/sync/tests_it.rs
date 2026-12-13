use std::time::{SystemTime, UNIX_EPOCH};

use opendal::{ErrorKind, Operator, services::S3, services::Webdav};

use super::remote::{init_opendal, wrap_operator};

const CONCURRENCY: usize = 4;
const META_KEY: &str = "mivark-sha256";

type Step = (&'static str, Result<String, String>);

struct Report {
    steps: Vec<Step>,
}

impl Report {
    fn push(&mut self, name: &'static str, outcome: Result<String, String>) {
        self.steps.push((name, outcome));
    }

    fn push_step(&mut self, step: Step) {
        self.steps.push(step);
    }

    fn print(&self, title: &str) {
        println!("\n== {title} ==");
        for (name, outcome) in &self.steps {
            match outcome {
                Ok(detail) => println!("{name}: OK ({detail})"),
                Err(err) => println!("{name}: FAIL ({err})"),
            }
        }
    }

    fn failures(&self) -> Vec<&'static str> {
        self.steps
            .iter()
            .filter(|(_, outcome)| outcome.is_err())
            .map(|(name, _)| *name)
            .collect()
    }
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run scripts/sync-it.sh"))
}

fn describe(error: opendal::Error) -> String {
    format!("{:?}: {}", error.kind(), error.message())
}

fn unique_root(label: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("mivark-it-probe/{label}-{nanos}")
}

fn s3_operator() -> Operator {
    init_opendal().unwrap();
    let builder = S3::default()
        .endpoint(&env("MIVARK_IT_S3_ENDPOINT"))
        .region("us-east-1")
        .bucket(&env("MIVARK_IT_S3_BUCKET"))
        .access_key_id(&env("MIVARK_IT_S3_KEY"))
        .secret_access_key(&env("MIVARK_IT_S3_SECRET"))
        .disable_config_load()
        .disable_ec2_metadata();
    wrap_operator(Operator::new(builder).unwrap(), CONCURRENCY)
}

fn webdav_operator() -> Operator {
    init_opendal().unwrap();
    let builder = Webdav::default()
        .endpoint(&env("MIVARK_IT_DAV_ENDPOINT"))
        .username(&env("MIVARK_IT_DAV_USER"))
        .password(&env("MIVARK_IT_DAV_PASS"));
    wrap_operator(Operator::new(builder).unwrap(), CONCURRENCY)
}

async fn list_recursive(op: &Operator, root: &str) -> Result<String, String> {
    let entries = op.list_with(root).recursive(true).await.map_err(describe)?;
    let mut paths: Vec<String> = entries.iter().map(|e| e.path().to_string()).collect();
    paths.sort();
    Ok(paths.join(", "))
}

async fn write_and_read_metadata(op: &Operator, file: &str) -> Result<String, String> {
    op.write_with(file, "first")
        .user_metadata([(META_KEY.to_string(), "abc123".to_string())])
        .await
        .map_err(describe)?;
    let meta = op.stat(file).await.map_err(describe)?;
    let value = meta.user_metadata().and_then(|values| values.get(META_KEY));
    match value {
        Some("abc123") => Ok("mivark-sha256 read back via stat".into()),
        Some(other) => Err(format!("unexpected value {other:?}")),
        None => Err("user metadata missing after stat".into()),
    }
}

async fn expect_write_outcome<F, Fut>(name: &'static str, expect_success: bool, attempt: F) -> Step
where
    F: FnOnce() -> Fut,
    Fut: IntoFuture<Output = opendal::Result<opendal::Metadata>>,
{
    let outcome = attempt().into_future().await;
    match (expect_success, outcome) {
        (false, Err(error)) if error.kind() == ErrorKind::ConditionNotMatch => {
            (name, Ok("ConditionNotMatch".into()))
        }
        (true, Ok(_)) => (name, Ok("accepted".into())),
        (false, Ok(_)) => (
            name,
            Err("write succeeded although the condition should fail".into()),
        ),
        (true, Err(error)) => (name, Err(describe(error))),
        (false, Err(error)) => (
            name,
            Err(format!(
                "expected ConditionNotMatch, got {:?}: {}",
                error.kind(),
                error.message()
            )),
        ),
    }
}

async fn stat_tags(op: &Operator, file: &str) -> Result<(String, String), String> {
    let meta = op.stat(file).await.map_err(describe)?;
    let etag = meta.etag().ok_or_else(|| "etag missing".to_string())?;
    let modified = meta
        .last_modified()
        .ok_or_else(|| "last_modified missing".to_string())?;
    Ok((etag.to_string(), format!("{modified:?}")))
}

async fn delete_and_verify(op: &Operator, paths: &[&str]) -> Result<String, String> {
    for path in paths {
        op.delete(path).await.map_err(describe)?;
    }
    for path in paths {
        match op.stat(path).await {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(describe(error)),
            Ok(_) => return Err(format!("{path} still exists after delete")),
        }
    }
    Ok(format!("{} object(s) removed and absent", paths.len()))
}

async fn run_probe(op: &Operator, root: &str) -> Report {
    let file = format!("{root}/probe.txt");
    let nested = format!("{root}/nested/deep.txt");
    let mut report = Report { steps: Vec::new() };

    op.write(&nested, "nested").await.unwrap();
    report.push("1 list recursive", list_recursive(op, root).await);
    report.push(
        "2 write + stat user metadata",
        write_and_read_metadata(op, &file).await,
    );
    report.push_step(
        expect_write_outcome("3 write if_not_exists on existing", false, || {
            op.write_with(&file, "third").if_not_exists(true)
        })
        .await,
    );

    let tags = stat_tags(op, &file).await;
    report.push(
        "5 stat etag + last_modified",
        tags.clone()
            .map(|(etag, modified)| format!("etag={etag}, last_modified={modified}")),
    );

    let current = tags.as_ref().map(|(etag, _)| etag.clone());
    let etag = current.clone().unwrap_or_default();
    report.push_step(
        expect_write_outcome("4a write if_match(current etag)", true, || {
            op.write_with(&file, "second").if_match(&etag)
        })
        .await,
    );

    let stale = current.unwrap_or_else(|_| "\"stale-etag\"".to_string());
    report.push_step(
        expect_write_outcome("4 write if_match(stale etag)", false, || {
            op.write_with(&file, "second").if_match(&stale)
        })
        .await,
    );
    report.push("6 delete", delete_and_verify(op, &[&file, &nested]).await);
    report
}

/// Capabilities a backend must provide for the sync engine to work at all.
const REQUIRED: [&str; 4] = [
    "1 list recursive",
    "5 stat etag + last_modified",
    "4a write if_match(current etag)",
    "6 delete",
];

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn probe_s3() {
    let op = s3_operator();
    let root = unique_root("s3");
    let report = run_probe(&op, &root).await;
    report.print("S3 (RustFS) capability probe");
    assert!(report.failures().is_empty(), "S3 probe has failures");
}

#[tokio::test]
#[ignore = "needs scripts/sync-it.sh"]
async fn probe_webdav() {
    let op = webdav_operator();
    let root = unique_root("dav");
    let report = run_probe(&op, &root).await;
    report.print("WebDAV (rclone) capability probe");
    let missing: Vec<_> = report
        .failures()
        .into_iter()
        .filter(|name| REQUIRED.contains(name))
        .collect();
    assert!(
        missing.is_empty(),
        "WebDAV probe is missing required capabilities: {missing:?}"
    );
}
