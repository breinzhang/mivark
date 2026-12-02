use std::{
    collections::HashMap,
    sync::{
        LazyLock,
        atomic::{AtomicU8, Ordering},
    },
};

pub type Catalog = HashMap<String, String>;

static ZH_CN: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/shared/i18n/zh-CN.json")).expect("Chinese catalog")
});
static EN: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/shared/i18n/en.json")).expect("English catalog")
});
static JA: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/shared/i18n/ja.json")).expect("Japanese catalog")
});

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[repr(u8)]
pub enum Locale {
    #[default]
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "ja")]
    Ja,
}

static ACTIVE: AtomicU8 = AtomicU8::new(Locale::ZhCn as u8);

impl Locale {
    pub fn active() -> Self {
        match ACTIVE.load(Ordering::Relaxed) {
            n if n == Self::En as u8 => Self::En,
            n if n == Self::Ja as u8 => Self::Ja,
            _ => Self::ZhCn,
        }
    }

    pub fn activate(self) {
        ACTIVE.store(self as u8, Ordering::Relaxed);
    }

    pub fn text(self, key: &'static str) -> &'static str {
        let catalog = match self {
            Self::ZhCn => &ZH_CN,
            Self::En => &EN,
            Self::Ja => &JA,
        };
        catalog.get(key).map(String::as_str).unwrap_or(key)
    }
}

pub fn text(key: &'static str) -> &'static str {
    Locale::active().text(key)
}

pub fn detail(key: &'static str, value: impl std::fmt::Display) -> String {
    text(key).replacen("{value}", &value.to_string(), 1)
}
