//! 各音乐/视频平台的 provider 实现，统一在 [`provider::MusicProvider`] trait 之后。

pub mod bilibili;
pub mod browser;
mod cookie_jar;
pub mod finish;
mod images;
pub mod net;
pub mod netease;
pub mod provider;
pub mod qqmusic;
mod session_fs;
pub mod soundcloud;
pub mod system_proxy;
pub mod tags;
pub mod workshop_images;
pub mod update;
pub mod youtube;
pub mod youtubemusic;
#[cfg(test)]
#[path = "../../test-support/peak_alloc.rs"]
mod peak_alloc;

pub use provider::{
    Capabilities, DownloadJob, MusicProvider, ProgressSink, ProtectedPreviewIdentity,
    ProviderContext, ProviderLiveSettings, VideoPreviewStream, VideoPreviewTrack, VideoProvider,
};
